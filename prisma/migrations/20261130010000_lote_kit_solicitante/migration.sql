-- Campos da revisão que não tinham coluna: "Lote do kit" (Bio-Rad) e "Solicitante" (pesquisa imuno-hematológica)
ALTER TABLE "kit_id" ADD COLUMN "lote" VARCHAR(50);
ALTER TABLE "pesquisa_anticorpos" ADD COLUMN "solicitante" VARCHAR(255);
