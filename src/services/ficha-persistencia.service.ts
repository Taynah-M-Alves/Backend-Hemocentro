import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { ResultadoProvaCruzada, ResultadoTeste } from '../generated/prisma/enums.js';
import type {
  FichaExtraida,
  KitExtraido,
  PacienteExtraido,
  PesquisaExtraida,
  ResumoGravacao,
  TransfusaoExtraida,
} from '../types/ficha.types.js';
import { camposFaltandoNaTransfusao } from '../utils/ficha-sanitize.js';
import { dataSemHora, nomeMunicipio, paraData } from '../utils/formatos.js';

type Tx = Prisma.TransactionClient;

export interface ResultadoGravacao {
  resumo: ResumoGravacao;
  /** Linhas não gravadas ou gravadas sem algum dado, para conferência */
  avisos: string[];
  /** Campos do paciente já cadastrado que a aprovação trocou ou preencheu (vão para a auditoria) */
  pacienteAlterado: Alteracao[];
  /** Campos de transfusões já gravadas que a revisão corrigiu (campo = "<nº da doação>.<campo>") */
  transfusoesAlteradas: Alteracao[];
  /** Pesquisas e kits já gravados que a revisão completou ou corrigiu (campo = "<registro>.<campo>") */
  examesAlterados: Alteracao[];
}

type Alteracao = { campo: string; anterior: string | null; posterior: string | null };

/** Campos que a tela de revisão compara com o cadastro: o valor escolhido na revisão substitui o do banco. */
const CAMPOS_DA_REVISAO = new Set([
  'nome', 'dataNascimento', 'prontuario', 'sexo', 'raca', 'aboRh',
  'nomeMae', 'diagnostico', 'cartaoSus', 'municipioId',
]);

/** Valor como texto para comparar e para a auditoria (datas em AAAA-MM-DD). */
const comoTexto = (v: unknown) =>
  v === null || v === undefined ? null : v instanceof Date ? dataSemHora(v) : String(v);

/** Paciente com o nome já conferido (exigirIdentificacao); a data de nascimento pode faltar. */
type PacienteIdentificado = PacienteExtraido & { nome: string };

/** Cidade ou colaborador citado na ficha; `rotulo` diz o campo em texto para quem revisa. */
type Referencia =
  | { tipo: 'cidade'; rotulo: string; nome: string; uf: string | null }
  | { tipo: 'colaborador' | 'instituicao'; rotulo: string; nome: string };

/**
 * Grava nas tabelas clínicas o que foi revisado numa ficha (POST /api/fichas/:id/aprovar).
 * Roda dentro da transação de quem chama: ou grava tudo, ou não grava nada.
 * Cada registro guarda a ficha e a página de origem. Linhas repetidas são ignoradas.
 * Cidades e colaboradores não são criados aqui: precisam já estar cadastrados (referenciasInvalidas).
 */
@Injectable()
export class FichaPersistenciaService {
  /**
   * Cidades e colaboradores da ficha que não estão no banco, uma mensagem por campo.
   * Com `anterior`, só confere os valores que não estavam lá (o PATCH não trava por causa do que a IA leu).
   */
  async referenciasInvalidas(
    db: Tx,
    ficha: FichaExtraida,
    anterior?: FichaExtraida,
  ): Promise<string[]> {
    const jaEstavam = new Set(anterior ? referencias(anterior).map(chave) : []);
    const erros: string[] = [];
    for (const r of referencias(ficha)) {
      if (jaEstavam.has(chave(r))) continue;
      if (r.tipo !== 'cidade') {
        const id = r.tipo === 'colaborador' ? this.idColaborador(db, r.nome) : this.idInstituicao(db, r.nome);
        if (!(await id)) {
          erros.push(`${r.rotulo}: "${r.nome}" não tem cadastro. Cadastre ou corrija o nome.`);
        }
      } else if (!r.uf) {
        erros.push(`${r.rotulo}: informe a UF de "${r.nome}".`);
      } else if (!(await this.idCidade(db, r.nome, r.uf))) {
        erros.push(`${r.rotulo}: "${r.nome} / ${r.uf}" não tem cadastro. Cadastre ou corrija o nome.`);
      }
    }
    return erros;
  }

  async salvar(
    tx: Tx,
    ficha: FichaExtraida & { paciente: PacienteIdentificado },
    fichaId: number,
    pacienteExistenteId: string | null,
  ): Promise<ResultadoGravacao> {
    const avisos: string[] = [];
    const nr = preencherNaoRealizado(ficha);
    if (nr) avisos.push(`${nr} teste(s) sem resultado serão gravados como NR — não realizado.`);
    const transfusoesAlteradas: Alteracao[] = [];
    const { id: pacienteId, criado, alterados } = await this.salvarPaciente(
      tx,
      ficha.paciente,
      pacienteExistenteId,
    );
    const origem = { pacienteId, fichaDigitalizadaId: fichaId };

    const resumo: ResumoGravacao = {
      pacienteId,
      pacienteCriado: criado,
      transfusoesCriadas: 0,
      transfusoesIgnoradas: 0,
      pesquisasCriadas: 0,
      pesquisasIgnoradas: 0,
      kitsCriados: 0,
      kitsIgnorados: 0,
    };

    const doacoes = new Set<string>();
    for (const [i, t] of ficha.transfusoes.entries()) {
      // Mesma doação lida duas vezes na ficha: vale a primeira linha (a que aparece na tela)
      if (t.numeroDoacao && doacoes.has(t.numeroDoacao)) {
        avisos.push(`Transfusão ${i + 1} (doação ${t.numeroDoacao}) repetida na ficha: vale a primeira.`);
        resumo.transfusoesIgnoradas++;
        continue;
      }
      if (t.numeroDoacao) doacoes.add(t.numeroDoacao);
      if (await this.salvarTransfusao(tx, origem, t, `Transfusão ${i + 1}`, avisos, transfusoesAlteradas))
        resumo.transfusoesCriadas++;
      else resumo.transfusoesIgnoradas++;
    }
    const examesAlterados: Alteracao[] = [];
    for (const [i, p] of ficha.pesquisas.entries()) {
      if (await this.salvarPesquisa(tx, origem, p, `Pesquisa ${i + 1}`, avisos, examesAlterados))
        resumo.pesquisasCriadas++;
      else resumo.pesquisasIgnoradas++;
    }
    for (const [i, k] of ficha.kits.entries()) {
      if (await this.salvarKit(tx, origem, k, `Kit ${i + 1}`, avisos, examesAlterados))
        resumo.kitsCriados++;
      else resumo.kitsIgnorados++;
    }

    return { resumo, avisos, pacienteAlterado: alterados, transfusoesAlteradas, examesAlterados };
  }

  // ── Paciente ──────────────────────────────────────────────────────────────

  /**
   * Sem pacienteExistenteId, cria um paciente novo. Com ele, liga a ficha a esse paciente.
   * Os campos da tela de revisão (CAMPOS_DA_REVISAO) ficam com o valor revisado, porque a revisora
   * já escolheu entre o cadastro e a ficha nova; os outros só são preenchidos se estavam vazios.
   * Valor vazio na revisão nunca apaga o que já foi gravado.
   */
  private async salvarPaciente(
    tx: Tx,
    p: PacienteIdentificado,
    pacienteExistenteId: string | null,
  ): Promise<{ id: string; criado: boolean; alterados: ResultadoGravacao['pacienteAlterado'] }> {
    const { municipio, ufMunicipio, ...campos } = p;
    const dados = {
      ...campos,
      dataNascimento: p.dataNascimento ? paraData(p.dataNascimento) : null,
      municipioId: await this.idCidade(tx, municipio, ufMunicipio),
    };

    if (!pacienteExistenteId) {
      const novo = await tx.paciente.create({ data: dados });
      return { id: novo.id, criado: true, alterados: [] };
    }

    const existente = await tx.paciente.findUnique({
      where: { id: pacienteExistenteId },
      include: { municipio: { include: { estados: { select: { uf: true } } } } },
    });
    if (!existente) {
      throw new NotFoundException(`Paciente ${pacienteExistenteId} não encontrado.`);
    }
    const mudancas = Object.entries(dados).filter(([campo, valor]) => {
      const atual = existente[campo as keyof typeof existente];
      if (valor === null) return false;
      return CAMPOS_DA_REVISAO.has(campo) ? comoTexto(valor) !== comoTexto(atual) : atual === null;
    });
    await tx.paciente.update({ where: { id: existente.id }, data: Object.fromEntries(mudancas) });
    // Inclui os campos que estavam vazios (anterior null): o resumo e a auditoria mostram tudo o que mudou
    const alterados = mudancas.map(([campo, valor]) =>
        campo === 'municipioId'
          ? { campo: 'municipio', anterior: nomeMunicipio(existente.municipio), posterior: `${municipio} / ${ufMunicipio}` }
          : { campo, anterior: comoTexto(existente[campo as keyof typeof existente]), posterior: comoTexto(valor) },
      );
    return { id: existente.id, criado: false, alterados };
  }

  // ── Registros clínicos ────────────────────────────────────────────────────

  private async salvarTransfusao(
    tx: Tx,
    origem: { pacienteId: string; fichaDigitalizadaId: number },
    t: TransfusaoExtraida,
    rotulo: string,
    avisos: string[],
    alteradas: Alteracao[],
  ): Promise<boolean> {
    const { dataEnvio, tipoHemocomponente, numeroDoacao, grsRhd, volMl, testesPai, provaCruzada } = t;
    if (
      !dataEnvio || !tipoHemocomponente || !numeroDoacao || !grsRhd || volMl === null ||
      !testesPai || !provaCruzada
    ) {
      avisos.push(
        `${rotulo} não foi gravada: faltou ${camposFaltandoNaTransfusao(t).join(', ')}.`,
      );
      return false;
    }

    const dados = {
      dataEnvio: paraData(dataEnvio),
      tipoHemocomponente,
      grsRhd,
      volMl,
      testesPai,
      provaCruzada,
      cidadeDestinoId: await this.idCidade(tx, t.cidadeDestino, t.ufDestino),
      responsavelLiberacaoId: await this.idColaborador(tx, t.responsavelLiberacao),
      instituicaoDestinoId: await this.idInstituicao(tx, t.instituicaoDestino),
    };

    // O número da doação é único: se já existe, a linha já foi gravada antes.
    // Sendo do mesmo paciente, a revisão pode ter corrigido a linha: grava o que mudou (vazio não apaga).
    const existente = await tx.fichaTransfusional.findUnique({
      where: { numeroDoacao },
      include: {
        cidadeDestino: { include: { estados: { select: { uf: true } } } },
        responsavelLiberacao: true,
        instituicaoDestino: true,
      },
    });
    if (existente) {
      const mudancas = existente.pacienteId !== origem.pacienteId ? [] : Object.entries(dados).filter(
        ([campo, valor]) => valor !== null && comoTexto(valor) !== comoTexto(existente[campo as keyof typeof dados]),
      );
      if (!mudancas.length) {
        avisos.push(`${rotulo} (doação ${numeroDoacao}) já estava no banco.`);
        return false;
      }
      await tx.fichaTransfusional.update({ where: { id: existente.id }, data: Object.fromEntries(mudancas) });
      // Nas referências, a auditoria guarda o nome, não o id
      const nomes: Record<string, [string | null, string | null]> = {
        cidadeDestinoId: [nomeMunicipio(existente.cidadeDestino), [t.cidadeDestino, t.ufDestino].filter(Boolean).join(' / ')],
        responsavelLiberacaoId: [existente.responsavelLiberacao?.nome ?? null, t.responsavelLiberacao],
        instituicaoDestinoId: [existente.instituicaoDestino?.nome ?? null, t.instituicaoDestino],
      };
      alteradas.push(...mudancas.map(([campo, valor]) => {
        const [anterior, posterior] = nomes[campo] ?? [comoTexto(existente[campo as keyof typeof dados]), comoTexto(valor)];
        return { campo: `${numeroDoacao}.${campo.replace(/Id$/, '')}`, anterior, posterior };
      }));
      avisos.push(`${rotulo} (doação ${numeroDoacao}) já estava no banco e foi corrigida.`);
      return false;
    }

    await tx.fichaTransfusional.create({
      data: {
        ...origem,
        ...dados,
        numeroDoacao,
        numeroServico: t.numeroServico,
        tracejador: t.tracejador,
        pagina: t.pagina,
      },
    });
    return true;
  }

  private async salvarPesquisa(
    tx: Tx,
    origem: { pacienteId: string; fichaDigitalizadaId: number },
    p: PesquisaExtraida,
    rotulo: string,
    avisos: string[],
    alteradas: Alteracao[],
  ): Promise<boolean> {
    if (!p.dataPesquisa) {
      avisos.push(`${rotulo} não foi gravada: faltou a data.`);
      return false;
    }

    const { dataPesquisa, responsavel, fenotipagem, anticorpos, pagina, ...resultados } = p;
    const dados = { ...resultados, responsavelPesquisaId: await this.idColaborador(tx, responsavel) };
    // Mesmo paciente + mesma data = a mesma pesquisa: a revisão completa ou corrige o que já foi gravado
    const chave = { pacienteId: origem.pacienteId, dataPesquisa: paraData(dataPesquisa) };
    const existente = await tx.pesquisaAnticorpos.findFirst({
      where: chave,
      include: { fenotipagem: true, anticorpos: true, responsavelPesquisa: true },
    });
    if (existente) {
      const registro = `pesquisa ${dataPesquisa}`;
      const mudancas = diferencas(existente, dados);
      if (mudancas.length) {
        await tx.pesquisaAnticorpos.update({ where: { id: existente.id }, data: Object.fromEntries(mudancas) });
      }
      const nomes = { responsavelPesquisaId: [existente.responsavelPesquisa?.nome ?? null, responsavel] };
      alteradas.push(...comoAlteracoes(registro, existente, mudancas, nomes));

      for (const f of fenotipagem) {
        const atual = existente.fenotipagem.find((e) => e.antigeno === f.antigeno);
        if (atual?.resultado === f.resultado) continue;
        await tx.fenotipagemAntigeno.upsert({
          where: { pesquisaId_antigeno: { pesquisaId: existente.id, antigeno: f.antigeno } },
          create: { pesquisaId: existente.id, ...f },
          update: { resultado: f.resultado },
        });
        alteradas.push({ campo: `${registro}.fenotipagem ${f.antigeno}`, anterior: atual?.resultado ?? null, posterior: f.resultado });
      }
      // Anticorpo só é acrescentado (nunca removido): o que já está no prontuário fica
      const novos = anticorpos.filter(
        (a) => !existente.anticorpos.some((e) => e.especificidade.toLowerCase() === a.especificidade.toLowerCase()),
      );
      if (novos.length) {
        await tx.anticorpoIdentificado.createMany({
          data: novos.map((a) => ({ ...a, pesquisaId: existente.id, data: a.data ? paraData(a.data) : null })),
        });
        alteradas.push(...novos.map((a) => ({ campo: `${registro}.anticorpo`, anterior: null, posterior: a.especificidade })));
      }
      avisos.push(
        alteradas.some((a) => a.campo.startsWith(`${registro}.`))
          ? `${rotulo} (${dataPesquisa}) já estava no banco e foi completada/corrigida.`
          : `${rotulo} (${dataPesquisa}) já estava no banco.`,
      );
      return false;
    }

    await tx.pesquisaAnticorpos.create({
      data: {
        ...dados,
        ...origem,
        pagina,
        dataPesquisa: chave.dataPesquisa,
        fenotipagem: { create: fenotipagem },
        anticorpos: {
          create: anticorpos.map((a) => ({ ...a, data: a.data ? paraData(a.data) : null })),
        },
      },
    });
    return true;
  }

  private async salvarKit(
    tx: Tx,
    origem: { pacienteId: string; fichaDigitalizadaId: number },
    k: KitExtraido,
    rotulo: string,
    avisos: string[],
    alteradas: Alteracao[],
  ): Promise<boolean> {
    const { tipo, dataPesquisa, resultados, pagina, ...campos } = k;
    if (!tipo || !dataPesquisa) {
      avisos.push(`${rotulo} não foi gravado: faltou o tipo (DiaCell/DiaPanel) ou a data.`);
      return false;
    }

    // Mesmo paciente + mesmo tipo + mesma data = a mesma folha: a revisão completa ou corrige o que já foi gravado
    const chave = { pacienteId: origem.pacienteId, tipo, dataPesquisa: paraData(dataPesquisa) };
    const existente = await tx.kitId.findFirst({ where: chave, include: { resultados: true } });
    if (existente) {
      const registro = `${tipo === 'DIAPANEL' ? 'DiaPanel' : 'DiaCell'} ${dataPesquisa}`;
      const mudancas = diferencas(existente, campos);
      if (mudancas.length) {
        await tx.kitId.update({ where: { id: existente.id }, data: Object.fromEntries(mudancas) });
      }
      alteradas.push(...comoAlteracoes(registro, existente, mudancas));
      for (const r of resultados) {
        const { celula, ...leituras } = r;
        const atual = existente.resultados.find((e) => e.celula === celula);
        const novas = atual ? diferencas(atual, leituras) : Object.entries(leituras).filter(([, v]) => v !== null);
        if (!novas.length) continue;
        await tx.resultadoCelula.upsert({
          where: { kitId_celula: { kitId: existente.id, celula } },
          create: { kitId: existente.id, celula, ...leituras },
          update: Object.fromEntries(novas),
        });
        alteradas.push(...comoAlteracoes(`${registro}.célula ${celula}`, atual ?? {}, novas));
      }
      avisos.push(
        alteradas.some((a) => a.campo.startsWith(`${registro}.`))
          ? `${rotulo} (${dataPesquisa}) já estava no banco e foi completado/corrigido.`
          : `${rotulo} (${dataPesquisa}) já estava no banco.`,
      );
      return false;
    }

    await tx.kitId.create({
      data: {
        ...campos,
        ...chave,
        pagina,
        fichaDigitalizadaId: origem.fichaDigitalizadaId,
        // Uma célula repetida na leitura violaria @@unique([kitId, celula]); fica a última
        resultados: {
          create: [...new Map(resultados.map((r) => [r.celula, r])).values()],
        },
      },
    });
    return true;
  }

  // ── Tabelas auxiliares (só busca) ─────────────────────────────────────────

  private async idCidade(
    db: Tx,
    nomeCidade: string | null,
    uf: string | null,
  ): Promise<number | null> {
    if (!nomeCidade || !uf) return null;
    // Sem diferenciar maiúsculas nem acentos: a IA pode ler "Cuiaba" no lugar de "Cuiabá"
    const [cidade] = await db.$queryRaw<{ id: number }[]>`
      SELECT c.id FROM cidade c JOIN estados e ON e.id = c.estado_id
      WHERE unaccent(lower(c.nome_cidade)) = unaccent(lower(${nomeCidade})) AND e.uf = ${uf}
      LIMIT 1`;
    return cidade?.id ?? null;
  }

  /** Inclui as inativas: uma ficha antiga pode citar instituição que não está mais no select. */
  private async idInstituicao(db: Tx, nome: string | null): Promise<number | null> {
    if (!nome) return null;
    const [instituicao] = await db.$queryRaw<{ id: number }[]>`
      SELECT id FROM instituicao WHERE unaccent(lower(nome)) = unaccent(lower(${nome})) LIMIT 1`;
    return instituicao?.id ?? null;
  }

  private async idColaborador(db: Tx, nome: string | null): Promise<number | null> {
    if (!nome) return null;
    const [colaborador] = await db.$queryRaw<{ id: number }[]>`
      SELECT id FROM colaborador WHERE unaccent(lower(nome)) = unaccent(lower(${nome})) LIMIT 1`;
    return colaborador?.id ?? null;
  }
}

/** Cidades (com a UF) e colaboradores citados na ficha. */
function referencias(f: FichaExtraida): Referencia[] {
  const cidade = (rotulo: string, nome: string | null, uf: string | null): Referencia[] =>
    nome ? [{ tipo: 'cidade', rotulo, nome, uf }] : [];
  const colaborador = (rotulo: string, nome: string | null, tipo: 'colaborador' | 'instituicao' = 'colaborador'): Referencia[] =>
    nome ? [{ tipo, rotulo, nome }] : [];
  return [
    ...cidade('Município do paciente', f.paciente.municipio, f.paciente.ufMunicipio),
    ...f.transfusoes.flatMap((t, i) => [
      ...cidade(`Cidade de destino da ${i + 1}ª transfusão`, t.cidadeDestino, t.ufDestino),
      ...colaborador(`Instituição de destino da ${i + 1}ª transfusão`, t.instituicaoDestino, 'instituicao'),
      ...colaborador(`Responsável pela liberação da ${i + 1}ª transfusão`, t.responsavelLiberacao),
    ]),
    ...f.pesquisas.flatMap((p, i) => colaborador(`Responsável pela ${i + 1}ª pesquisa`, p.responsavel)),
  ];
}

/**
 * Teste sem resultado na revisão vira NR na aprovação (só na cópia que vai ser gravada, nunca no rascunho):
 * PAI e prova cruzada das transfusões; PAI, TAD, autocontrole e DC-Screening das pesquisas. Devolve quantos.
 */
function preencherNaoRealizado(f: FichaExtraida): number {
  let total = 0;
  for (const t of f.transfusoes) {
    if (!t.testesPai) {
      t.testesPai = ResultadoTeste.NAO_REALIZADO;
      total++;
    }
    if (!t.provaCruzada) {
      t.provaCruzada = ResultadoProvaCruzada.NAO_REALIZADO;
      total++;
    }
  }
  for (const p of f.pesquisas) {
    for (const campo of ['pai', 'tad', 'autocontrole', 'dcScreening'] as const) {
      if (!p[campo]) {
        p[campo] = ResultadoTeste.NAO_REALIZADO;
        total++;
      }
    }
  }
  return total;
}

/**
 * Campos com valor na revisão e diferentes do que está gravado (vazio na revisão não apaga).
 * Só maiúsculas/minúsculas diferentes ("Negativo" e "NEGATIVO") não contam como mudança.
 */
function diferencas(atual: object, novos: Record<string, unknown>): [string, unknown][] {
  const texto = (v: unknown) => comoTexto(v)?.toLocaleLowerCase('pt-BR') ?? null;
  return Object.entries(novos).filter(
    ([campo, valor]) => valor !== null && texto(valor) !== texto((atual as Record<string, unknown>)[campo]),
  );
}

/** Mudanças em "<registro>.<campo>" para o resumo e a auditoria; `nomes` troca ids pelo nome. */
function comoAlteracoes(
  registro: string,
  atual: object,
  mudancas: [string, unknown][],
  nomes: Record<string, (string | null)[]> = {},
): Alteracao[] {
  return mudancas.map(([campo, valor]) => {
    const [anterior, posterior] = nomes[campo] ?? [comoTexto((atual as Record<string, unknown>)[campo]), comoTexto(valor)];
    return { campo: `${registro}.${campo.replace(/Id$/, '')}`, anterior, posterior };
  });
}

/** Compara pelo valor, não pelo campo: remover uma linha muda os índices das seguintes. */
const chave = (r: Referencia) =>
  `${r.tipo}|${r.nome}|${r.tipo === 'cidade' ? r.uf : ''}`.toLowerCase();
