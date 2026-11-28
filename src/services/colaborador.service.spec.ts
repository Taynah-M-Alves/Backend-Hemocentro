import { PrismaService } from './prisma.service.js';
import { ColaboradorService } from './colaborador.service.js';

describe('ColaboradorService — auditoria dos cadastros', () => {
  function montar(antes: { id: number; nome: string; ativo: boolean }) {
    const registrar = vi.fn();
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      colaborador: {
        findUniqueOrThrow: vi.fn().mockResolvedValue(antes),
        update: vi.fn(({ data }) => Promise.resolve({ ...antes, ...data })),
        create: vi.fn(({ data }) => Promise.resolve({ id: 9, ativo: true, ...data })),
      },
      eventoAuditoria: { create: registrar },
    };
    const prisma = { $transaction: (fn: (t: typeof tx) => unknown) => fn(tx) } as unknown as PrismaService;
    return { servico: new ColaboradorService(prisma), registrar };
  }
  const evento = (registrar: ReturnType<typeof vi.fn>) => registrar.mock.calls.map(([a]) => a.data);

  it('registra criação, troca de nome e inativação com o autor', async () => {
    const { servico, registrar } = montar({ id: 5, nome: 'Ana', ativo: true });
    await servico.criar({ nome: 'Bia' }, 1);
    await servico.alterar(5, { nome: 'Ana Maria' }, 1);
    await servico.definirAtivo(5, false, 1);
    expect(evento(registrar)).toEqual([
      expect.objectContaining({ tipo: 'CADASTRO_ALTERADO', usuarioId: 1, colaboradorId: 9, campo: null, valorAnterior: null, valorPosterior: 'Bia' }),
      expect.objectContaining({ colaboradorId: 5, campo: 'nome', valorAnterior: 'Ana', valorPosterior: 'Ana Maria' }),
      expect.objectContaining({ colaboradorId: 5, campo: 'ativo', valorAnterior: 'true', valorPosterior: 'false', justificativa: 'Cadastro inativado' }),
    ]);
  });

  it('não registra nada quando o valor não muda', async () => {
    const { servico, registrar } = montar({ id: 5, nome: 'Ana', ativo: true });
    await servico.alterar(5, { nome: 'Ana' }, 1);
    await servico.definirAtivo(5, true, 1);
    expect(registrar).not.toHaveBeenCalled();
  });
});
