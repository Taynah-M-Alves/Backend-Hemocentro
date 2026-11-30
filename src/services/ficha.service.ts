import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  FINALIZADAS,
  STATUS_REVISAO,
  type AlterarDadosDto,
  type AprovarFichaDto,
  type AssumirRevisaoDto,
  type FiltroFichasDto,
  type PendenciaDto,
  type RecusarFichaDto,
} from '../dtos/ficha.dto.js';
import type { Prisma } from '../generated/prisma/client.js';
import { StatusFicha } from '../generated/prisma/enums.js';
import type { FichaExtraida } from '../types/ficha.types.js';
import { mensagemDeErro } from '../utils/erros.js';
import {
  camposFaltandoNaTransfusao,
  dataIso,
  exigirIdentificacao,
  sanitizarFicha,
} from '../utils/ficha-sanitize.js';
import { gravarCaminho, lerCaminho, partesDoCaminho } from '../utils/caminho.js';
import { codigoFicha, codigoLote, dataSemHora, paraData } from '../utils/formatos.js';
import { paginado } from '../utils/paginacao.js';
import { FichaPersistenciaService, type ResultadoGravacao } from './ficha-persistencia.service.js';
import { PacienteService } from './paciente.service.js';
import { PrismaService } from './prisma.service.js';
import { UsuarioService } from './usuario.service.js';

type Alerta =
  | 'NASCIMENTO_AUSENTE'
  | 'CAMPOS_OBRIGATORIOS_AUSENTES'
  | 'POSSIVEL_DUPLICIDADE';

/** Erro de mentira que desfaz a transação da prévia do aprovar. */
const DESFAZER = Symbol('desfazer');

const DETALHE = {
  documento: true,
  revisor: { select: { id: true, nome: true } },
  validadoPor: { select: { id: true, nome: true } },
  pacienteSugerido: true,
} as const;

type FichaComDetalhe = Prisma.FichaDigitalizadaGetPayload<{ include: typeof DETALHE }>;

/** De onde dá para recusar; em EM_REVISAO, só o revisor atual. */
const RECUSAVEIS: StatusFicha[] = [
  StatusFicha.FALHA_LEITURA,
  StatusFicha.AGUARDANDO_REVISAO,
  StatusFicha.EM_REVISAO,
  StatusFicha.COM_PENDENCIA,
];

/**
 * Fila de revisão e Revisar ficha. Enquanto não é aprovada, a leitura da IA fica só em
 * dadosExtraidos; aprovar é a única ação que grava nas tabelas clínicas.
 * Ação fora da ordem do fluxo de status responde 409.
 */
@Injectable()
export class FichaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly usuarios: UsuarioService,
    private readonly pacientes: PacienteService,
    private readonly persistencia: FichaPersistenciaService,
  ) {}

  // shortcut: filtra a busca e ordena por alerta em memória (os alertas vêm do JSON lido);
  // serve para as ~850 fichas do acervo. Se passar de dezenas de milhares, mover para SQL.
  async listar(dto: FiltroFichasDto) {
    const [fichas, porStatus] = await Promise.all([
      this.prisma.fichaDigitalizada.findMany({
        where: {
          status: { in: dto.status },
          ...(dto.loteId && { documento: { loteId: dto.loteId } }),
          ...(dto.revisorId && { revisorId: dto.revisorId }),
        },
        orderBy: { criadoEm: 'desc' },
        include: {
          documento: { select: { loteId: true } },
          revisor: { select: { id: true, nome: true } },
        },
      }),
      this.prisma.fichaDigitalizada.groupBy({
        by: ['status'],
        where: { status: { in: dto.escopo } },
        _count: true,
      }),
    ]);

    let itens = fichas.map((f) => {
      const dados = f.dadosExtraidos as FichaExtraida | null;
      return {
        id: f.id,
        codigo: codigoFicha(f.id),
        status: f.status,
        documentoId: f.documentoId,
        erroLeitura: f.erroLeitura,
        falhouEm: f.falhouEm,
        paciente: dados && {
          nome: dados.paciente.nome,
          dataNascimento: dados.paciente.dataNascimento,
          nomeMae: dados.paciente.nomeMae,
        },
        lote: { id: f.documento.loteId, codigo: codigoLote(f.documento.loteId) },
        revisor: f.revisor,
        desde: f.revisaoIniciadaEm ?? f.criadoEm,
        alertas: alertas(dados, f.pacienteSugeridoId),
      };
    });

    if (dto.busca) {
      const termo = semAcento(dto.busca);
      const data = dataIso(dto.busca);
      itens = itens.filter(
        ({ paciente: p }) =>
          !!p &&
          (semAcento(p.nome ?? '').includes(termo) ||
            semAcento(p.nomeMae ?? '').includes(termo) ||
            (!!data && p.dataNascimento === data)),
      );
    }
    if (dto.ordenar === 'atencao') {
      // Com alerta primeiro; entre elas, as que esperam há mais tempo
      itens.sort(
        (a, b) =>
          b.alertas.length - a.alertas.length || a.desde.getTime() - b.desde.getTime(),
      );
    } else if (dto.ordenar === 'pendencias') {
      // COM_PENDENCIA → EM_REVISAO → AGUARDANDO_REVISAO → VALIDADA; outros status no fim.
      // O sort é estável, então dentro de cada status segue a mais recente primeiro.
      itens.sort((a, b) => prioridade(a.status) - prioridade(b.status));
    }

    const contagem = Object.fromEntries(porStatus.map((s) => [s.status, s._count]));
    const { skip, take } = dto.paginacao;
    return {
      contadores: {
        todas: porStatus
          .filter((s) => !FINALIZADAS.includes(s.status))
          .reduce((soma, s) => soma + s._count, 0),
        ...contagem,
      },
      ...paginado(itens.slice(skip, skip + take), itens.length, dto.paginacao),
    };
  }

  /**
   * Com usuarioId, grava CONSULTA: a ficha traz nome, mãe, nascimento e transfusões lidos pela IA.
   * Sem ele, é a resposta de uma edição, que já fica na auditoria como edição.
   */
  async detalhe(id: number, usuarioId?: number) {
    const ficha = await this.carregar(id);
    if (usuarioId !== undefined) {
      await this.prisma.eventoAuditoria.create({
        data: { tipo: 'CONSULTA', ...this.alvo(ficha), pacienteId: ficha.pacienteId, usuarioId },
      });
    }
    const recusa =
      ficha.status === StatusFicha.RECUSADA
        ? await this.prisma.eventoAuditoria.findFirst({
            where: { fichaId: id, tipo: 'FICHA_RECUSADA' },
            orderBy: { ocorridoEm: 'desc' },
            include: { usuario: { select: { id: true, nome: true } } },
          })
        : null;
    // Motivo da última pendência, para quem retoma a revisão saber o que falta resolver.
    const comPendencia: StatusFicha[] = [StatusFicha.COM_PENDENCIA, StatusFicha.EM_REVISAO];
    const pendencia = comPendencia.includes(ficha.status)
      ? await this.prisma.eventoAuditoria.findFirst({
          where: { fichaId: id, tipo: 'PENDENCIA_SINALIZADA' },
          orderBy: { ocorridoEm: 'desc' },
          include: { usuario: { select: { id: true, nome: true } } },
        })
      : null;
    return {
      ...this.formatar(ficha),
      recusa: recusa && {
        motivo: recusa.valorPosterior,
        observacao: recusa.justificativa,
        recusadoPor: recusa.usuario,
        recusadoEm: recusa.ocorridoEm,
      },
      pendencia: pendencia && {
        motivo: pendencia.justificativa,
        sinalizadoPor: pendencia.usuario,
        sinalizadoEm: pendencia.ocorridoEm,
      },
    };
  }

  /** AGUARDANDO_REVISAO ou COM_PENDENCIA → EM_REVISAO, com quem chamou como revisor. */
  async iniciarRevisao(id: number, usuarioId: number) {
    const usuario = await this.usuarios.exigirAtivo(usuarioId);
    const ficha = await this.carregar(id);
    const livres: StatusFicha[] = [StatusFicha.AGUARDANDO_REVISAO, StatusFicha.COM_PENDENCIA];
    if (!livres.includes(ficha.status)) throw foraDeOrdem(ficha, 'iniciar a revisão');

    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.fichaDigitalizada.updateMany({
        where: { id, status: { in: livres } },
        data: {
          status: StatusFicha.EM_REVISAO,
          revisorId: usuario.id,
          revisaoIniciadaEm: new Date(),
        },
      });
      if (!count) throw new ConflictException('Outra pessoa iniciou esta revisão agora há pouco.');
      await tx.eventoAuditoria.create({
        data: { tipo: 'REVISAO_INICIADA', ...this.alvo(ficha), usuarioId: usuario.id },
      });
    });
    return { id, status: StatusFicha.EM_REVISAO, revisor: usuario };
  }

  /** Tira a ficha de quem está revisando e passa para quem chamou. */
  async assumirRevisao(id: number, usuarioId: number, dto: AssumirRevisaoDto) {
    const usuario = await this.usuarios.exigirAtivo(usuarioId);
    const ficha = await this.carregar(id);
    if (ficha.status !== StatusFicha.EM_REVISAO) {
      throw foraDeOrdem(ficha, 'assumir a revisão (use "iniciar-revisao" numa ficha livre)');
    }
    if (ficha.revisorId === usuario.id) {
      throw new ConflictException('Esta revisão já é sua.');
    }

    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.fichaDigitalizada.updateMany({
        where: { id, status: StatusFicha.EM_REVISAO, revisorId: ficha.revisorId },
        data: { revisorId: usuario.id, revisaoIniciadaEm: new Date() },
      });
      if (!count) throw new ConflictException('A revisão mudou de mãos agora há pouco. Recarregue a ficha.');
      await tx.eventoAuditoria.create({
        data: {
          tipo: 'REVISAO_ASSUMIDA',
          ...this.alvo(ficha),
          usuarioId: usuario.id,
          valorAnterior: ficha.revisor?.nome ?? null,
          valorPosterior: usuario.nome,
          justificativa: dto.justificativa,
        },
      });
    });
    return { id, status: StatusFicha.EM_REVISAO, revisor: usuario, revisorAnterior: ficha.revisor };
  }

  /** Salva correções no rascunho. Cada campo alterado vira um CAMPO_EDITADO na auditoria. */
  async alterarDados(id: number, usuarioId: number, dto: AlterarDadosDto) {
    await this.usuarios.exigirAtivo(usuarioId);
    const ficha = await this.carregar(id);
    exigirRevisor(ficha, usuarioId);

    const original = ficha.dadosExtraidos as unknown as FichaExtraida;
    let dados = sanitizarFicha(original);
    const eventos: Prisma.EventoAuditoriaCreateManyInput[] = [];

    for (const a of dto.alteracoes) {
      const partes = partesDoCaminho(a.campo);
      const anterior = lerCaminho(dados, partes);
      gravarCaminho(dados, partes, a.valor);
      // Texto da especificidade editado: a lista de anticorpos é refeita a partir dele
      if (partes[0] === 'pesquisas' && partes[2] === 'especificidade' && partes.length === 3) {
        gravarCaminho(dados, [...partes.slice(0, 2), 'anticorpos'], null);
      }
      // Converte para os tipos do banco; valor que não se encaixa no campo vira null
      dados = sanitizarFicha(dados);

      const gravado = lerCaminho(dados, partes);
      const ehItemInteiro = typeof a.valor === 'object' && a.valor !== null;
      if (a.valor !== null && !ehItemInteiro && (gravado === null || gravado === undefined)) {
        throw new BadRequestException(
          `Valor inválido para "${a.campo}": ${JSON.stringify(a.valor)}.`,
        );
      }
      // Item inteiro (ex.: lista de anticorpos): recusa se algum valor enviado virou null
      const recusado = ehItemInteiro ? valorRecusado(a.valor, gravado, a.campo) : null;
      if (recusado) throw new BadRequestException(mensagemRecusado(recusado.campo, recusado.valor));
      eventos.push({
        tipo: 'CAMPO_EDITADO',
        ...this.alvo(ficha),
        usuarioId,
        campo: a.campo,
        pagina: a.pagina,
        valorAnterior: comoTexto(anterior),
        valorPosterior: comoTexto(gravado),
        justificativa: a.justificativa,
      });
    }

    const invalidas = await this.persistencia.referenciasInvalidas(this.prisma, dados, original);
    if (invalidas.length) throw new BadRequestException(invalidas.join(' '));

    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.fichaDigitalizada.updateMany({
        where: { id, status: StatusFicha.EM_REVISAO, revisorId: usuarioId },
        data: { dadosExtraidos: dados as unknown as Prisma.InputJsonValue },
      });
      if (!count) throw new ConflictException('A ficha mudou de revisor ou de status. Recarregue a ficha.');
      await tx.eventoAuditoria.createMany({ data: eventos });
    });
    return this.detalhe(id);
  }

  /** EM_REVISAO → COM_PENDENCIA, com o motivo na auditoria. */
  async sinalizarPendencia(id: number, usuarioId: number, dto: PendenciaDto) {
    await this.usuarios.exigirAtivo(usuarioId);
    const ficha = await this.carregar(id);
    exigirRevisor(ficha, usuarioId);

    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.fichaDigitalizada.updateMany({
        where: { id, status: StatusFicha.EM_REVISAO, revisorId: usuarioId },
        data: { status: StatusFicha.COM_PENDENCIA, revisorId: null, revisaoIniciadaEm: null },
      });
      if (!count) throw new ConflictException('A ficha mudou de revisor ou de status. Recarregue a ficha.');
      await tx.eventoAuditoria.create({
        data: {
          tipo: 'PENDENCIA_SINALIZADA',
          ...this.alvo(ficha),
          usuarioId,
          justificativa: dto.motivo,
        },
      });
    });
    return { id, status: StatusFicha.COM_PENDENCIA };
  }

  /**
   * Documento ilegível ou que não é ficha → RECUSADA. Sai da fila de revisão e não grava
   * nada nas tabelas clínicas; o motivo e a observação ficam na auditoria.
   */
  async recusar(id: number, usuarioId: number, dto: RecusarFichaDto) {
    const usuario = await this.usuarios.exigirAtivo(usuarioId);
    const ficha = await this.carregar(id);
    if (!RECUSAVEIS.includes(ficha.status)) throw foraDeOrdem(ficha, 'recusar');
    if (ficha.status === StatusFicha.EM_REVISAO) exigirRevisor(ficha, usuarioId);

    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.fichaDigitalizada.updateMany({
        where: { id, status: ficha.status, revisorId: ficha.revisorId },
        data: { status: StatusFicha.RECUSADA, revisorId: null, revisaoIniciadaEm: null },
      });
      if (!count) throw new ConflictException('A ficha mudou de revisor ou de status. Recarregue a ficha.');
      await tx.eventoAuditoria.create({
        data: {
          tipo: 'FICHA_RECUSADA',
          ...this.alvo(ficha),
          usuarioId,
          valorAnterior: ficha.status,
          valorPosterior: dto.motivo,
          justificativa: dto.observacao,
        },
      });
    });
    return { id, status: StatusFicha.RECUSADA, motivo: dto.motivo, recusadoPor: usuario };
  }

  /**
   * Valida a ficha e grava paciente, transfusões, pesquisas e kits numa transação só.
   * Com pacienteId, liga a ficha a esse paciente; sem ele, cria um paciente novo.
   */
  async aprovar(id: number, usuarioId: number, dto: AprovarFichaDto) {
    const { usuario, ficha, dados, identificado } = await this.conferirAprovacao(id, usuarioId, dto);

    const validadoEm = new Date();
    const { resumo, avisos } = await this.prisma.$transaction(
      async (tx) => {
        const gravacao = await this.persistencia.salvar(tx, identificado, id, dto.pacienteId);
        const { count } = await tx.fichaDigitalizada.updateMany({
          where: { id, status: StatusFicha.EM_REVISAO, revisorId: usuarioId },
          data: {
            status: StatusFicha.VALIDADA,
            pacienteId: gravacao.resumo.pacienteId,
            dataAtendimento: dados.dataAtendimento && paraData(dados.dataAtendimento),
            motivo: dados.motivo,
            validadoPorId: usuarioId,
            validadoEm,
          },
        });
        if (!count) throw new ConflictException('A ficha mudou de revisor ou de status. Recarregue a ficha.');

        const alvo = { ...this.alvo(ficha), usuarioId, pacienteId: gravacao.resumo.pacienteId };
        await tx.eventoAuditoria.createMany({
          data: [
            { tipo: 'FICHA_VALIDADA', ...alvo },
            ...(dto.pacienteId ? [{ tipo: 'VINCULO_CONFIRMADO' as const, ...alvo }] : []),
            // Cadastro do paciente trocado pelo valor escolhido na revisão
            ...gravacao.pacienteAlterado.map((m) => ({
              tipo: 'CAMPO_EDITADO' as const,
              ...alvo,
              campo: `paciente.${m.campo}`,
              valorAnterior: m.anterior,
              valorPosterior: m.posterior,
              justificativa: 'Cadastro do paciente atualizado na aprovação',
            })),
            // Transfusão que já estava no prontuário, corrigida na revisão
            ...gravacao.transfusoesAlteradas.map((m) => ({
              tipo: 'CAMPO_EDITADO' as const,
              ...alvo,
              campo: `transfusao.${m.campo}`,
              valorAnterior: m.anterior,
              valorPosterior: m.posterior,
              justificativa: 'Transfusão do prontuário corrigida na aprovação',
            })),
            // Pesquisa ou kit Bio-Rad que já estava no prontuário, completado ou corrigido na revisão
            ...gravacao.examesAlterados.map((m) => ({
              tipo: 'CAMPO_EDITADO' as const,
              ...alvo,
              campo: m.campo.slice(0, 100),
              valorAnterior: m.anterior,
              valorPosterior: m.posterior,
              justificativa: 'Exame do prontuário completado ou corrigido na aprovação',
            })),
          ],
        });
        return gravacao;
      },
      { timeout: 30_000 },
    );

    return {
      id,
      status: StatusFicha.VALIDADA,
      validadoPor: usuario,
      validadoEm,
      gravacao: resumo,
      avisos,
    };
  }

  /**
   * O que a aprovação gravaria, sem gravar: roda a mesma gravação numa transação e desfaz no fim.
   * Dá os mesmos 409/422 do aprovar. A tela mostra o resumo antes de confirmar.
   */
  async previaAprovacao(id: number, usuarioId: number, dto: AprovarFichaDto) {
    const { identificado } = await this.conferirAprovacao(id, usuarioId, dto);
    let previa: ResultadoGravacao | undefined;
    await this.prisma
      .$transaction(
        async (tx) => {
          previa = await this.persistencia.salvar(tx, identificado, id, dto.pacienteId);
          throw DESFAZER;
        },
        { timeout: 30_000 },
      )
      .catch((err: unknown) => {
        if (err !== DESFAZER) throw err;
      });
    return previa;
  }

  /** Regras de antes de gravar, comuns ao aprovar e à prévia. */
  private async conferirAprovacao(id: number, usuarioId: number, dto: AprovarFichaDto) {
    const usuario = await this.usuarios.exigirAtivo(usuarioId);
    const ficha = await this.carregar(id);
    exigirRevisor(ficha, usuarioId);

    const dados = sanitizarFicha(ficha.dadosExtraidos);
    try {
      exigirIdentificacao(dados);
    } catch (err) {
      throw new UnprocessableEntityException(`${mensagemDeErro(err)} Corrija antes de aprovar.`);
    }
    const invalidas = [
      ...dados.transfusoes.flatMap((t, i) =>
        t.cidadeDestino ? [] : [`Informe a cidade de destino da ${i + 1}ª transfusão.`],
      ),
      ...(await this.persistencia.referenciasInvalidas(this.prisma, dados)),
    ];
    if (invalidas.length) {
      throw new UnprocessableEntityException(`${invalidas.join(' ')} Corrija antes de aprovar.`);
    }
    const identificado = dados as FichaExtraida & {
      paciente: { nome: string };
    };
    const { prontuario } = dados.paciente;
    if (!dto.pacienteId && prontuario) {
      const existente = await this.prisma.paciente.findUnique({ where: { prontuario } });
      if (existente) {
        // pacienteId fora do texto: a tela usa para ligar a ficha, quem revisa só lê a mensagem
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: `O prontuário ${prontuario} já é do paciente ${existente.nome}. Ligue a ficha a esse paciente ou corrija o prontuário.`,
          pacienteId: existente.id,
        });
      }
    }
    return { usuario, ficha, dados, identificado };
  }

  /** Os nºs de doação da lista que já têm transfusão gravada (o nº é único no banco). */
  async doacoesExistentes(numeros: string[]): Promise<string[]> {
    if (!numeros.length) return [];
    const achadas = await this.prisma.fichaTransfusional.findMany({
      where: { numeroDoacao: { in: numeros } },
      select: { numeroDoacao: true },
    });
    return achadas.map((t) => t.numeroDoacao);
  }

  /** Pacientes já cadastrados parecidos com o paciente lido na ficha. */
  async semelhantes(id: number) {
    const ficha = await this.carregar(id);
    const dados = ficha.dadosExtraidos as FichaExtraida | null;
    return dados ? this.pacientes.semelhantes(dados.paciente) : [];
  }

  // ── Apoio ─────────────────────────────────────────────────────────────────

  private async carregar(id: number): Promise<FichaComDetalhe> {
    const ficha = await this.prisma.fichaDigitalizada.findUnique({
      where: { id },
      include: DETALHE,
    });
    if (!ficha) throw new NotFoundException(`Ficha ${id} não encontrada.`);
    return ficha;
  }

  /** Ligações do evento de auditoria com a ficha, o documento e o lote. */
  private alvo(ficha: FichaComDetalhe) {
    return { fichaId: ficha.id, documentoId: ficha.documentoId, loteId: ficha.documento.loteId };
  }

  private formatar(f: FichaComDetalhe) {
    const dados = f.dadosExtraidos ? sanitizarFicha(f.dadosExtraidos) : null;
    const s = f.pacienteSugerido;
    return {
      id: f.id,
      codigo: codigoFicha(f.id),
      status: f.status,
      provedorIa: f.documento.provedorIa,
      erroLeitura: f.erroLeitura,
      falhouEm: f.falhouEm,
      documento: {
        id: f.documento.id,
        nomeOriginal: f.documento.nomeOriginal,
        totalPaginas: f.documento.totalPaginas,
        url: `/api/documentos/${f.documento.id}/arquivo`,
      },
      lote: { id: f.documento.loteId, codigo: codigoLote(f.documento.loteId) },
      revisor: f.revisor,
      revisaoIniciadaEm: f.revisaoIniciadaEm,
      dados,
      pacienteSugerido: s && {
        id: s.id,
        nome: s.nome,
        dataNascimento: dataSemHora(s.dataNascimento),
        nomeMae: s.nomeMae,
      },
      pacienteId: f.pacienteId,
      validadoPor: f.validadoPor,
      validadoEm: f.validadoEm,
      alertas: alertas(dados, f.pacienteSugeridoId),
    };
  }
}

// ── Regras ────────────────────────────────────────────────────────────────────

/** "pesquisas[0].anticorpos[1].data" → "A data do 2º anticorpo da 1ª pesquisa (...) é inválida..." */
function mensagemRecusado(campo: string, valor: unknown): string {
  const anticorpo = /^pesquisas\[(\d+)\]\.anticorpos\[(\d+)\]\.data$/.exec(campo);
  if (!anticorpo) return `Valor inválido para "${campo}": ${JSON.stringify(valor)}.`;
  const data = String(valor).replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1');
  const [, pesquisa, item] = anticorpo;
  return (
    `A data do ${Number(item) + 1}º anticorpo da ${Number(pesquisa) + 1}ª pesquisa ("${data}") é inválida. ` +
    `Selecione uma data até ${new Date().getFullYear() + 1}.`
  );
}

/** Primeiro valor preenchido de `enviado` que o sanitize trocou por null em `gravado`. */
function valorRecusado(
  enviado: unknown,
  gravado: unknown,
  campo: string,
): { campo: string; valor: unknown } | null {
  if (enviado === null || enviado === '') return null;
  if (typeof enviado !== 'object') return gravado === null ? { campo, valor: enviado } : null;
  for (const [chave, valor] of Object.entries(enviado)) {
    const sub = Array.isArray(enviado) ? `${campo}[${chave}]` : `${campo}.${chave}`;
    const filho = (gravado as Record<string, unknown> | null | undefined)?.[chave];
    const recusado = valorRecusado(valor, filho, sub);
    if (recusado) return recusado;
  }
  return null;
}

/** Calculados a partir da leitura; ordenar=atencao coloca primeiro quem tem alerta. */
function alertas(dados: FichaExtraida | null, pacienteSugeridoId: string | null): Alerta[] {
  if (!dados) return [];
  const faltaObrigatorio =
    !dados.paciente.nome ||
    dados.transfusoes.some((t) => camposFaltandoNaTransfusao(t).length > 0) ||
    dados.pesquisas.some((p) => !p.dataPesquisa) ||
    dados.kits.some((k) => !k.tipo || !k.dataPesquisa);
  return [
    !dados.paciente.dataNascimento && ('NASCIMENTO_AUSENTE' as const),
    faltaObrigatorio && ('CAMPOS_OBRIGATORIOS_AUSENTES' as const),
    !!pacienteSugeridoId && ('POSSIVEL_DUPLICIDADE' as const),
  ].filter((a): a is Alerta => !!a);
}

/** Regra de dono: em EM_REVISAO, só o revisor atual pode salvar, sinalizar, aprovar ou recusar. */
function exigirRevisor(ficha: FichaComDetalhe, usuarioId: number): void {
  if (ficha.status !== StatusFicha.EM_REVISAO) {
    throw foraDeOrdem(ficha, 'alterar (inicie a revisão primeiro)');
  }
  if (ficha.revisorId !== usuarioId) {
    throw new ConflictException(
      `A ficha está em revisão por ${ficha.revisor?.nome ?? 'outra pessoa'}. Use "assumir-revisao" para continuar.`,
    );
  }
}

const foraDeOrdem = (ficha: { id: number; status: StatusFicha }, acao: string) =>
  new ConflictException(
    `A ficha ${codigoFicha(ficha.id)} está em ${ficha.status}; não é possível ${acao}.`,
  );

const prioridade = (status: StatusFicha) => {
  const i = STATUS_REVISAO.indexOf(status);
  return i < 0 ? STATUS_REVISAO.length : i;
};

const semAcento = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Valor de um campo como texto para a auditoria (null = vazio). */
const comoTexto = (v: unknown) =>
  v === null || v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v);
