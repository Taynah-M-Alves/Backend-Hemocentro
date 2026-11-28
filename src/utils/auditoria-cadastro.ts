import type { Prisma } from '../generated/prisma/client.js';

/** Qual cadastro mudou: vai na coluna do id correspondente do evento. */
export type AlvoCadastro =
  | { colaboradorId: number }
  | { instituicaoId: number }
  | { usuarioAlteradoId: number };

/**
 * Uma linha CADASTRO_ALTERADO na auditoria. campo é o campo alterado ("nome", "ativo"...),
 * null quando o cadastro foi criado. autorId é quem fez a alteração.
 */
export function registrarCadastro(
  tx: Pick<Prisma.TransactionClient, 'eventoAuditoria'>,
  autorId: number | null,
  alvo: AlvoCadastro,
  campo: string | null,
  valorAnterior: string | null,
  valorPosterior: string | null,
  justificativa: string,
) {
  return tx.eventoAuditoria.create({
    data: { tipo: 'CADASTRO_ALTERADO', usuarioId: autorId, ...alvo, campo, valorAnterior, valorPosterior, justificativa },
  });
}

/** Texto do evento de ativar/inativar. */
export const motivoAtivo = (ativo: boolean) => (ativo ? 'Cadastro reativado' : 'Cadastro inativado');
