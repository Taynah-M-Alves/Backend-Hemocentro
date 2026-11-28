import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { AlterarUsuarioDto } from '../dtos/usuario.dto.js';
import type { CadastrarFuncionarioDto } from '../dtos/cadastro-funcionario.dto.js';
import { PerfilUsuario } from '../generated/prisma/enums.js';
import { motivoAtivo, registrarCadastro } from '../utils/auditoria-cadastro.js';
import { PrismaService } from './prisma.service.js';
import { SenhaService } from './senha.service.js';

const USUARIO_PUBLICO = {
  select: {
    id: true,
    nome: true,
    email: true,
    ativo: true,
    perfil: true,
    trocarSenhaNoProximoLogin: true,
    colaboradorId: true,
    colaborador: {
      select: {
        id: true,
        nome: true,
      },
    },
  },
} as const;

@Injectable()
export class UsuarioService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly senhas: SenhaService,
  ) {}

  listar(ativo: boolean) {
    return this.prisma.usuario.findMany({
      where: { ativo },
      orderBy: { nome: 'asc' },
      ...USUARIO_PUBLICO,
    });
  }

  /** E-mail ou vínculo repetido são tratados como 409 pelo filtro do Prisma.
   *  A senha é provisória: o funcionário precisa trocá-la no primeiro acesso. */
  async criar(dto: CadastrarFuncionarioDto, autorId: number | null) {
    await this.exigirColaborador(dto.colaboradorId);
    const senhaHash = await this.senhas.gerarHash(dto.senha);

    return this.prisma.$transaction(async (tx) => {
      const usuario = await tx.usuario.create({
        data: {
          nome: dto.nome,
          email: dto.email,
          colaboradorId: dto.colaboradorId,
          perfil: dto.perfil,
          ativo: true,
          senhaHash,
          trocarSenhaNoProximoLogin: true,
        },
        ...USUARIO_PUBLICO,
      });
      await registrarCadastro(tx, autorId, { usuarioAlteradoId: usuario.id }, null, null,
        `${usuario.nome} <${usuario.email}> (${usuario.perfil})`, 'Cadastro criado');
      return usuario;
    });
  }

  /** Um evento na auditoria para cada campo que mudou. */
  async alterar(id: number, dto: AlterarUsuarioDto, autorId: number | null) {
    await this.exigirColaborador(dto.colaboradorId);
    return this.prisma.$transaction(async (tx) => {
      const antes = await tx.usuario.findUniqueOrThrow({ where: { id }, ...USUARIO_PUBLICO });
      const depois = await tx.usuario.update({
        where: { id },
        data: dto,
        ...USUARIO_PUBLICO,
      });
      for (const campo of Object.keys(dto) as (keyof AlterarUsuarioDto)[]) {
        const [anterior, posterior] = [antes[campo], depois[campo]].map((v) => (v === null ? null : String(v)));
        if (dto[campo] !== undefined && anterior !== posterior) {
          await registrarCadastro(tx, autorId, { usuarioAlteradoId: id }, campo, anterior, posterior, 'Cadastro alterado');
        }
      }
      return depois;
    });
  }

  /** Inativar encerra as sessões abertas e invalida os links de senha pendentes.
   *  Serializable: dois gestores se desativando ao mesmo tempo não zeram os gestores. */
  async definirAtivo(id: number, ativo: boolean, gestorId: number) {
    if (!ativo && id === gestorId) {
      throw new BadRequestException('Você não pode desativar o seu próprio usuário.');
    }
    const agora = new Date();
    return this.prisma.$transaction(async (tx) => {
      const antes = await tx.usuario.findUniqueOrThrow({ where: { id }, select: { ativo: true } });
      const usuario = await tx.usuario.update({
        where: { id },
        data: { ativo },
        ...USUARIO_PUBLICO,
      });
      if (!ativo) {
        if (!(await tx.usuario.count({ where: { perfil: PerfilUsuario.GESTOR, ativo: true } }))) {
          throw new ConflictException('O sistema precisa de pelo menos um gestor ativo.');
        }
        await tx.sessaoUsuario.updateMany({
          where: { usuarioId: id, revogadaEm: null },
          data: { revogadaEm: agora },
        });
        await tx.tokenSenha.updateMany({
          where: { usuarioId: id, usadoEm: null },
          data: { usadoEm: agora },
        });
      }
      if (antes.ativo !== ativo) {
        await registrarCadastro(tx, gestorId, { usuarioAlteradoId: id }, 'ativo', String(antes.ativo), String(ativo), motivoAtivo(ativo));
      }
      return usuario;
    }, { isolationLevel: 'Serializable' });
  }

  /** Quem está no header X-Usuario-Id precisa existir e estar ativo para alterar dados. */
  async exigirAtivo(id: number): Promise<{ id: number; nome: string }> {
    const usuario = await this.prisma.usuario.findUnique({
      where: { id },
      select: { id: true, nome: true, ativo: true },
    });
    if (!usuario?.ativo) {
      throw new ForbiddenException(
        `O usuário ${id} (header X-Usuario-Id) não existe ou está inativo.`,
      );
    }
    return { id: usuario.id, nome: usuario.nome };
  }

  /** colaboradorId null ou ausente passa (desliga ou não mexe). */
  private async exigirColaborador(id: number | null | undefined) {
    if (!id) return;
    const existe = await this.prisma.colaborador.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existe) {
      throw new BadRequestException(`Colaborador ${id} não está cadastrado.`);
    }
  }
}
