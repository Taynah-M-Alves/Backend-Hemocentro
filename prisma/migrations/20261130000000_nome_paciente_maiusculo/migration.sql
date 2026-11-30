-- Nome do paciente sempre em maiúsculas (o sanitize já grava assim)
UPDATE "paciente" SET "nome" = upper("nome") WHERE "nome" <> upper("nome");
