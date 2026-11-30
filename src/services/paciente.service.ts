import { Injectable, NotFoundException } from '@nestjs/common';
import type { BuscarPacientesDto } from '../dtos/paciente.dto.js';
import { StatusFicha } from '../generated/prisma/enums.js';
import type { PacienteExtraido } from '../types/ficha.types.js';
import {
  codigoFicha,
  codigoLote,
  contem,
  dataSemHora,
  idade,
  igual,
  nomeMunicipio,
  paraData,
} from '../utils/formatos.js';
import { paginado } from '../utils/paginacao.js';
import { gerarXlsx } from '../utils/xlsx.js';
import { PrismaService } from './prisma.service.js';
import { UsuarioService } from './usuario.service.js';

const VALIDADAS = { where: { status: StatusFicha.VALIDADA } } as const;
const COM_UF = { include: { estados: { select: { uf: true } } } } as const;

/**
 * Pacientes são somente leitura na API: só nascem ou mudam pela aprovação de uma ficha.
 * Campo sem informação volta null ("Não informado nos registros validados").
 */
@Injectable()
export class PacienteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly usuarios: UsuarioService,
  ) {}

  async buscar(dto: BuscarPacientesDto, usuarioId: number) {
    const where = {
      ...(dto.nome && { nome: contem(dto.nome) }),
      ...(dto.dataNascimento && { dataNascimento: paraData(dto.dataNascimento) }),
      ...(dto.nomeMae && { nomeMae: contem(dto.nomeMae) }),
      ...(dto.prontuario && { prontuario: dto.prontuario }),
    };
    const [pacientes, total] = await Promise.all([
      this.prisma.paciente.findMany({
        where,
        orderBy: { nome: 'asc' },
        skip: dto.paginacao.skip,
        take: dto.paginacao.take,
        include: {
          municipio: COM_UF,
          _count: { select: { fichasDigitalizadas: VALIDADAS } },
        },
      }),
      this.prisma.paciente.count({ where }),
    ]);

    const itens = pacientes.map((p) => ({
      id: p.id,
      nome: p.nome,
      dataNascimento: dataSemHora(p.dataNascimento),
      idade: idade(p.dataNascimento),
      nomeMae: p.nomeMae,
      prontuario: p.prontuario,
      municipio: nomeMunicipio(p.municipio),
      fichasValidadas: p._count.fichasDigitalizadas,
    }));
    // A lista mostra nome, nascimento e mãe: fica registrado quem buscou e com que filtro
    await this.prisma.eventoAuditoria.create({
      data: {
        tipo: 'CONSULTA',
        usuarioId,
        campo: 'Busca de pacientes',
        justificativa: JSON.stringify({ ...dto, paginacao: undefined }),
      },
    });
    return paginado(itens, total, dto.paginacao);
  }

  /** Cabeçalho da Consulta de prontuário. Grava CONSULTA na auditoria. */
  async detalhe(id: string, usuarioId: number | null) {
    const p = await this.encontrar(id);
    const [fichas, semelhantes, ultimaValidacao] = await Promise.all([
      this.prisma.fichaDigitalizada.findMany({
        where: { pacienteId: id, status: StatusFicha.VALIDADA },
        select: { documento: { select: { totalPaginas: true } } },
      }),
      this.prisma.fichaDigitalizada.findMany({
        where: { pacienteSugeridoId: id, status: { not: StatusFicha.VALIDADA } },
        select: { id: true, status: true },
      }),
      this.ultimaValidacao(id),
    ]);
    await this.registrarConsulta(id, usuarioId);

    return {
      id: p.id,
      nome: p.nome,
      dataNascimento: dataSemHora(p.dataNascimento),
      idade: idade(p.dataNascimento),
      nomeMae: p.nomeMae,
      prontuario: p.prontuario,
      cpf: p.cpf,
      municipio: nomeMunicipio(p.municipio),
      totais: {
        fichasValidadas: fichas.length,
        paginasDeOrigem: fichas.reduce(
          (soma, f) => soma + (f.documento.totalPaginas ?? 0),
          0,
        ),
      },
      ultimaValidacao,
      fichasSemelhantesEmRevisao: semelhantes.map((f) => ({
        id: f.id,
        codigo: codigoFicha(f.id),
        status: f.status,
      })),
    };
  }

  /** Fichas validadas, mais recente primeiro (abas Histórico e Documentos de origem). */
  async historico(id: string) {
    await this.encontrar(id);
    const fichas = await this.prisma.fichaDigitalizada.findMany({
      where: { pacienteId: id, status: StatusFicha.VALIDADA },
      orderBy: { validadoEm: 'desc' },
      include: { documento: true, validadoPor: { select: { nome: true } } },
    });
    return fichas.map((f) => ({
      ficha: { id: f.id, codigo: codigoFicha(f.id) },
      dataAtendimento: dataSemHora(f.dataAtendimento),
      documento: {
        id: f.documento.id,
        nomeOriginal: f.documento.nomeOriginal,
        totalPaginas: f.documento.totalPaginas,
        loteCodigo: codigoLote(f.documento.loteId),
        url: `/api/documentos/${f.documento.id}/arquivo`,
      },
      validacao: { validadoPor: f.validadoPor?.nome ?? null, validadoEm: f.validadoEm },
    }));
  }

  /** Tudo do paciente, cada registro com a ficha e a página de origem. Grava CONSULTA. */
  async fichaCompleta(id: string, usuarioId: number | null) {
    const origem = {
      fichaDigitalizada: { select: { id: true } },
    } as const;
    const p = await this.prisma.paciente.findUnique({
      where: { id },
      include: {
        municipio: COM_UF,
        fichasTransfusionais: {
          orderBy: { dataEnvio: 'desc' },
          include: {
            ...origem,
            cidadeDestino: COM_UF,
            instituicaoDestino: { select: { nome: true } },
            responsavelLiberacao: { select: { nome: true } },
          },
        },
        pesquisasAnticorpos: {
          orderBy: { dataPesquisa: 'desc' },
          include: {
            ...origem,
            fenotipagem: { select: { antigeno: true, resultado: true } },
            anticorpos: {
              orderBy: { id: 'asc' },
              select: { especificidade: true, data: true, classe: true },
            },
            responsavelPesquisa: { select: { nome: true } },
          },
        },
        kitsId: {
          orderBy: { dataPesquisa: 'desc' },
          include: {
            ...origem,
            resultados: {
              orderBy: { celula: 'asc' },
              select: { celula: true, lissCoombs: true, enzima: true, frio: true },
            },
          },
        },
        fichasDigitalizadas: {
          ...VALIDADAS,
          orderBy: { validadoEm: 'desc' },
          include: { documento: true },
        },
      },
    });
    if (!p) throw new NotFoundException(`Paciente ${id} não encontrado.`);
    await this.registrarConsulta(id, usuarioId);

    const deOnde = (r: {
      fichaDigitalizada: { id: number } | null;
      pagina: number | null;
    }) => ({
      fichaCodigo: r.fichaDigitalizada ? codigoFicha(r.fichaDigitalizada.id) : null,
      pagina: r.pagina,
    });
    const kits = p.kitsId.map(
      ({ fichaDigitalizada, fichaDigitalizadaId: _f, pacienteId: _p, ...k }) => ({
        ...k,
        dataPesquisa: dataSemHora(k.dataPesquisa),
        origem: deOnde({ fichaDigitalizada, pagina: k.pagina }),
      }),
    );

    return {
      paciente: {
        id: p.id,
        nome: p.nome,
        nomeSocial: p.nomeSocial,
        sexo: p.sexo,
        raca: p.raca,
        aboRh: p.aboRh,
        dataNascimento: dataSemHora(p.dataNascimento),
        idade: idade(p.dataNascimento),
        prontuario: p.prontuario,
        cpf: p.cpf,
        cartaoSus: p.cartaoSus,
        diagnostico: p.diagnostico,
        nomeMae: p.nomeMae,
        nomePai: p.nomePai,
        alergias: p.alergias,
        municipio: nomeMunicipio(p.municipio),
      },
      ultimaValidacao: await this.ultimaValidacao(id),
      transfusoes: p.fichasTransfusionais.map((t) => ({
        id: t.id,
        dataEnvio: dataSemHora(t.dataEnvio),
        tipoHemocomponente: t.tipoHemocomponente,
        numeroDoacao: t.numeroDoacao,
        numeroServico: t.numeroServico,
        tracejador: t.tracejador,
        grsRhd: t.grsRhd,
        volMl: t.volMl,
        testesPai: t.testesPai,
        provaCruzada: t.provaCruzada,
        destino: nomeMunicipio(t.cidadeDestino),
        instituicaoDestino: t.instituicaoDestino?.nome ?? null,
        responsavelLiberacao: t.responsavelLiberacao?.nome ?? null,
        origem: deOnde(t),
      })),
      pesquisasImunoHematologicas: p.pesquisasAnticorpos.map(
        ({
          fichaDigitalizada,
          fichaDigitalizadaId: _f,
          pacienteId: _p,
          responsavelPesquisaId: _r,
          responsavelPesquisa,
          ...r
        }) => ({
          ...r,
          dataPesquisa: dataSemHora(r.dataPesquisa),
          anticorpos: r.anticorpos.map((a) => ({ ...a, data: dataSemHora(a.data) })),
          responsavel: responsavelPesquisa?.nome ?? null,
          origem: deOnde({ fichaDigitalizada, pagina: r.pagina }),
        }),
      ),
      kitsDiaCell: kits.filter((k) => k.tipo === 'DIACELL'),
      kitsDiaPanel: kits.filter((k) => k.tipo === 'DIAPANEL'),
      documentos: p.fichasDigitalizadas.map((f) => ({
        fichaCodigo: codigoFicha(f.id),
        documentoId: f.documento.id,
        nomeOriginal: f.documento.nomeOriginal,
        totalPaginas: f.documento.totalPaginas,
        validadoEm: f.validadoEm,
        url: `/api/documentos/${f.documento.id}/arquivo`,
      })),
    };
  }

  /** Todos os prontuários em .xlsx: abas Pacientes, Transfusões e Pesquisas. */
  async exportarXlsx(usuarioId: number): Promise<Buffer> {
    await this.usuarios.exigirAtivo(usuarioId);
    const pacientes = await this.prisma.paciente.findMany({
      orderBy: { nome: 'asc' },
      include: {
        municipio: COM_UF,
        fichasTransfusionais: {
          orderBy: { dataEnvio: 'asc' },
          include: {
            cidadeDestino: COM_UF,
            instituicaoDestino: { select: { nome: true } },
            responsavelLiberacao: { select: { nome: true } },
          },
        },
        pesquisasAnticorpos: {
          orderBy: { dataPesquisa: 'asc' },
          include: { responsavelPesquisa: { select: { nome: true } } },
        },
      },
    });
    const data = (d: Date | null) => (d ? dataSemHora(d).split('-').reverse().join('/') : '');
    const quem = (p: { nome: string; prontuario: number | null }) => [p.nome, p.prontuario ?? ''];
    return gerarXlsx({
      Pacientes: [
        ['Nome', 'Prontuário', 'Nascimento', 'Sexo', 'Raça/cor', 'ABO/Rh', 'CPF', 'Cartão SUS',
          'Nome social', 'Mãe', 'Pai', 'Município', 'Diagnóstico', 'Alergias'],
        ...pacientes.map((p) => [
          ...quem(p), data(p.dataNascimento), enumTexto(p.sexo), enumTexto(p.raca), enumTexto(p.aboRh),
          p.cpf ?? '', p.cartaoSus ?? '', p.nomeSocial ?? '', p.nomeMae ?? '', p.nomePai ?? '',
          nomeMunicipio(p.municipio) ?? '', p.diagnostico ?? '', p.alergias ?? '',
        ]),
      ],
      Transfusões: [
        ['Paciente', 'Prontuário', 'Data', 'Hemocomponente', 'Nº doação', 'GR.S/RhD', 'Volume (mL)',
          'PAI', 'Prova cruzada', 'Destino', 'Instituição', 'Responsável'],
        ...pacientes.flatMap((p) => p.fichasTransfusionais.map((t) => [
          ...quem(p), data(t.dataEnvio), t.tipoHemocomponente, t.numeroDoacao, enumTexto(t.grsRhd), t.volMl,
          enumTexto(t.testesPai), enumTexto(t.provaCruzada), nomeMunicipio(t.cidadeDestino) ?? '',
          t.instituicaoDestino?.nome ?? '', t.responsavelLiberacao?.nome ?? '',
        ])),
      ],
      Pesquisas: [
        ['Paciente', 'Prontuário', 'Data', 'GS', 'Rh', 'D fraco', 'PAI', 'TAD', 'Autocontrole',
          'DC-Screening', 'Especificidade', 'Interpretação', 'Observação', 'Solicitante', 'Responsável'],
        ...pacientes.flatMap((p) => p.pesquisasAnticorpos.map((q) => [
          ...quem(p), data(q.dataPesquisa), enumTexto(q.gs), enumTexto(q.rh), q.dFraco ?? '',
          enumTexto(q.pai), enumTexto(q.tad), enumTexto(q.autocontrole), enumTexto(q.dcScreening),
          q.especificidade ?? '', q.interpretacao ?? '', q.observacao ?? '', q.solicitante ?? '', q.responsavelPesquisa?.nome ?? '',
        ])),
      ],
    });
  }

  /**
   * Pacientes já cadastrados com o mesmo nome (sem diferenciar maiúsculas).
   * É uma sugestão de comparação, não a confirmação de que é a mesma pessoa.
   */
  async semelhantes(p: Pick<PacienteExtraido, 'nome' | 'dataNascimento' | 'nomeMae'>) {
    // Só pelo nome: DN e mãe lidos errado não escondem o paciente; "coincide" mostra o resto à revisora
    if (!p.nome) return [];

    const pacientes = await this.prisma.paciente.findMany({
      where: { nome: igual(p.nome) },
      take: 10,
      include: { _count: { select: { fichasDigitalizadas: VALIDADAS } } },
    });
    const mesmo = (a: string | null, b: string | null) =>
      !!a && !!b && a.localeCompare(b, 'pt-BR', { sensitivity: 'base' }) === 0;

    return pacientes
      .map((x) => ({
        id: x.id,
        nome: x.nome,
        dataNascimento: dataSemHora(x.dataNascimento),
        nomeMae: x.nomeMae,
        prontuario: x.prontuario,
        fichasValidadas: x._count.fichasDigitalizadas,
        coincide: [
          mesmo(x.nome, p.nome) && 'nome',
          dataSemHora(x.dataNascimento) === p.dataNascimento && 'dataNascimento',
          mesmo(x.nomeMae, p.nomeMae) && 'nomeMae',
        ].filter((c): c is string => !!c),
      }))
      .sort((a, b) => b.coincide.length - a.coincide.length);
  }

  // ── Apoio ─────────────────────────────────────────────────────────────────

  private async encontrar(id: string) {
    const p = await this.prisma.paciente.findUnique({
      where: { id },
      include: { municipio: COM_UF },
    });
    if (!p) throw new NotFoundException(`Paciente ${id} não encontrado.`);
    return p;
  }

  private async ultimaValidacao(pacienteId: string) {
    const f = await this.prisma.fichaDigitalizada.findFirst({
      where: { pacienteId, status: StatusFicha.VALIDADA },
      orderBy: { validadoEm: 'desc' },
      include: { validadoPor: { select: { nome: true } } },
    });
    return f
      ? {
          fichaCodigo: codigoFicha(f.id),
          validadoPor: f.validadoPor?.nome ?? null,
          validadoEm: f.validadoEm,
        }
      : null;
  }

  private async registrarConsulta(pacienteId: string, usuarioId: number | null) {
    if (usuarioId !== null) await this.usuarios.exigirAtivo(usuarioId);
    await this.prisma.eventoAuditoria.create({
      data: { tipo: 'CONSULTA', usuarioId, pacienteId },
    });
  }
}

/** Valor de enum legível: A_POSITIVO → A+, NAO_REALIZADO → NAO REALIZADO. */
const enumTexto = (v: string | null) =>
  v ? v.replace(/_POSITIVO$/, '+').replace(/_NEGATIVO$/, '-').replace(/_/g, ' ') : '';
