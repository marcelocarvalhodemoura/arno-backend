import { createdAudit, updatedAudit } from '../shared/audit';
import { chargeMonthOverride, chargeMonthsOf, DEFAULT_CHARGE_MONTHS, isChargeMonth } from './charge-months';
import {
  applyOfficialFee,
  defaultClubFeeIncluded,
  effectiveClubFeeIncluded,
  ensureOfficialMensalidadeFees,
  expectedMensalidadeAmount,
  type FeeSchedule,
  lateMonthlyFee,
  mensalidadeFormula,
  onTimeMonthlyFee,
  paysMensalidade,
  resolveFeeOverride,
  scheduleOf,
} from './fee-table';
import { id } from '../shared/id';
import { siblingIdsOf } from '../members/members';
import { isMensalidadeName, isUnidentifiedName } from '../statement/statement';
import type {
  DatabaseShape,
  MemberStatusHistory,
  MensalidadeCell,
  MensalidadeCellStatus,
  MensalidadeReport,
  MensalidadeRow,
  Member,
  PaymentMethod,
  Transaction,
} from '../shared/types';
import { resolveMensalidadeDueDay, roundMoney } from '../shared/types';
import {
  embedMetaForCell,
  registerArrearsInstallmentPaid,
  stampMensalidadeEmbedLink,
  syncMensalidadeArrearsEmbed,
  yearMonthKey,
} from '../arrears/arrears';
import { stampPaidAt } from '../ledger/transactions';
import { splitTransaction, type SplitPart } from '../ledger/split';

export type MensalidadeSettleTiming = 'on_time' | 'late';

/** Dia seguinte (ISO YYYY-MM-DD) para forçar cálculo do valor com atraso. */
export function dayAfterISO(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return next.toISOString().slice(0, 10);
}

export function mensalidadeAmountForTiming(
  profile: Parameters<typeof expectedMensalidadeAmount>[0],
  dueDate: string,
  clubFeeIncluded: boolean,
  timing: MensalidadeSettleTiming,
  schedule?: FeeSchedule,
): number {
  const today = timing === 'on_time' ? dueDate : dayAfterISO(dueDate);
  return roundMoney(expectedMensalidadeAmount(profile, dueDate, today, clubFeeIncluded, schedule));
}

const MONTH_NAMES = [
  '',
  'janeiro',
  'fevereiro',
  'março',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
];

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function todayISO(now = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

export function dueDayOf(db: Pick<DatabaseShape, 'settings'>): number {
  return resolveMensalidadeDueDay(db.settings.mensalidadeDueDay);
}

export function lastDayOfMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

export function dueDateForMonth(year: number, month: number, dueDay?: number): string {
  const day = Math.min(resolveMensalidadeDueDay(dueDay), lastDayOfMonth(year, month));
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

export function nextMonthStart(today: string): string {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  if (month === 12) return `${year + 1}-01-01`;
  return `${year}-${pad2(month + 1)}-01`;
}

/** Data em que a mudança de situação vale: a efetiva informada ou, em registros antigos, o dia do registro. */
export function statusEffectiveDate(entry: Pick<MemberStatusHistory, 'at' | 'effectiveDate'>): string {
  return entry.effectiveDate ?? todayISO(new Date(entry.at));
}

/**
 * Meses em que o associado esteve fora do grupo do primeiro ao último dia, a partir do histórico de
 * situação (data efetiva de cada saída/retorno). Esses meses não são cobrados nem recriados ao regenerar o
 * ano: quem sai e volta não paga o intervalo. O mês da saída e o mês do retorno continuam devidos (mesmo corte
 * de cancelSubsequentMensalidades). Devolve `isAbsent(memberId, 'YYYY-MM')`.
 */
export function absentMonthsIndex(db: Pick<DatabaseShape, 'memberStatusHistory'>) {
  const gaps = new Map<string, Array<{ from: string; to: string | null }>>();
  const entries = [...(db.memberStatusHistory ?? [])]
    .map((entry) => ({ entry, date: statusEffectiveDate(entry) }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.entry.at.localeCompare(b.entry.at));
  const openSince = new Map<string, string>();
  for (const { entry, date } of entries) {
    const ym = date.slice(0, 7);
    if (entry.toStatus === 'inactive') {
      if (!openSince.has(entry.memberId)) openSince.set(entry.memberId, ym);
      continue;
    }
    const since = openSince.get(entry.memberId);
    if (since === undefined) continue;
    openSince.delete(entry.memberId);
    const list = gaps.get(entry.memberId) ?? [];
    list.push({ from: since, to: ym });
    gaps.set(entry.memberId, list);
  }
  for (const [memberId, since] of openSince) {
    const list = gaps.get(memberId) ?? [];
    list.push({ from: since, to: null });
    gaps.set(memberId, list);
  }
  return (memberId: string, ym: string): boolean =>
    (gaps.get(memberId) ?? []).some((gap) => gap.from < ym && (gap.to === null || ym < gap.to));
}

/**
 * Alinha as cobranças do associado ao histórico de situação: mensalidades pendentes em meses em que ele estava
 * fora vão para a lixeira (rastreável); pagas nunca são tocadas. Pendentes com acordo de atraso embutido ficam,
 * porque a parcela do acordo está no mesmo lançamento. Devolve os ids removidos.
 */
export function trashMensalidadesInAbsence(db: DatabaseShape, memberId: string, userId: string, now = new Date()) {
  const isAbsent = absentMonthsIndex(db);
  const drop = new Set<string>();
  for (const tx of db.transactions) {
    if (tx.memberId !== memberId || tx.paymentStatus === 'paid' || tx.arrearsId) continue;
    if (!isMensalidadeTx(db, tx) || !isAbsent(memberId, tx.date.slice(0, 7))) continue;
    drop.add(tx.id);
    if (tx.splitGroupId) {
      for (const peer of db.transactions) {
        if (peer.splitGroupId === tx.splitGroupId && peer.paymentStatus !== 'paid') drop.add(peer.id);
      }
    }
  }
  if (!drop.size) return [];
  const removed = db.transactions.filter((tx) => drop.has(tx.id));
  db.transactions = db.transactions.filter((tx) => !drop.has(tx.id));
  db.trash = [
    ...(db.trash ?? []),
    ...removed.map((tx) => ({ id: id(), transaction: tx, deletedAt: now.toISOString(), deletedBy: userId })),
  ];
  return removed.map((tx) => tx.id);
}

/** Mensalidades pagas em meses em que o associado estava fora — não mexemos, a tesouraria decide. */
export function paidMensalidadesInAbsence(db: DatabaseShape, memberId: string) {
  const isAbsent = absentMonthsIndex(db);
  return db.transactions
    .filter(
      (tx) =>
        tx.memberId === memberId &&
        tx.paymentStatus === 'paid' &&
        isMensalidadeTx(db, tx) &&
        isAbsent(memberId, tx.date.slice(0, 7)),
    )
    .map((tx) => ({ id: tx.id, date: tx.date, amount: tx.amount, paidAt: tx.paidAt ?? null }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** Primeiro mês devido no ano, entre os meses cobrados (padrão: março a novembro). */
export function firstOwedMonth(year: number, joinedAt: string, months = DEFAULT_CHARGE_MONTHS): number | null {
  const joinYear = Number(joinedAt.slice(0, 4));
  const joinMonth = Number(joinedAt.slice(5, 7));
  if (!months.length || !joinYear || !joinMonth || joinYear > year) return null;
  if (joinYear < year) return months[0];
  if (joinMonth > 12) return null;
  return Math.max(months[0], joinMonth);
}

export function cellStatus(
  paymentStatus: string | undefined,
  dueDate: string,
  today: string,
): Exclude<MensalidadeCellStatus, 'none'> {
  if (paymentStatus === 'paid') return 'paid';
  return dueDate < today ? 'overdue' : 'pending';
}

function yearMonth(year: number, month: number) {
  return `${year}-${pad2(month)}`;
}

export function isMensalidadeTx(db: DatabaseShape, tx: Transaction) {
  if (tx.type !== 'income') return false;
  const movement = db.movementTypes.find((item) => item.id === tx.movementTypeId);
  return Boolean(movement && isMensalidadeName(movement.name));
}

function syncPendingMensalidadeEmbedLink(
  db: DatabaseShape,
  tx: Transaction,
  _member: Member,
  _dueDate: string,
  userId = 'system',
  today = todayISO(),
) {
  syncMensalidadeArrearsEmbed(db, tx.id, userId, today, { recalculateBase: true });
}

export function mensalidadeForMonth(
  db: DatabaseShape,
  memberId: string,
  year: number,
  month: number,
): Transaction | undefined {
  const prefix = yearMonth(year, month);
  const matches = db.transactions.filter(
    (tx) => tx.memberId === memberId && tx.date.startsWith(prefix) && isMensalidadeTx(db, tx),
  );
  return matches.find((tx) => tx.paymentStatus === 'paid') ?? matches[0];
}

/**
 * Mensalidade paga num mês que ainda tem cobrança pendente do mesmo associado: a pendente vai para a lixeira.
 * Sem isso a pendente fica escondida na grade (o pago tem prioridade) e o próximo Pix importado pode quitá-la.
 * Pendentes com acordo embutido ficam, porque a parcela do acordo não está no lançamento pago.
 */
export function trashPendingOfPaidMonth(db: DatabaseShape, paid: Transaction, userId: string, now = new Date()) {
  if (paid.paymentStatus !== 'paid' || !paid.memberId || !isMensalidadeTx(db, paid)) return [];
  const month = paid.date.slice(0, 7);
  const pending = db.transactions.filter(
    (tx) =>
      tx.id !== paid.id &&
      tx.paymentStatus === 'pending' &&
      tx.memberId === paid.memberId &&
      tx.date.startsWith(month) &&
      !tx.arrearsId &&
      !tx.splitGroupId &&
      isMensalidadeTx(db, tx),
  );
  if (!pending.length) return [];
  const drop = new Set(pending.map((tx) => tx.id));
  db.transactions = db.transactions.filter((tx) => !drop.has(tx.id));
  db.trash = [
    ...(db.trash ?? []),
    ...pending.map((tx) => ({ id: id(), transaction: tx, deletedAt: now.toISOString(), deletedBy: userId })),
  ];
  return pending.map((tx) => tx.id);
}

export function cancelSubsequentMensalidades(db: DatabaseShape, memberId: string, today = todayISO()): number {
  const cutoff = nextMonthStart(today);
  const drop = new Set<string>();
  for (const tx of db.transactions) {
    if (tx.memberId !== memberId) continue;
    if (tx.paymentStatus === 'paid') continue;
    if (!isMensalidadeTx(db, tx)) continue;
    if (tx.date < cutoff) continue;
    drop.add(tx.id);
    if (tx.splitGroupId) {
      for (const peer of db.transactions) {
        if (peer.splitGroupId === tx.splitGroupId) drop.add(peer.id);
      }
    }
  }
  const before = db.transactions.length;
  db.transactions = db.transactions.filter((tx) => !drop.has(tx.id));
  return before - db.transactions.length;
}

export function cancelUnpaidMensalidades(db: DatabaseShape, memberId: string): number {
  const drop = new Set<string>();
  for (const tx of db.transactions) {
    if (tx.memberId !== memberId) continue;
    if (tx.paymentStatus === 'paid') continue;
    if (!isMensalidadeTx(db, tx)) continue;
    drop.add(tx.id);
    if (tx.splitGroupId) {
      for (const peer of db.transactions) {
        if (peer.splitGroupId === tx.splitGroupId) drop.add(peer.id);
      }
    }
  }
  const before = db.transactions.length;
  db.transactions = db.transactions.filter((tx) => !drop.has(tx.id));
  return before - db.transactions.length;
}

export function ensureMensalidadeType(db: DatabaseShape, userId: string) {
  const existing = db.movementTypes.find((item) => item.active && isMensalidadeName(item.name));
  if (existing) return existing;
  const created = {
    id: id(),
    name: 'Mensalidade',
    direction: 'income' as const,
    description: 'Mensalidade do associado no ano escoteiro',
    pixKey: '',
    branch: 'grupo' as const,
    active: true,
    ...createdAudit(userId),
  };
  db.movementTypes.push(created);
  return created;
}

export function refreshPendingMensalidadeSchedule(db: DatabaseShape, today = todayISO(), userId?: string) {
  for (const member of db.members) {
    if (!paysMensalidade(member)) cancelUnpaidMensalidades(db, member.id);
  }
  const dueDay = dueDayOf(db);
  let updated = 0;
  const actor = userId ?? 'system';
  for (const tx of [...db.transactions]) {
    if (tx.paymentStatus === 'paid') continue;
    if (!isMensalidadeTx(db, tx)) continue;
    const year = Number(tx.date.slice(0, 4));
    const month = Number(tx.date.slice(5, 7));
    if (!year || !month) continue;
    const nextDate = dueDateForMonth(year, month, dueDay);
    const member = tx.memberId ? db.members.find((item) => item.id === tx.memberId) : undefined;
    const included = member ? effectiveClubFeeIncluded(member, tx.clubFeeIncluded) : true;
    if (member && tx.clubFeeIncluded === undefined) tx.clubFeeIncluded = included;
    if (tx.date !== nextDate) {
      tx.date = nextDate;
      if (tx.splitGroupId) {
        for (const peer of db.transactions) {
          if (peer.splitGroupId === tx.splitGroupId) peer.date = nextDate;
        }
      }
      updated += 1;
    }
    if (member) {
      syncPendingMensalidadeEmbedLink(db, tx, member, nextDate, actor, today);
      updated += 1;
    }
  }
  return updated;
}

export function refreshPendingMensalidadeAmounts(db: DatabaseShape, today = todayISO(), userId?: string) {
  return refreshPendingMensalidadeSchedule(db, today, userId);
}

/** Remove mensalidades pendentes em meses não cobrados (ex.: dezembro legado). */
export function cancelOutOfSeasonMensalidades(db: DatabaseShape): number {
  const before = db.transactions.length;
  db.transactions = db.transactions.filter((tx) => {
    if (tx.paymentStatus === 'paid') return true;
    if (!isMensalidadeTx(db, tx)) return true;
    return isChargeMonth(db, tx.date.slice(0, 7));
  });
  return before - db.transactions.length;
}

/** O ano já tem cobranças de mensalidade (qualquer situação)? */
export function isMensalidadeYearGenerated(db: DatabaseShape, year: number): boolean {
  const prefix = `${year}-`;
  return db.transactions.some((tx) => tx.date.startsWith(prefix) && isMensalidadeTx(db, tx) && !isAdvance(db, tx));
}

/** Paga adiantada, num mês sem cobrança (ex.: março quitado em dezembro): não quer dizer que o ano foi gerado. */
function isAdvance(db: DatabaseShape, tx: Transaction): boolean {
  if (tx.paymentStatus !== 'paid' || !tx.paidAt) return false;
  const paidMonth = tx.paidAt.slice(0, 7);
  return paidMonth < tx.date.slice(0, 7) && !isChargeMonth(db, paidMonth);
}

/** Quantas cobranças seriam criadas ao gerar o ano, sem gravar nada. */
export function previewGenerateMensalidades(db: DatabaseShape, year: number, today = todayISO()): number {
  return syncMensalidades(structuredClone(db), year, 'system', today);
}

/** Cria a cobrança em aberto de um associado num mês, com a parcela de acordo embutida, se houver. */
export function createPendingMensalidade(
  db: DatabaseShape,
  member: Member,
  year: number,
  month: number,
  userId: string,
  today = todayISO(),
): Transaction {
  const movement = ensureMensalidadeType(db, userId);
  const dueDate = dueDateForMonth(year, month, dueDayOf(db));
  const clubFeeIncluded = defaultClubFeeIncluded(member);
  const createdTx: Transaction = {
    id: id(),
    date: dueDate,
    type: 'income',
    nature: 'fixed',
    movementTypeId: movement.id,
    description: `Mensalidade ${MONTH_NAMES[month]} ${year} — ${member.name}`,
    amount: roundMoney(expectedMensalidadeAmount(member, dueDate, today, clubFeeIncluded, scheduleOf(db))),
    branch: member.branch,
    method: 'pix',
    paymentStatus: 'pending',
    memberId: member.id,
    clubFeeIncluded,
    ...createdAudit(userId),
  };
  db.transactions.push(createdTx);
  syncPendingMensalidadeEmbedLink(db, createdTx, member, dueDate, userId, today);
  return createdTx;
}

export function syncMensalidades(db: DatabaseShape, year: number, userId: string, today = todayISO()): number {
  ensureOfficialMensalidadeFees(db, userId);
  ensureMensalidadeType(db, userId);
  cancelOutOfSeasonMensalidades(db);
  // Meses que já têm mensalidade (qualquer situação), por associado: evita varrer o caixa a cada célula.
  const prefix = `${year}-`;
  const existing = new Set(
    db.transactions
      .filter((tx) => tx.memberId && tx.date.startsWith(prefix) && isMensalidadeTx(db, tx))
      .map((tx) => `${tx.memberId}|${tx.date.slice(0, 7)}`),
  );
  const isAbsent = absentMonthsIndex(db);
  const months = chargeMonthsOf(db, year);
  let created = 0;
  for (const member of db.members) {
    applyOfficialFee(member, scheduleOf(db));
    if (!paysMensalidade(member)) {
      cancelUnpaidMensalidades(db, member.id);
      continue;
    }
    if (member.status !== 'active') {
      cancelSubsequentMensalidades(db, member.id, today);
      continue;
    }
    if (!(member.monthlyFee > 0)) continue;
    const first = firstOwedMonth(year, member.joinedAt, months);
    if (!first) continue;
    for (const month of months) {
      if (month < first) continue;
      if (existing.has(`${member.id}|${yearMonth(year, month)}`)) continue;
      if (isAbsent(member.id, yearMonth(year, month))) continue;
      createPendingMensalidade(db, member, year, month, userId, today);
      existing.add(`${member.id}|${yearMonth(year, month)}`);
      created += 1;
    }
  }
  refreshPendingMensalidadeSchedule(db, today, userId);
  return created;
}

export function applyMensalidadeFee(
  db: DatabaseShape,
  _previousAmount: number,
  _nextAmount: number,
  userId: string,
  today = todayISO(),
) {
  let updated = 0;
  for (const member of db.members) {
    const next = onTimeMonthlyFee(member, undefined, scheduleOf(db));
    if (roundMoney(member.monthlyFee) === next) continue;
    member.monthlyFee = next;
    Object.assign(member, updatedAudit(userId));
    updated += 1;
  }
  refreshPendingMensalidadeSchedule(db, today, userId);
  return updated;
}

export function assignOfficialFee(member: Member, userId?: string, schedule?: FeeSchedule) {
  applyOfficialFee(member, schedule);
  if (userId) Object.assign(member, updatedAudit(userId));
  return member.monthlyFee;
}

/** Altera a parcela do clube em uma mensalidade pendente e recalcula o valor. */
export function setMensalidadeClubFee(
  db: DatabaseShape,
  transactionId: string,
  clubFeeIncluded: boolean,
  userId: string,
  today = todayISO(),
): Transaction | null {
  const tx = db.transactions.find((item) => item.id === transactionId);
  if (!tx || !isMensalidadeTx(db, tx)) return null;
  if (tx.paymentStatus === 'paid') throw new Error('Mensalidade já paga não pode alterar a taxa do clube');
  const member = tx.memberId ? db.members.find((item) => item.id === tx.memberId) : undefined;
  if (!member) throw new Error('Mensalidade sem associado');
  tx.clubFeeIncluded = clubFeeIncluded;
  Object.assign(tx, updatedAudit(userId));
  syncPendingMensalidadeEmbedLink(db, tx, member, tx.date.slice(0, 10), userId, today);
  return tx;
}

/** Inclui ou remove a taxa do clube em todas as mensalidades pendentes do ano (opcionalmente de um mês). */
export function setMensalidadeClubFeeBulk(
  db: DatabaseShape,
  input: { year: number; month?: number; clubFeeIncluded: boolean },
  userId: string,
  today = todayISO(),
): number {
  let updated = 0;
  for (const tx of db.transactions) {
    if (tx.paymentStatus === 'paid') continue;
    if (!isMensalidadeTx(db, tx)) continue;
    const year = Number(tx.date.slice(0, 4));
    const month = Number(tx.date.slice(5, 7));
    if (year !== input.year) continue;
    if (input.month && month !== input.month) continue;
    const member = tx.memberId ? db.members.find((item) => item.id === tx.memberId) : undefined;
    if (!member || !paysMensalidade(member)) continue;
    if (tx.clubFeeIncluded === input.clubFeeIncluded) {
      // ainda assim pode precisar re-sincronizar rateio
    }
    tx.clubFeeIncluded = input.clubFeeIncluded;
    Object.assign(tx, updatedAudit(userId));
    syncPendingMensalidadeEmbedLink(db, tx, member, tx.date.slice(0, 10), userId, today);
    updated += 1;
  }
  return updated;
}

/**
 * Marca mensalidade como paga com valor pontual ou com atraso (lançamento retroativo).
 * paidAt opcional: data em que o pagamento ocorreu.
 */
export function settleMensalidade(
  db: DatabaseShape,
  input: {
    transactionId: string;
    timing: MensalidadeSettleTiming;
    paidAt?: string | null;
    notifyReceipt?: boolean;
    /** Meio do pagamento (Pix, dinheiro, cartão…). Sem ele, mantém o meio atual do lançamento. */
    method?: PaymentMethod;
  },
  userId: string,
  today = todayISO(),
): { tx: Transaction; shouldNotify: boolean } | null {
  const tx = db.transactions.find((item) => item.id === input.transactionId);
  if (!tx || !isMensalidadeTx(db, tx)) return null;
  if (tx.paymentStatus === 'paid') throw new Error('Mensalidade já está paga');
  const member = tx.memberId ? db.members.find((item) => item.id === tx.memberId) : undefined;
  if (!member) throw new Error('Mensalidade sem associado');
  const dueDate = tx.date.slice(0, 10);
  const clubFeeIncluded = effectiveClubFeeIncluded(member, tx.clubFeeIncluded);
  const base = mensalidadeAmountForTiming(member, dueDate, clubFeeIncluded, input.timing, scheduleOf(db));
  const ym = yearMonthKey(Number(dueDate.slice(0, 4)), Number(dueDate.slice(5, 7)));
  const embed = embedMetaForCell(db, member.id, Number(dueDate.slice(0, 4)), Number(dueDate.slice(5, 7)), 'pending');
  const shouldNotify = input.notifyReceipt !== false;
  const movement = db.movementTypes.find((item) => item.id === tx.movementTypeId);
  const paidAt = input.paidAt ?? today;

  const peers = tx.splitGroupId ? db.transactions.filter((item) => item.splitGroupId === tx.splitGroupId) : [tx];
  const arrearsPart = peers.find((item) => item.arrearsId && item.arrearsYearMonth && item.id !== tx.id);

  tx.amount = base;
  tx.clubFeeIncluded = clubFeeIncluded;
  if (input.method) tx.method = input.method;
  stampPaidAt(tx, movement?.name ?? 'Mensalidade', 'paid', paidAt, today);
  Object.assign(tx, updatedAudit(userId));

  if (arrearsPart && arrearsPart.paymentStatus !== 'paid') {
    if (input.method) arrearsPart.method = input.method;
    const arrearsMovement = db.movementTypes.find((item) => item.id === arrearsPart.movementTypeId);
    stampPaidAt(arrearsPart, arrearsMovement?.name ?? 'Acordo', 'paid', paidAt, today);
    Object.assign(arrearsPart, updatedAudit(userId));
    if (arrearsPart.arrearsId && arrearsPart.arrearsYearMonth) {
      registerArrearsInstallmentPaid(db, arrearsPart.arrearsId, arrearsPart.arrearsYearMonth, userId, {
        source: 'mensalidade',
        transactionId: arrearsPart.id,
        method: arrearsPart.method,
        paidAt: arrearsPart.paidAt ?? paidAt,
      });
    }
  } else if (embed.arrearsPlanId && embed.extra > 0) {
    // Legado: mensalidade plana com parcela embutida (sem rateio).
    tx.amount = roundMoney(base + embed.extra);
    stampMensalidadeEmbedLink(tx, embed.arrearsPlanId);
    registerArrearsInstallmentPaid(db, embed.arrearsPlanId, ym, userId, {
      source: 'mensalidade',
      transactionId: tx.id,
      method: tx.method,
      paidAt: tx.paidAt ?? paidAt,
    });
  }

  return { tx, shouldNotify };
}

/** Baixa várias mensalidades (ex.: irmãos no mesmo mês) com o mesmo timing/data. */
export function settleMensalidades(
  db: DatabaseShape,
  input: {
    transactionIds: string[];
    timing: MensalidadeSettleTiming;
    paidAt?: string | null;
    notifyReceipt?: boolean;
    method?: PaymentMethod;
  },
  userId: string,
  today = todayISO(),
): { items: { tx: Transaction; shouldNotify: boolean }[] } {
  const unique = [...new Set(input.transactionIds.map((item) => item.trim()).filter(Boolean))];
  if (!unique.length) throw new Error('Informe ao menos uma mensalidade');
  const items: { tx: Transaction; shouldNotify: boolean }[] = [];
  for (const transactionId of unique) {
    const settled = settleMensalidade(
      db,
      {
        transactionId,
        timing: input.timing,
        paidAt: input.paidAt,
        notifyReceipt: input.notifyReceipt,
        method: input.method,
      },
      userId,
      today,
    );
    if (!settled) throw new Error('Mensalidade não encontrada');
    items.push(settled);
  }
  return { items };
}

/**
 * Índice das mensalidades e parcelas pagas do ano por associado e mês (a grade só lê).
 * Mesma regra de mensalidadeForMonth: a paga tem prioridade, senão a primeira encontrada.
 */
function indexMensalidadesOfYear(db: DatabaseShape, year: number) {
  const prefix = `${year}-`;
  const mensalidades = new Map<string, Transaction>();
  const paidArrears = new Map<string, number>();
  for (const tx of db.transactions) {
    if (!tx.memberId) continue;
    if (tx.arrearsId && tx.arrearsYearMonth && tx.paymentStatus === 'paid') {
      const key = `${tx.memberId}|${tx.arrearsYearMonth}`;
      paidArrears.set(key, (paidArrears.get(key) ?? 0) + tx.amount);
    }
    if (!tx.date.startsWith(prefix) || !isMensalidadeTx(db, tx)) continue;
    const key = `${tx.memberId}|${tx.date.slice(0, 7)}`;
    const current = mensalidades.get(key);
    if (!current || (current.paymentStatus !== 'paid' && tx.paymentStatus === 'paid')) mensalidades.set(key, tx);
  }
  return {
    mensalidade: (memberId: string, month: number) => mensalidades.get(`${memberId}|${yearMonth(year, month)}`),
    paidArrears: (memberId: string, month: number) =>
      roundMoney(paidArrears.get(`${memberId}|${yearMonthKey(year, month)}`) ?? 0),
  };
}

/** Colunas da grade: meses cobrados e os desabilitados que já tinham mensalidade paga (o pago não some). */
function reportMonthsOf(db: DatabaseShape, year: number): number[] {
  const months = new Set(chargeMonthsOf(db, year));
  for (const tx of db.transactions) {
    if (tx.paymentStatus !== 'paid' || !tx.date.startsWith(`${year}-`)) continue;
    const month = Number(tx.date.slice(5, 7));
    if (months.has(month) || !chargeMonthOverride(db, tx.date.slice(0, 7))) continue;
    if (isMensalidadeTx(db, tx)) months.add(month);
  }
  return [...months].sort((a, b) => a - b);
}

export function buildMensalidadeReport(db: DatabaseShape, year: number, today = todayISO()): MensalidadeReport {
  const dueDay = dueDayOf(db);
  const schedule = scheduleOf(db);
  const index = indexMensalidadesOfYear(db, year);
  const isAbsent = absentMonthsIndex(db);
  const months = reportMonthsOf(db, year);
  const rows: MensalidadeRow[] = db.members
    .filter((member) => onTimeMonthlyFee(member, undefined, schedule) > 0)
    .map((member) => {
      const onTime = onTimeMonthlyFee(member, undefined, schedule);
      const late = lateMonthlyFee(member, undefined, schedule);
      const first = firstOwedMonth(year, member.joinedAt, months);
      const cells: MensalidadeCell[] = months.map((month) => {
        if (!first || month < first) {
          return {
            month,
            dueDate: null,
            status: 'none',
            amount: onTime,
            onTimeAmount: onTime,
            lateAmount: late,
            clubFeeIncluded: defaultClubFeeIncluded(member),
          };
        }
        const dueDate = dueDateForMonth(year, month, dueDay);
        const tx = index.mensalidade(member.id, month);
        const notCharged =
          member.status !== 'active' ||
          isAbsent(member.id, yearMonth(year, month)) ||
          !isChargeMonth(db, yearMonth(year, month));
        if (!tx && notCharged) {
          return {
            month,
            dueDate: null,
            status: 'none',
            amount: onTime,
            onTimeAmount: onTime,
            lateAmount: late,
            clubFeeIncluded: defaultClubFeeIncluded(member),
          };
        }
        const clubFeeIncluded = effectiveClubFeeIncluded(member, tx?.clubFeeIncluded);
        const onTimeAmount = mensalidadeAmountForTiming(member, dueDate, clubFeeIncluded, 'on_time', scheduleOf(db));
        const lateAmount = mensalidadeAmountForTiming(member, dueDate, clubFeeIncluded, 'late', scheduleOf(db));
        const status = cellStatus(tx?.paymentStatus, dueDate, today);
        const embed = embedMetaForCell(db, member.id, year, month, status);
        const baseOpen = expectedMensalidadeAmount(member, dueDate, today, clubFeeIncluded, schedule);
        const formula = {
          onTime: mensalidadeFormula(member, dueDate, { late: false, clubFeeIncluded }, schedule),
          late: mensalidadeFormula(member, dueDate, { late: true, clubFeeIncluded }, schedule),
        };
        const paidArrears = status === 'paid' ? index.paidArrears(member.id, month) : 0;
        return {
          month,
          dueDate,
          status,
          transactionId: tx?.id,
          amount: tx?.amount ?? roundMoney(baseOpen + embed.extra),
          onTimeAmount: roundMoney(onTimeAmount + embed.extra),
          lateAmount: roundMoney(lateAmount + embed.extra),
          clubFeeIncluded,
          arrearsInstallment: embed.arrearsInstallment,
          arrearsPlanId: embed.arrearsPlanId,
          formula,
          paidArrearsInstallment: paidArrears > 0 ? paidArrears : undefined,
          paidAt: status === 'paid' ? (tx?.paidAt ?? undefined) : undefined,
          method: status === 'paid' ? tx?.method : undefined,
        };
      });
      return {
        memberId: member.id,
        name: member.name,
        branch: member.branch,
        role: member.role,
        memberStatus: member.status,
        joinedAt: member.joinedAt,
        dueDay,
        monthlyFee: onTime,
        lateFee: late,
        clubeLtc: member.clubeLtc,
        feeOverride: resolveFeeOverride(member, schedule),
        chiefChild: Boolean(member.chiefChild),
        siblingIds: siblingIdsOf(db, member.id),
        cells,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));

  const summary = {
    paid: 0,
    pending: 0,
    overdue: 0,
    openAmount: 0,
    paidAmount: 0,
  };
  for (const row of rows) {
    for (const cell of row.cells) {
      if (cell.status === 'paid') {
        summary.paid += 1;
        summary.paidAmount += cell.amount;
      } else if (cell.status === 'pending') {
        summary.pending += 1;
        summary.openAmount += cell.amount;
      } else if (cell.status === 'overdue') {
        summary.overdue += 1;
        summary.openAmount += cell.amount;
      }
    }
  }

  return {
    year,
    dueDay,
    months,
    rows,
    summary: {
      ...summary,
      openAmount: roundMoney(summary.openAmount),
      paidAmount: roundMoney(summary.paidAmount),
    },
  };
}

export type AllocateMensalidadeMonth = { year: number; month: number };

function parseAllocateMonths(db: DatabaseShape, yearMonths: string[]): AllocateMensalidadeMonth[] {
  const parsed: AllocateMensalidadeMonth[] = [];
  const seen = new Set<string>();
  for (const raw of yearMonths) {
    const match = /^(\d{4})-(\d{2})$/.exec(raw.trim());
    if (!match) throw new Error(`Competência inválida: ${raw}`);
    const year = Number(match[1]);
    const month = Number(match[2]);
    const key = yearMonth(year, month);
    if (!isChargeMonth(db, key)) throw new Error(`Não há cobrança de mensalidade em ${MONTH_NAMES[month]} ${year}`);
    if (seen.has(key)) throw new Error(`Competência repetida: ${key}`);
    seen.add(key);
    parsed.push({ year, month });
  }
  parsed.sort((a, b) => a.year - b.year || a.month - b.month);
  return parsed;
}

/** Prévia dos valores por mês (pontual ou atraso) para bater com o Pix. */
export function previewAllocateMensalidades(
  db: DatabaseShape,
  input: {
    memberId: string;
    timing: MensalidadeSettleTiming;
    yearMonths: string[];
  },
) {
  const member = db.members.find((item) => item.id === input.memberId);
  if (!member || !paysMensalidade(member)) throw new Error('Associado inválido para mensalidade');
  const months = parseAllocateMonths(db, input.yearMonths);
  if (months.length < 2) throw new Error('Selecione ao menos dois meses para o rateio');
  const dueDay = dueDayOf(db);
  const items = months.map(({ year, month }) => {
    const dueDate = dueDateForMonth(year, month, dueDay);
    const existing = mensalidadeForMonth(db, member.id, year, month);
    if (!existing) throw new Error(`Não há mensalidade em aberto de ${MONTH_NAMES[month]} ${year}`);
    if (existing.paymentStatus === 'paid') {
      throw new Error(`Mensalidade de ${MONTH_NAMES[month]} ${year} já está paga`);
    }
    const clubFeeIncluded = effectiveClubFeeIncluded(member, existing?.clubFeeIncluded);
    const base = mensalidadeAmountForTiming(member, dueDate, clubFeeIncluded, input.timing, scheduleOf(db));
    const embed = embedMetaForCell(db, member.id, year, month, 'pending');
    const amount = roundMoney(base + embed.extra);
    return {
      yearMonth: yearMonthKey(year, month),
      year,
      month,
      dueDate,
      amount,
      onTimeAmount: roundMoney(
        mensalidadeAmountForTiming(member, dueDate, clubFeeIncluded, 'on_time', scheduleOf(db)) + embed.extra,
      ),
      lateAmount: roundMoney(
        mensalidadeAmountForTiming(member, dueDate, clubFeeIncluded, 'late', scheduleOf(db)) + embed.extra,
      ),
      clubFeeIncluded,
      arrearsInstallment: embed.arrearsInstallment,
      arrearsPlanId: embed.arrearsPlanId,
      pendingTransactionId: existing?.id,
    };
  });
  return {
    memberId: member.id,
    memberName: member.name,
    timing: input.timing,
    items,
    total: roundMoney(items.reduce((sum, item) => sum + item.amount, 0)),
  };
}

/**
 * Rateia um crédito já pago (extrato) em mensalidades de competências escolhidas.
 * O usuário define pontual vs atraso; a data do Pix fica em paidAt.
 */
export function allocateBankCreditToMensalidades(
  db: DatabaseShape,
  input: {
    transactionId: string;
    memberId: string;
    timing: MensalidadeSettleTiming;
    yearMonths: string[];
    paidAt?: string | null;
    notifyReceipt?: boolean;
  },
  userId: string,
): { items: Transaction[]; amount: number; shouldNotify: boolean } {
  const credit = db.transactions.find((item) => item.id === input.transactionId);
  if (!credit) throw new Error('Lançamento não encontrado');
  if (credit.type !== 'income') throw new Error('Só entradas podem baixar mensalidades');
  if ((credit.paymentStatus ?? 'paid') !== 'paid') {
    throw new Error('O lançamento do extrato precisa estar pago');
  }
  if (credit.splitGroupId) {
    throw new Error('Este lançamento já foi rateado; exclua o rateio antes de baixar mensalidades');
  }
  const creditType = db.movementTypes.find((item) => item.id === credit.movementTypeId);
  if (creditType && !isMensalidadeName(creditType.name) && !isUnidentifiedName(creditType.name)) {
    throw new Error('Só créditos de mensalidade (ou ainda não identificados) podem ser rateados em mensalidades');
  }

  const preview = previewAllocateMensalidades(db, {
    memberId: input.memberId,
    timing: input.timing,
    yearMonths: input.yearMonths,
  });
  const creditAmount = roundMoney(credit.amount);
  if (preview.total !== creditAmount) {
    throw new Error(
      `A soma das mensalidades (${preview.total.toFixed(2)}) precisa ser igual ao Pix (${creditAmount.toFixed(2)})`,
    );
  }

  const member = db.members.find((item) => item.id === input.memberId)!;
  const movement = ensureMensalidadeType(db, userId);
  const paidAt = (input.paidAt?.trim() || credit.paidAt || credit.date).slice(0, 10);

  // Remove pendências (e rateio embutido de acordo) que este Pix substitui.
  const drop = new Set<string>();
  for (const item of preview.items) {
    if (!item.pendingTransactionId) continue;
    const pending = db.transactions.find((tx) => tx.id === item.pendingTransactionId);
    if (!pending || pending.id === credit.id) continue;
    if (pending.splitGroupId) {
      for (const peer of db.transactions) {
        if (peer.splitGroupId === pending.splitGroupId) drop.add(peer.id);
      }
    } else {
      drop.add(pending.id);
    }
  }
  if (drop.size) {
    db.transactions = db.transactions.filter((tx) => !drop.has(tx.id));
  }

  const parts = preview.items.map((item) => ({
    amount: item.amount,
    movementTypeId: movement.id,
    description: `Mensalidade ${MONTH_NAMES[item.month]} ${item.year} — ${member.name}`,
    memberId: member.id,
    date: item.dueDate,
    paidAt,
    paymentStatus: 'paid' as const,
    clubFeeIncluded: item.clubFeeIncluded,
    branch: member.branch,
    nature: 'fixed' as const,
  }));

  const created = splitTransaction(db, credit.id, parts, userId);

  for (const [index, tx] of created.entries()) {
    const meta = preview.items[index];
    if (!meta) continue;
    stampPaidAt(tx, movement.name, 'paid', paidAt);
    tx.method = credit.method ?? tx.method ?? 'pix';
    if (meta.arrearsPlanId && meta.arrearsInstallment) {
      stampMensalidadeEmbedLink(tx, meta.arrearsPlanId);
      registerArrearsInstallmentPaid(db, meta.arrearsPlanId, meta.yearMonth, userId, {
        source: 'mensalidade',
        transactionId: tx.id,
        method: tx.method,
        paidAt,
      });
    }
    Object.assign(tx, updatedAudit(userId));
  }

  return {
    items: created,
    amount: preview.total,
    shouldNotify: input.notifyReceipt !== false,
  };
}

export type MensalidadeSplitPart = SplitPart & {
  /** Competência AAAA-MM que a parte de Mensalidade quita. */
  competence?: string | null;
};

/**
 * Rateio genérico com partes de Mensalidade: cada uma informa a competência (mês) que quita,
 * independente da data do PIX. A parte vai para o vencimento daquele mês, a pendência é substituída
 * e, se o crédito já está pago, a parte entra paga com a data do PIX.
 */
export function splitTransactionWithMensalidades(
  db: DatabaseShape,
  txId: string,
  parts: MensalidadeSplitPart[],
  userId: string,
): Transaction[] {
  const credit = db.transactions.find((item) => item.id === txId);
  if (!credit) throw new Error('Lançamento não encontrado');
  const groupPeers = credit.splitGroupId
    ? db.transactions.filter((item) => item.splitGroupId === credit.splitGroupId)
    : [credit];
  const primary = groupPeers.find((item) => item.splitIndex === 1) ?? credit;
  const ownIds = new Set(groupPeers.map((item) => item.id));
  const paid = (primary.paymentStatus ?? 'paid') === 'paid';
  const primaryWasMensalidade = Boolean(credit.splitGroupId) && isMensalidadeTx(db, primary);
  // Partes de mensalidade mudam a data para a competência; a data do PIX fica em paidAt.
  const sourceDate = (primaryWasMensalidade ? (primary.paidAt ?? primary.date) : primary.date).slice(0, 10);
  const paidAt = (primary.paidAt ?? sourceDate).slice(0, 10);
  const dueDay = dueDayOf(db);

  const seen = new Set<string>();
  const drop = new Set<string>();
  const mensalidadeParts = new Map<number, { yearMonth: string; dueDate: string }>();
  const prepared: SplitPart[] = parts.map((part, index) => {
    const { competence, ...base } = part;
    const movement = db.movementTypes.find((item) => item.id === part.movementTypeId);
    if (!movement || !isMensalidadeName(movement.name)) {
      // As cópias partem da 1ª parte, que pode ter ido para a competência: fixa os dados do PIX.
      return { ...base, date: sourceDate, branch: primary.branch, nature: primary.nature };
    }
    const label = `Parte ${index + 1}`;
    if (!part.memberId) throw new Error(`${label}: informe o associado da mensalidade`);
    const member = db.members.find((item) => item.id === part.memberId);
    if (!member) throw new Error(`${label}: associado inválido`);
    const match = /^(\d{4})-(\d{2})$/.exec(competence?.trim() ?? '');
    if (!match) throw new Error(`${label}: informe o mês (competência) que a mensalidade quita`);
    const year = Number(match[1]);
    const month = Number(match[2]);
    // Ao alterar o rateio, o mês da própria parte também vale (mesmo desabilitado depois).
    const ownMonth = groupPeers.some(
      (tx) => tx.memberId === member.id && tx.date.startsWith(yearMonth(year, month)) && isMensalidadeTx(db, tx),
    );
    if (!ownMonth && !isChargeMonth(db, yearMonth(year, month))) {
      throw new Error(`${label}: não há cobrança de mensalidade em ${MONTH_NAMES[month]} ${year}`);
    }
    const key = `${member.id}:${yearMonth(year, month)}`;
    if (seen.has(key)) {
      throw new Error(`${label}: ${MONTH_NAMES[month]} ${year} de ${member.name} já está em outra parte`);
    }
    seen.add(key);

    const existing = db.transactions.filter(
      (tx) =>
        !ownIds.has(tx.id) &&
        tx.memberId === member.id &&
        tx.date.startsWith(yearMonth(year, month)) &&
        isMensalidadeTx(db, tx),
    );
    if (existing.some((tx) => tx.paymentStatus === 'paid')) {
      throw new Error(`${label}: mensalidade de ${MONTH_NAMES[month]} ${year} de ${member.name} já está paga`);
    }
    // Só quita cobrança que já existe.
    if (!existing.length && !ownMonth) {
      throw new Error(`${label}: não há mensalidade em aberto de ${MONTH_NAMES[month]} ${year} para ${member.name}`);
    }
    for (const pending of existing) {
      if (pending.splitGroupId) {
        for (const peer of db.transactions) {
          if (peer.splitGroupId === pending.splitGroupId) drop.add(peer.id);
        }
      } else {
        drop.add(pending.id);
      }
    }

    const dueDate = dueDateForMonth(year, month, dueDay);
    mensalidadeParts.set(index, { yearMonth: yearMonthKey(year, month), dueDate });
    return {
      ...base,
      date: dueDate,
      clubFeeIncluded: effectiveClubFeeIncluded(member, existing[0]?.clubFeeIncluded),
      branch: member.branch,
      nature: 'fixed' as const,
      ...(paid ? { paymentStatus: 'paid' as const, paidAt } : {}),
    };
  });

  // Embutido de acordo calculado antes de remover as pendências.
  const embeds = new Map<number, ReturnType<typeof embedMetaForCell>>();
  for (const [index, meta] of mensalidadeParts) {
    const memberId = prepared[index].memberId!;
    embeds.set(
      index,
      embedMetaForCell(db, memberId, Number(meta.yearMonth.slice(0, 4)), Number(meta.yearMonth.slice(5, 7)), 'pending'),
    );
  }
  if (drop.size) db.transactions = db.transactions.filter((tx) => !drop.has(tx.id));

  const created = splitTransaction(db, txId, prepared, userId);

  for (const [index, meta] of mensalidadeParts) {
    const tx = created[index];
    if (!tx) continue;
    const movement = db.movementTypes.find((item) => item.id === tx.movementTypeId);
    if (paid) stampPaidAt(tx, movement?.name ?? 'Mensalidade', 'paid', paidAt);
    const embed = embeds.get(index);
    if (paid && embed?.arrearsPlanId && embed.extra > 0) {
      const member = db.members.find((item) => item.id === tx.memberId)!;
      const clubFeeIncluded = effectiveClubFeeIncluded(member, tx.clubFeeIncluded);
      const withEmbed = (['on_time', 'late'] as const).map((timing) =>
        roundMoney(
          mensalidadeAmountForTiming(member, meta.dueDate, clubFeeIncluded, timing, scheduleOf(db)) + embed.extra,
        ),
      );
      // Só baixa a parcela do acordo se a parte cobre mensalidade + parcela.
      if (withEmbed.some((amount) => Math.abs(amount - tx.amount) < 0.01)) {
        stampMensalidadeEmbedLink(tx, embed.arrearsPlanId);
        registerArrearsInstallmentPaid(db, embed.arrearsPlanId, meta.yearMonth, userId, {
          source: 'mensalidade',
          transactionId: tx.id,
          method: tx.method,
          paidAt,
        });
      }
    }
    Object.assign(tx, updatedAudit(userId));
  }

  return created;
}

/**
 * Mensalidades em aberto que já existem no caixa para o associado (qualquer ano).
 * Somente leitura: não gera cobranças, ao contrário da grade.
 */
export function listOpenMensalidades(db: DatabaseShape, memberId: string, today = todayISO()) {
  const member = db.members.find((item) => item.id === memberId);
  if (!member) throw new Error('Associado não encontrado');
  return db.transactions
    .filter(
      (tx) =>
        tx.memberId === memberId &&
        tx.paymentStatus !== 'paid' &&
        isMensalidadeTx(db, tx) &&
        isChargeMonth(db, tx.date.slice(0, 7)),
    )
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((tx) => {
      const dueDate = tx.date.slice(0, 10);
      const year = Number(dueDate.slice(0, 4));
      const month = Number(dueDate.slice(5, 7));
      const clubFeeIncluded = effectiveClubFeeIncluded(member, tx.clubFeeIncluded);
      const embed = embedMetaForCell(db, member.id, year, month, 'pending');
      return {
        transactionId: tx.id,
        yearMonth: yearMonthKey(year, month),
        year,
        month,
        dueDate,
        status: dueDate < today ? ('overdue' as const) : ('pending' as const),
        onTimeAmount: roundMoney(
          mensalidadeAmountForTiming(member, dueDate, clubFeeIncluded, 'on_time', scheduleOf(db)) + embed.extra,
        ),
        lateAmount: roundMoney(
          mensalidadeAmountForTiming(member, dueDate, clubFeeIncluded, 'late', scheduleOf(db)) + embed.extra,
        ),
      };
    });
}
