import type { CadastrarFuncionarioDto } from '../dtos/cadastro-funcionario.dto.js';
import { PrismaService } from './prisma.service.js';
import type { SenhaService } from './senha.service.js';
import { UsuarioService } from './usuario.service.js';

describe('UsuarioService — cadastro de funcionário', () => {
  const gerarHash = vi.fn().mockResolvedValue('hash-argon2');
  const senhas = { gerarHash } as unknown as SenhaService;

  it('usa o perfil do DTO, fixa estado inicial, guarda só o hash e exige troca no primeiro acesso', async () => {
    const criar = vi.fn().mockResolvedValue({ id: 2, nome: 'Funcionária de teste', email: 'funcionaria@example.invalid', perfil: 'GESTOR' });
    const registrarEvento = vi.fn();

    const prisma = {
      usuario: {
        create: criar,
      },
      eventoAuditoria: { create: registrarEvento },
      $transaction: (fn: (tx: unknown) => unknown) => fn(prisma),
    } as unknown as PrismaService;

    const service = new UsuarioService(prisma, senhas);

    // Simula campos indevidos chegando diretamente ao service.
    const dados = {
      nome: 'Funcionária de teste',
      email: 'funcionaria@example.invalid',
      perfil: 'GESTOR',
      ativo: false,
      senhaHash: 'hash-injetado',
      trocarSenhaNoProximoLogin: false,
      senha: 'Provisoria#123',
    } as unknown as CadastrarFuncionarioDto;

    await service.criar(dados, 1);

    expect(criar).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          nome: 'Funcionária de teste',
          email: 'funcionaria@example.invalid',
          colaboradorId: undefined,
          perfil: 'GESTOR',
          ativo: true,
          senhaHash: 'hash-argon2',
          trocarSenhaNoProximoLogin: true,
        },
      }),
    );

    const consulta = criar.mock.calls[0]![0];

    expect(gerarHash).toHaveBeenCalledWith('Provisoria#123');
    expect(consulta.select).not.toHaveProperty('senhaHash');
    // Auditoria: quem criou e o novo cadastro, nunca a senha
    expect(registrarEvento).toHaveBeenCalledWith({
      data: expect.objectContaining({ tipo: 'CADASTRO_ALTERADO', usuarioId: 1, usuarioAlteradoId: 2, campo: null }),
    });
    expect(JSON.stringify(registrarEvento.mock.calls)).not.toContain('Provisoria');
  });

  it('não cria conta vinculada a colaborador inexistente', async () => {
    const criar = vi.fn();
    const buscarColaborador = vi.fn().mockResolvedValue(null);

    const prisma = {
      usuario: {
        create: criar,
      },
      colaborador: {
        findUnique: buscarColaborador,
      },
    } as unknown as PrismaService;

    const service = new UsuarioService(prisma, senhas);

    await expect(
      service.criar({
        nome: 'Funcionária de teste',
        email: 'funcionaria@example.invalid',
        colaboradorId: 999,
        senha: 'Provisoria#123',
        perfil: 'COLABORADOR',
      }, 1),
    ).rejects.toThrow('Colaborador 999 não está cadastrado.');

    expect(criar).not.toHaveBeenCalled();
  });
});
