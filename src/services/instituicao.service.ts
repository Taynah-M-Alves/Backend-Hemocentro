import { ConflictException, Injectable } from '@nestjs/common';
import type { InstituicaoDto } from '../dtos/instituicao.dto.js';
import { motivoAtivo, registrarCadastro } from '../utils/auditoria-cadastro.js';
import { PrismaService } from './prisma.service.js';

@Injectable()
export class InstituicaoService {
  constructor(private readonly prisma: PrismaService) {}

  /** ativo undefined = todas; o select das fichas pede só as ativas. */
  listar(ativo?: boolean) {
    return this.prisma.instituicao.findMany({
      where: { ativo },
      select: { id: true, nome: true, ativo: true },
      orderBy: { nome: 'asc' },
    });
  }

  /** Administração: inclui ativos e inativos. */
  listarGerenciamento() {
    return this.prisma.instituicao.findMany({
      select: { id: true, nome: true, ativo: true },
      orderBy: { nome: 'asc' },
    });
  }

  criar(dto: InstituicaoDto, autorId: number | null) {
    return this.salvar(dto, autorId);
  }

  alterar(id: number, dto: InstituicaoDto, autorId: number | null) {
    return this.salvar(dto, autorId, id);
  }

  definirAtivo(id: number, ativo: boolean, autorId: number | null) {
    return this.prisma.$transaction(async (tx) => {
      const antes = await tx.instituicao.findUniqueOrThrow({ where: { id } });
      const depois = await tx.instituicao.update({ where: { id }, data: { ativo } });
      if (antes.ativo !== ativo) {
        await registrarCadastro(tx, autorId, { instituicaoId: id }, 'ativo', String(antes.ativo), String(ativo), motivoAtivo(ativo));
      }
      return depois;
    });
  }

  private salvar(dto: InstituicaoDto, autorId: number | null, id?: number) {
    return this.prisma.$transaction(
      async (tx) => {
        const [existente] = await tx.$queryRaw<{ id: number }[]>`
          SELECT id
          FROM instituicao
          WHERE unaccent(lower(trim(nome))) =
                unaccent(lower(trim(${dto.nome})))
            AND id <> ${id ?? 0}
          LIMIT 1
        `;

        if (existente) {
          throw new ConflictException(
            'Já existe uma instituição com esse nome, ativa ou inativa.',
          );
        }

        if (id !== undefined) {
          const antes = await tx.instituicao.findUniqueOrThrow({ where: { id } });
          const depois = await tx.instituicao.update({
            where: { id },
            data: { nome: dto.nome },
          });
          if (antes.nome !== depois.nome) {
            await registrarCadastro(tx, autorId, { instituicaoId: id }, 'nome', antes.nome, depois.nome, 'Cadastro alterado');
          }
          return depois;
        }

        const nova = await tx.instituicao.create({
          data: { nome: dto.nome },
        });
        await registrarCadastro(tx, autorId, { instituicaoId: nova.id }, null, null, nova.nome, 'Cadastro criado');
        return nova;
      },
      { isolationLevel: 'Serializable' },
    );
  }
}
