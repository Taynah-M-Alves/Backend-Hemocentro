-- Eventos CADASTRO_ALTERADO apontam para o cadastro pelo id (pedido da Taynah, 28/11/2026).
-- AlterTable
ALTER TABLE "evento_auditoria" ADD COLUMN     "colaborador_id" INTEGER,
ADD COLUMN     "instituicao_id" INTEGER,
ADD COLUMN     "usuario_alterado_id" INTEGER;

-- AddForeignKey
ALTER TABLE "evento_auditoria" ADD CONSTRAINT "evento_auditoria_colaborador_id_fkey" FOREIGN KEY ("colaborador_id") REFERENCES "colaborador"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evento_auditoria" ADD CONSTRAINT "evento_auditoria_instituicao_id_fkey" FOREIGN KEY ("instituicao_id") REFERENCES "instituicao"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evento_auditoria" ADD CONSTRAINT "evento_auditoria_usuario_alterado_id_fkey" FOREIGN KEY ("usuario_alterado_id") REFERENCES "usuario"("id") ON DELETE SET NULL ON UPDATE CASCADE;

