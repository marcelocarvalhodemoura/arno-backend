-- Calendário de cobrança: meses em que a tesouraria ligou ou desligou a mensalidade.
-- Mês sem linha segue o padrão do código (março a novembro).
CREATE TABLE "mensalidade_months" (
    "year_month" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "reason" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" UUID,
    "updated_at" TIMESTAMPTZ(6),
    "updated_by" UUID,
    CONSTRAINT "mensalidade_months_pkey" PRIMARY KEY ("year_month")
);
