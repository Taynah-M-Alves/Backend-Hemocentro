import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import type { CriarColaboradorDto } from '../dtos/colaborador.dto.js';
import { motivoAtivo, registrarCadastro } from '../utils/auditoria-cadastro.js';
import { PrismaService } from './prisma.service.js';
@Injectable()
export class ColaboradorService {
  constructor(private readonly prisma: PrismaService) {}

  async buscar(busca?: string, ativo?: boolean) {
    const termo = busca?.trim();

    if (termo && termo.length < 2) {
      throw new BadRequestException('"busca" precisa ter pelo menos 2 letras.');
    }

    // Sem diferenciar maiúsculas nem acentos (unaccent do Postgres): "marcia" acha "Márcia"
    const where = termo
      ? {
          id: {
            in: (
              await this.prisma.$queryRaw<{ id: number }[]>`
                SELECT id FROM colaborador
                WHERE unaccent(nome) ILIKE unaccent(${`%${termo.replace(/[\\%_]/g, '\\$&')}%`})`
            ).map((c) => c.id),
          },
        }
      : {};

    const colaboradores = await this.prisma.colaborador.findMany({
      where: { ...where, ativo },
      orderBy: { nome: 'asc' },
      take: 20,
      include: { usuario: { select: { id: true } } },
    });
    return colaboradores.map(({ id, nome, ativo, usuario }) => ({
      id,
      nome,
      ativo,
      usuarioId: usuario?.id ?? null,
    }));
  }

  /** Administração: lista todos, sem o limite da busca das fichas. */
  async listarGerenciamento() {
    const colaboradores = await this.prisma.colaborador.findMany({
      orderBy: { nome: 'asc' },
      select: {
        id: true,
        nome: true,
        ativo: true,
        usuario: { select: { id: true } },
      },
    });

    return colaboradores.map(({ id, nome, ativo, usuario }) => ({
      id,
      nome,
      ativo,
      usuarioId: usuario?.id ?? null,
    }));
  }

  criar(dto: CriarColaboradorDto, autorId: number | null) {
    return this.salvar(dto, autorId);
  }

  /** 404 se não existir (filtro do Prisma); 409 se outro colaborador já tiver o nome. */
  alterar(id: number, dto: CriarColaboradorDto, autorId: number | null) {
    return this.salvar(dto, autorId, id);
  }

  definirAtivo(id: number, ativo: boolean, autorId: number | null) {
    return this.prisma.$transaction(async (tx) => {
      const antes = await tx.colaborador.findUniqueOrThrow({ where: { id } });
      const depois = await tx.colaborador.update({ where: { id }, data: { ativo } });
      if (antes.ativo !== ativo) {
        await registrarCadastro(tx, autorId, { colaboradorId: id }, 'ativo', String(antes.ativo), String(ativo), motivoAtivo(ativo));
      }
      return depois;
    });
  }

  /** Confere e grava na mesma transação, impedindo duplicatas simultâneas por estas rotas. */
  private salvar(dto: CriarColaboradorDto, autorId: number | null, id?: number) {
    return this.prisma.$transaction(
      async (tx) => {
        const [existe] = await tx.$queryRaw<{ id: number }[]>`
          SELECT id FROM colaborador
          WHERE unaccent(lower(trim(nome))) = unaccent(lower(trim(${dto.nome})))
            AND id <> ${id ?? 0}
          LIMIT 1`;
        if (existe) {
          throw new ConflictException(
            `Já existe colaborador com o nome "${dto.nome}", ativo ou inativo.`,
          );
        }
        if (id === undefined) {
          const novo = await tx.colaborador.create({ data: dto });
          await registrarCadastro(tx, autorId, { colaboradorId: novo.id }, null, null, novo.nome, 'Cadastro criado');
          return novo;
        }
        const antes = await tx.colaborador.findUniqueOrThrow({ where: { id } });
        const depois = await tx.colaborador.update({ where: { id }, data: dto });
        if (antes.nome !== depois.nome) {
          await registrarCadastro(tx, autorId, { colaboradorId: id }, 'nome', antes.nome, depois.nome, 'Cadastro alterado');
        }
        return depois;
      },
      { isolationLevel: 'Serializable' },
    );
  }
}
