import { activeEmbedPlan, removeArrearsEmbedSplit } from '../arrears/arrears';
import { createdAudit, updatedAudit } from '../shared/audit';
import { id } from '../shared/id';
import type { DatabaseShape, Transaction } from '../shared/types';
import { roundMoney } from '../shared/types';
import { chargeMonthOverride, isChargeMonth, isDefaultChargeMonth } from './charge-months';
import {
  isMensalidadeTx,
  isMensalidadeYearGenerated,
  pad2,
  refreshPendingMensalidadeSchedule,
  syncMensalidades,
  todayISO,
} from './mensalidades';

const YEAR_MONTH = /^20\d{2}-(0[1-9]|1[0-2])$/;

export type ChargeMonthInput = { yearMonth: string; enabled: boolean; reason?: string };

const sumAmounts = (txs: Transaction[]) => roundMoney(txs.reduce((sum, tx) => sum + tx.amount, 0));

function mensalidadesOf(db: DatabaseShape, yearMonth: string) {
  return db.transactions.filter((tx) => tx.date.startsWith(yearMonth) && isMensalidadeTx(db, tx));
}

/** Os 12 meses do ano: habilitado ou não, se foge do padrão e quanto já há de mensalidade em cada um. */
export function listChargeMonths(db: DatabaseShape, year: number, today = todayISO()) {
  return {
    year,
    generated: isMensalidadeYearGenerated(db, year),
    months: Array.from({ length: 12 }, (_, index) => {
      const yearMonth = `${year}-${pad2(index + 1)}`;
      const override = chargeMonthOverride(db, yearMonth);
      const txs = mensalidadesOf(db, yearMonth);
      const paid = txs.filter((tx) => tx.paymentStatus === 'paid');
      const open = txs.filter((tx) => tx.paymentStatus !== 'paid');
      const enabled = isChargeMonth(db, yearMonth);
      const byDefault = isDefaultChargeMonth(yearMonth);
      return {
        month: index + 1,
        yearMonth,
        enabled,
        byDefault,
        canChange: enabled || byDefault || yearMonth >= today.slice(0, 7),
        reason: override?.reason ?? '',
        changedAt: override ? (override.updatedAt ?? override.createdAt) : null,
        paidCount: paid.length,
        paidAmount: sumAmounts(paid),
        openCount: open.length,
        openAmount: sumAmounts(open),
      };
    }),
  };
}

/**
 * Habilita ou desabilita a mensalidade de um mês.
 * Habilitar: se o ano já foi gerado, cria as cobranças do mês para os associados ativos.
 * Desabilitar: as cobranças em aberto do mês vão para a lixeira; as pagas ficam. A parcela de acordo embutida
 * não se perde: passa para o próximo mês cobrado, porque o calendário do acordo segue os meses habilitados.
 */
export function setChargeMonth(db: DatabaseShape, input: ChargeMonthInput, userId: string, today = todayISO()) {
  const { yearMonth, enabled } = input;
  if (!YEAR_MONTH.test(yearMonth)) throw new Error('Mês inválido (use AAAA-MM)');
  if (isChargeMonth(db, yearMonth) === enabled) {
    throw new Error(`A mensalidade deste mês já está ${enabled ? 'habilitada' : 'desabilitada'}`);
  }
  // Cobrar um mês extra que já passou criaria uma dívida vencida para todo mundo.
  if (enabled && !isDefaultChargeMonth(yearMonth) && yearMonth < today.slice(0, 7)) {
    throw new Error('Não é possível habilitar um mês extra que já passou');
  }

  const year = Number(yearMonth.slice(0, 4));
  // Antes de mexer: desabilitar o único mês com cobrança não pode "desgerar" o ano.
  const generated = isMensalidadeYearGenerated(db, year);
  const before = mensalidadesOf(db, yearMonth);
  const paid = before.filter((tx) => tx.paymentStatus === 'paid');
  let trashed: Transaction[] = [];
  let movedInstallments = 0;

  if (!enabled) {
    // Separa a parcela do acordo primeiro (ainda com o calendário antigo), para só a mensalidade ir à lixeira.
    for (const tx of before) {
      if (tx.paymentStatus === 'paid' || !tx.memberId) continue;
      const plan = activeEmbedPlan(db, tx.memberId);
      if (!plan || (!tx.splitGroupId && tx.arrearsId !== plan.id)) continue;
      removeArrearsEmbedSplit(db, tx, plan.id, userId, today, { recalculateBase: true });
      movedInstallments += 1;
    }
    trashed = mensalidadesOf(db, yearMonth).filter((tx) => tx.paymentStatus !== 'paid');
    const drop = new Set(trashed.map((tx) => tx.id));
    db.transactions = db.transactions.filter((tx) => !drop.has(tx.id));
    const deletedAt = new Date().toISOString();
    db.trash = [
      ...(db.trash ?? []),
      ...trashed.map((tx) => ({ id: id(), transaction: tx, deletedAt, deletedBy: userId })),
    ];
  }

  const reason = (input.reason ?? '').trim();
  const override = chargeMonthOverride(db, yearMonth);
  if (override) Object.assign(override, { enabled, reason, ...updatedAudit(userId) });
  else {
    const { createdAt, createdBy } = createdAudit(userId);
    db.chargeMonths = [...(db.chargeMonths ?? []), { yearMonth, enabled, reason, createdAt, createdBy }];
  }

  if (enabled && generated) syncMensalidades(db, year, userId, today);
  // O calendário dos acordos mudou: refaz a parcela embutida nas cobranças em aberto (de qualquer ano).
  else refreshPendingMensalidadeSchedule(db, today, userId);

  const known = new Set(before.map((tx) => tx.id));
  const created = enabled ? mensalidadesOf(db, yearMonth).filter((tx) => !known.has(tx.id)) : [];
  return {
    yearMonth,
    enabled,
    generated,
    createdCount: created.length,
    createdAmount: sumAmounts(created),
    /** O vencimento do mês já passou: as cobranças novas nascem vencidas, com o valor de atraso. */
    createdOverdue: created.some((tx) => tx.date.slice(0, 10) < today),
    trashedCount: trashed.length,
    trashedAmount: sumAmounts(trashed),
    movedInstallments,
    paidCount: paid.length,
    paidAmount: sumAmounts(paid),
  };
}

/** O que aconteceria ao mudar o mês, sem gravar nada. */
export function previewChargeMonth(db: DatabaseShape, input: ChargeMonthInput, today = todayISO()) {
  return setChargeMonth(structuredClone(db), input, 'system', today);
}
