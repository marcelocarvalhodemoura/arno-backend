import { embedMetaForCell } from '../arrears/arrears';
import type { DatabaseShape } from '../shared/types';
import { roundMoney } from '../shared/types';
import { chargeMonthsOf, isChargeMonth } from './charge-months';
import { defaultClubFeeIncluded, paysMensalidade, scheduleOf } from './fee-table';
import {
  absentMonthsIndex,
  createPendingMensalidade,
  dueDateForMonth,
  dueDayOf,
  firstOwedMonth,
  isMensalidadeTx,
  listOpenMensalidades,
  mensalidadeAmountForTiming,
  mensalidadeForMonth,
  todayISO,
} from './mensalidades';

/**
 * Pagamento de mensalidade num mês sem cobrança (padrão: dezembro, janeiro e fevereiro).
 * Regra da tesouraria de 16/12/2026:
 * 1. Quita primeiro o mês atrasado mais antigo que tenha exatamente o valor pago.
 * 2. Sem atrasados, quita o próximo mês cobrado (padrão: março), se o valor for igual.
 * 3. Qualquer diferença fica para conferência.
 */
export type OffSeasonPlan =
  | { kind: 'settle'; pendingId: string; year: number; month: number; yearMonth: string; timing: 'on_time' | 'late' }
  | { kind: 'review'; reason: string };

const ymLabel = (yearMonth: string) => yearMonth.split('-').reverse().join('/');

/** Próximo mês cobrado depois do mês informado (AAAA-MM), seguindo a tela Meses de cobrança. */
export function nextChargeMonth(db: DatabaseShape, yearMonth: string) {
  const year = Number(yearMonth.slice(0, 4));
  const month = Number(yearMonth.slice(5, 7));
  const sameYear = chargeMonthsOf(db, year).find((item) => item > month);
  if (sameYear) return { year, month: sameYear };
  const next = chargeMonthsOf(db, year + 1)[0];
  return next ? { year: year + 1, month: next } : null;
}

/**
 * Decide o que o pagamento quita, sem gravar nada. `null` = o mês tem cobrança, vale a regra normal.
 * A cobrança do próximo mês pode ainda não existir: o id vem como "adiantamento:..." e
 * `materializeOffSeasonCharge` a cria na hora da baixa.
 */
export function planOffSeasonPayment(
  db: DatabaseShape,
  input: { memberId: string; paidDate: string; amount: number },
  options: { allowEmbed?: boolean; today?: string } = {},
): OffSeasonPlan | null {
  const paidMonth = input.paidDate.slice(0, 7);
  if (isChargeMonth(db, paidMonth)) return null;
  // Cobrança avulsa lançada à mão neste mês: é ela que o pagamento quita, pela regra normal.
  const ownCharge = db.transactions.some(
    (tx) =>
      tx.memberId === input.memberId &&
      tx.paymentStatus === 'pending' &&
      tx.date.startsWith(paidMonth) &&
      isMensalidadeTx(db, tx),
  );
  if (ownCharge) return null;
  const review = (reason: string): OffSeasonPlan => ({ kind: 'review', reason });
  const member = db.members.find((item) => item.id === input.memberId);
  if (!member) return review('Associado não encontrado');
  const target = nextChargeMonth(db, paidMonth);
  if (!target) return review('Não há próximo mês de cobrança habilitado');

  const amount = roundMoney(input.amount);
  const { year, month } = target;
  const dueDate = dueDateForMonth(year, month, dueDayOf(db));
  const targetMonth = dueDate.slice(0, 7);
  const paidMonths = new Set(
    db.transactions
      .filter((tx) => tx.memberId === member.id && tx.paymentStatus === 'paid' && isMensalidadeTx(db, tx))
      .map((tx) => tx.date.slice(0, 7)),
  );
  // Pendente esquecida num mês já pago não é dívida.
  const open = listOpenMensalidades(db, member.id, options.today ?? todayISO()).filter(
    (item) => !paidMonths.has(item.yearMonth),
  );
  const hasEmbed = (item: (typeof open)[number]) =>
    Boolean(db.transactions.find((tx) => tx.id === item.transactionId)?.splitGroupId) ||
    embedMetaForCell(db, member.id, item.year, item.month, 'pending').extra > 0;
  const settle = (item: (typeof open)[number], timing: 'on_time' | 'late'): OffSeasonPlan =>
    hasEmbed(item) && !options.allowEmbed
      ? review(`A mensalidade de ${ymLabel(item.yearMonth)} tem parcela de acordo embutida`)
      : {
          kind: 'settle',
          pendingId: item.transactionId,
          year: item.year,
          month: item.month,
          yearMonth: item.yearMonth,
          timing,
        };

  const older = open.filter((item) => item.yearMonth < targetMonth);
  if (older.length) {
    const match = older.find((item) => item.onTimeAmount === amount || item.lateAmount === amount);
    if (!match) return review('Há mensalidade anterior em aberto, e nenhuma tem este valor');
    return settle(match, match.onTimeAmount === amount ? 'on_time' : 'late');
  }

  if (paidMonths.has(targetMonth)) return review(`A mensalidade de ${ymLabel(targetMonth)} já está paga`);
  const different = () => review(`Valor diferente da mensalidade de ${ymLabel(targetMonth)}`);
  const current = open.find((item) => item.yearMonth === targetMonth);
  if (current) return current.onTimeAmount === amount ? settle(current, 'on_time') : different();

  const first = firstOwedMonth(year, member.joinedAt, chargeMonthsOf(db, year));
  if (
    member.status !== 'active' ||
    !paysMensalidade(member) ||
    !first ||
    month < first ||
    absentMonthsIndex(db)(member.id, targetMonth)
  ) {
    return review(`Associado sem mensalidade em ${ymLabel(targetMonth)}`);
  }
  if (embedMetaForCell(db, member.id, year, month, 'pending').extra > 0) {
    return review(`A mensalidade de ${ymLabel(targetMonth)} tem parcela de acordo embutida; gere o ano antes`);
  }
  const expected = roundMoney(
    mensalidadeAmountForTiming(member, dueDate, defaultClubFeeIncluded(member), 'on_time', scheduleOf(db)),
  );
  if (!(expected > 0) || expected !== amount) return different();
  return {
    kind: 'settle',
    pendingId: `adiantamento:${member.id}:${targetMonth}`,
    year,
    month,
    yearMonth: targetMonth,
    timing: 'on_time',
  };
}

/** Devolve o id da cobrança a quitar, criando a do próximo mês cobrado se ela ainda não existe. */
export function materializeOffSeasonCharge(
  db: DatabaseShape,
  memberId: string,
  plan: Extract<OffSeasonPlan, { kind: 'settle' }>,
  userId: string,
): string {
  if (!plan.pendingId.startsWith('adiantamento:')) return plan.pendingId;
  const existing = mensalidadeForMonth(db, memberId, plan.year, plan.month);
  if (existing) return existing.id;
  const member = db.members.find((item) => item.id === memberId);
  if (!member) throw new Error('Associado não encontrado');
  return createPendingMensalidade(db, member, plan.year, plan.month, userId).id;
}
