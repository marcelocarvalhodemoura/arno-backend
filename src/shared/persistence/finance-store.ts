import { randomBytes } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from '../db';
import { hashPassword } from '../auth/password';
import { id } from '../id';
import type {
  DatabaseShape,
  Fee,
  FeeComposition,
  FeeSchedulePeriod,
  FinancialProject,
  Member,
  MemberAccount,
  MemberArrears,
  MemberGuardian,
  MemberStatusHistory,
  MensalidadeAllocation,
  MovementType,
  RecordOrigin,
  Settings,
  Transaction,
} from '../types';
import { countUsers } from '../../identity/users';
import { assertClosedMonthsUntouched, diffTransactions, purgeTrash, type HistoryEntry } from '../../ledger/governance';
import { DEFAULT_MENSALIDADE_DUE_DAY, resolveMensalidadeDueDay } from '../types';
import { DEFAULT_FEE_SCHEDULE } from '../../mensalidades/fee-table';
import { normalizeMensalidadeBranches, syncAllocations } from '../../allocations/allocations';

let cache: DatabaseShape | null = null;

const FINANCE_LOCK = 87123001;
const WRITE_TIMEOUT_MS = 120_000;

type Db = PrismaClient | Prisma.TransactionClient;

export async function loadDb(): Promise<DatabaseShape> {
  if (cache) return cache;
  cache = await readFinance(prisma);
  return cache;
}

export function invalidateCache(): void {
  cache = null;
}

export async function persist(db: DatabaseShape): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${FINANCE_LOCK} AS bigint))`;
      normalizeMensalidadeBranches(db);
      syncAllocations(db);
      await writeFinance(tx, db);
    },
    { timeout: WRITE_TIMEOUT_MS },
  );
  cache = db;
}

function storedOrigin(origin: string | undefined, allowSicredi = false): string {
  if (origin === 'manual') return 'manual';
  if (allowSicredi && origin === 'sicredi') return 'sicredi';
  return 'integration';
}

function asDate(value: string): Date {
  return new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
}

function dateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function asTimestamp(value: string | null | undefined): Date | null {
  if (!value) return null;
  return new Date(value);
}

async function writeFinance(client: Db, db: DatabaseShape): Promise<void> {
  await client.$executeRawUnsafe(
    'TRUNCATE transactions, member_arrears, member_status_history, member_siblings, member_guardians, member_accounts, project_items, projects, members, movement_types, fees, settings, transaction_trash, month_closings, fee_schedule_periods, mensalidade_months, mensalidade_allocations RESTART IDENTITY',
  );

  if (db.movementTypes.length) {
    await client.movementType.createMany({
      data: db.movementTypes.map((type) => ({
        id: type.id,
        name: type.name,
        direction: type.direction,
        audience: type.audience ?? 'general',
        description: type.description,
        pixKey: type.pixKey ?? '',
        branch: type.branch ?? 'grupo',
        active: type.active,
        origin: storedOrigin(type.origin),
        createdAt: new Date(type.createdAt),
        createdById: type.createdBy ?? null,
        updatedAt: asTimestamp(type.updatedAt),
        updatedById: type.updatedBy ?? null,
      })),
    });
  }

  if (db.fees?.length) {
    await client.fee.createMany({
      data: db.fees.map((fee) => ({
        id: fee.id,
        name: fee.name,
        amount: fee.amount,
        origin: storedOrigin(fee.origin),
        createdAt: new Date(fee.createdAt),
        createdById: fee.createdBy ?? null,
        updatedAt: asTimestamp(fee.updatedAt),
        updatedById: fee.updatedBy ?? null,
      })),
    });
  }

  if (db.members.length) {
    await client.member.createMany({
      data: db.members.map((member) => ({
        id: member.id,
        name: member.name,
        email: member.email,
        phone: member.phone,
        branch: member.branch,
        role: member.role,
        monthlyFee: member.monthlyFee,
        feeOverride: member.feeOverride ?? null,
        chiefChild: Boolean(member.chiefChild),
        status: member.status,
        joinedAt: asDate(member.joinedAt),
        clubeLtc: member.clubeLtc,
        origin: storedOrigin(member.origin),
        createdAt: new Date(member.createdAt),
        createdById: member.createdBy ?? null,
        updatedAt: asTimestamp(member.updatedAt),
        updatedById: member.updatedBy ?? null,
      })),
    });
  }

  if (db.memberSiblings?.length) {
    await client.memberSibling.createMany({
      data: db.memberSiblings.map((link) => ({
        id: link.id,
        memberId: link.memberId,
        siblingId: link.siblingId,
        createdAt: new Date(link.createdAt),
        createdById: link.createdBy ?? null,
      })),
    });
  }

  if (db.memberGuardians?.length) {
    await client.memberGuardian.createMany({
      data: db.memberGuardians.map((guardian) => ({
        id: guardian.id,
        memberId: guardian.memberId,
        name: guardian.name,
        relationship: guardian.relationship,
        phone: guardian.phone,
        email: guardian.email,
        origin: storedOrigin(guardian.origin),
        createdAt: new Date(guardian.createdAt),
        createdById: guardian.createdBy ?? null,
        updatedAt: asTimestamp(guardian.updatedAt),
        updatedById: guardian.updatedBy ?? null,
      })),
    });
  }

  if (db.memberAccounts.length) {
    await client.memberAccount.createMany({
      data: db.memberAccounts.map((account) => ({
        id: account.id,
        memberId: account.memberId,
        holderName: account.holderName,
        holderKind: account.holderKind,
        relationship: account.relationship,
        pixKey: account.pixKey,
        bank: account.bank,
        agency: account.agency,
        accountNumber: account.accountNumber,
        document: account.document,
        notes: account.notes ?? null,
        isPrimary: account.isPrimary,
        active: account.active,
        origin: storedOrigin(account.origin),
        createdAt: new Date(account.createdAt),
        createdById: account.createdBy ?? null,
        updatedAt: asTimestamp(account.updatedAt),
        updatedById: account.updatedBy ?? null,
      })),
    });
  }

  if (db.memberArrears?.length) {
    await client.memberArrears.createMany({
      data: db.memberArrears.map((plan) => ({
        id: plan.id,
        memberId: plan.memberId,
        originalAmount: plan.originalAmount,
        balance: plan.balance,
        installmentAmount: plan.installmentAmount,
        totalCount: plan.totalCount,
        remainingCount: plan.remainingCount,
        startYearMonth: plan.startYearMonth,
        chargeMode: plan.chargeMode,
        note: plan.note ?? '',
        status: plan.status,
        origin: storedOrigin(plan.origin),
        createdAt: new Date(plan.createdAt),
        createdById: plan.createdBy ?? null,
        updatedAt: asTimestamp(plan.updatedAt),
        updatedById: plan.updatedBy ?? null,
      })),
    });
  }

  if (db.memberStatusHistory?.length) {
    await client.memberStatusHistory.createMany({
      data: db.memberStatusHistory.map((entry) => ({
        id: entry.id,
        memberId: entry.memberId,
        at: new Date(entry.at),
        byId: entry.byId ?? null,
        fromStatus: entry.fromStatus ?? null,
        toStatus: entry.toStatus,
        reason: entry.reason,
        effectiveDate: entry.effectiveDate ? asDate(entry.effectiveDate) : null,
        kind: entry.kind ?? null,
        confirmedBy: entry.confirmedBy ?? null,
        corrections: (entry.corrections ?? []) as unknown as Prisma.InputJsonValue,
      })),
    });
  }

  if (db.projects.length) {
    await client.project.createMany({
      data: db.projects.map((project) => ({
        id: project.id,
        branch: project.branch,
        year: project.year,
        name: project.name,
        description: project.description,
        origin: storedOrigin(project.origin),
        createdAt: new Date(project.createdAt),
        createdById: project.createdBy ?? null,
        updatedAt: asTimestamp(project.updatedAt),
        updatedById: project.updatedBy ?? null,
      })),
    });
    const items = db.projects.flatMap((project) =>
      project.items.map((item) => ({
        id: item.id,
        projectId: project.id,
        category: item.category,
        description: item.description,
        planned: item.planned,
        movementTypeId: item.movementTypeId ?? null,
      })),
    );
    if (items.length) await client.projectItem.createMany({ data: items });
  }

  if (db.transactions.length) {
    await client.transaction.createMany({
      data: db.transactions.map((tx) => ({
        id: tx.id,
        date: asDate(tx.date),
        type: tx.type,
        nature: tx.nature,
        movementTypeId: tx.movementTypeId,
        description: tx.description,
        amount: tx.amount,
        branch: tx.branch,
        method: tx.method,
        paymentStatus: tx.paymentStatus === 'pending' ? 'pending' : 'paid',
        paidAt: tx.paidAt ? asDate(tx.paidAt) : null,
        memberId: tx.memberId ?? null,
        memberAccountId: tx.memberAccountId ?? null,
        memberGuardianId: tx.memberGuardianId ?? null,
        projectId: tx.projectId ?? null,
        notes: tx.notes ?? null,
        notaKey: tx.notaKey ?? null,
        notaFileName: tx.notaFileName ?? null,
        notaContentType: tx.notaContentType ?? null,
        externalId: tx.externalId ?? null,
        clubFeeIncluded: tx.clubFeeIncluded ?? null,
        splitGroupId: tx.splitGroupId ?? null,
        splitTotal: tx.splitTotal ?? null,
        splitIndex: tx.splitIndex ?? null,
        splitCount: tx.splitCount ?? null,
        arrearsId: tx.arrearsId ?? null,
        arrearsYearMonth: tx.arrearsYearMonth ?? null,
        createdById: tx.createdBy ?? null,
        createdAt: tx.createdAt ? new Date(tx.createdAt) : new Date(),
        updatedAt: asTimestamp(tx.updatedAt),
        updatedById: tx.updatedBy ?? null,
        origin: storedOrigin(tx.origin, true),
        importSource: tx.importSource ?? null,
        sourceDate: tx.sourceDate ? asDate(tx.sourceDate) : null,
        sourceDescription: tx.sourceDescription ?? null,
        sourceAmount: tx.sourceAmount ?? null,
      })),
    });
  }

  if (db.trash?.length) {
    await client.transactionTrash.createMany({
      data: db.trash.map((entry) => ({
        id: entry.id,
        transactionId: entry.transaction.id,
        payload: entry.transaction as unknown as Prisma.InputJsonValue,
        deletedAt: new Date(entry.deletedAt),
        deletedById: entry.deletedBy ?? null,
      })),
    });
  }

  if (db.monthClosings?.length) {
    await client.monthClosing.createMany({
      data: db.monthClosings.map((item) => ({
        yearMonth: item.yearMonth,
        closedAt: new Date(item.closedAt),
        closedById: item.closedBy ?? null,
        income: item.income,
        expense: item.expense,
        balance: item.balance,
      })),
    });
  }

  if (db.feeSchedule?.length) {
    await client.feeSchedulePeriod.createMany({
      data: db.feeSchedule.map((period) => ({
        id: period.id,
        startMonth: period.startMonth,
        endMonth: period.endMonth ?? null,
        note: period.note ?? '',
        regular: period.regular as unknown as Prisma.InputJsonValue,
        pioneer: period.pioneer as unknown as Prisma.InputJsonValue,
        familyNonMember: (period.familyNonMember as unknown as Prisma.InputJsonValue) ?? Prisma.DbNull,
        familyMember: (period.familyMember as unknown as Prisma.InputJsonValue) ?? Prisma.DbNull,
        origin: storedOrigin(period.origin),
        createdAt: new Date(period.createdAt),
        createdById: period.createdBy ?? null,
        updatedAt: asTimestamp(period.updatedAt),
        updatedById: period.updatedBy ?? null,
      })),
    });
  }

  if (db.chargeMonths?.length) {
    await client.mensalidadeMonth.createMany({
      data: db.chargeMonths.map((item) => ({
        yearMonth: item.yearMonth,
        enabled: item.enabled,
        reason: item.reason,
        createdAt: new Date(item.createdAt),
        createdById: item.createdBy ?? null,
        updatedAt: asTimestamp(item.updatedAt),
        updatedById: item.updatedBy ?? null,
      })),
    });
  }

  if (db.allocations?.length) {
    await client.mensalidadeAllocation.createMany({
      data: db.allocations.map((item) => ({
        transactionId: item.transactionId,
        memberId: item.memberId,
        periodStart: item.periodStart,
        source: item.source,
        memberBranch: item.memberBranch,
        clubeLtc: item.clubeLtc,
        late: item.late,
        clubFeeIncluded: item.clubFeeIncluded,
        groupShare: item.group,
        branchShare: item.branch,
        snackShare: item.snack,
        clubShare: item.club,
        dilution: item.dilution,
        lateFee: item.lateFee,
        arrears: item.arrears,
        expected: item.expected,
        received: item.received,
        difference: item.difference,
        pendingSplit: item.pendingSplit,
        basis: item.basis,
        computedAt: new Date(item.computedAt),
      })),
    });
  }

  await client.settings.create({
    data: {
      openingBalance: db.settings.openingBalance,
      groupName: db.settings.groupName,
      mensalidadeDueDay: db.settings.mensalidadeDueDay ?? DEFAULT_MENSALIDADE_DUE_DAY,
    },
  });
}

/**
 * Lê o financeiro, aplica `fn` e regrava tudo numa transação.
 * Antes de gravar: protege meses fechados e tira da lixeira o que passou de 30 dias.
 * Depois: registra o histórico de cada lançamento alterado.
 */
export async function mutate<T>(fn: (db: DatabaseShape) => T, options: { restoredIds?: Set<string> } = {}): Promise<T> {
  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${FINANCE_LOCK} AS bigint))`;
      const db = await readFinance(tx);
      // Mensalidade antiga ainda no ramo do jovem vira Grupo antes da foto, para não travar mês fechado.
      normalizeMensalidadeBranches(db);
      const before = new Map(db.transactions.map((item) => [item.id, structuredClone(item)]));
      const value = fn(db);
      normalizeMensalidadeBranches(db);
      assertClosedMonthsUntouched(before, db);
      purgeTrash(db);
      syncAllocations(db);
      await writeFinance(tx, db);
      await recordHistory(tx, diffTransactions(before, db, options.restoredIds));
      return { db, value };
    },
    { timeout: WRITE_TIMEOUT_MS },
  );
  cache = result.db;
  return result.value;
}

/**
 * Para leituras que às vezes ajustam dados (taxas oficiais, cobranças do ano, acordos legados).
 * Roda numa cópia do cache; só abre a transação e regrava o banco quando a cópia mudou.
 */
export async function mutateIfChanged<T>(fn: (db: DatabaseShape) => T): Promise<T> {
  const current = await loadDb();
  const probe = structuredClone(current);
  const value = fn(probe);
  if (JSON.stringify(probe) === JSON.stringify(current)) return value;
  return mutate(fn);
}

async function recordHistory(client: Db, entries: HistoryEntry[]) {
  if (!entries.length) return;
  await client.transactionHistory.createMany({
    data: entries.map((entry) => ({
      transactionId: entry.transactionId,
      kind: entry.kind,
      byId: entry.byId,
      changes: entry.changes as unknown as Prisma.InputJsonValue,
    })),
  });
}

export async function readTransactionHistory(transactionId: string) {
  const rows = await prisma.transactionHistory.findMany({ where: { transactionId }, orderBy: { at: 'desc' } });
  return rows.map((row) => ({
    id: row.id,
    at: row.at.toISOString(),
    byId: row.byId,
    kind: row.kind,
    changes: row.changes as unknown as HistoryEntry['changes'],
  }));
}

export async function readDismissals(prefix: string): Promise<Set<string>> {
  const rows = await prisma.reviewDismissal.findMany({ where: { key: { startsWith: prefix } }, select: { key: true } });
  return new Set(rows.map((row) => row.key));
}

export async function dismissReview(key: string, userId: string) {
  await prisma.reviewDismissal.upsert({ where: { key }, create: { key, byId: userId }, update: {} });
}

/**
 * Grava a divisão das mensalidades pagas que ainda não têm (primeira subida após criar a tabela)
 * e refaz as de lançamentos alterados por fora. Não grava nada se já estiver tudo em dia.
 */
export async function backfillAllocations(): Promise<{ computed: number; removed: number }> {
  const probe = structuredClone(await loadDb());
  const pending = syncAllocations(probe);
  if (!pending.computed && !pending.removed) return pending;
  return mutate((db) => syncAllocations(db));
}

/**
 * Passa para o Grupo as mensalidades gravadas no ramo do jovem (antes de 2026-11-06 a mensalidade ficava no ramo).
 * O total do mês não muda, por isso vale também para meses fechados. Fica no histórico de cada lançamento,
 * sem autor (foi o sistema). Não grava nada se já estiver tudo no Grupo.
 */
export async function migrateMensalidadeBranches(): Promise<number> {
  const probe = structuredClone(await loadDb());
  if (!normalizeMensalidadeBranches(probe)) return 0;
  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${FINANCE_LOCK} AS bigint))`;
      const db = await readFinance(tx);
      const before = new Map(db.transactions.map((item) => [item.id, structuredClone(item)]));
      const changed = normalizeMensalidadeBranches(db);
      if (!changed) return { db, changed };
      syncAllocations(db);
      await writeFinance(tx, db);
      await recordHistory(
        tx,
        diffTransactions(before, db).map((entry) => ({ ...entry, byId: null })),
      );
      return { db, changed };
    },
    { timeout: WRITE_TIMEOUT_MS },
  );
  cache = result.db;
  return result.changed;
}

export async function resetDb(): Promise<DatabaseShape> {
  await persist(emptyFinance());
  await prisma.$executeRawUnsafe('TRUNCATE bank_movements, bank_sync_state, message_outbox');
  return emptyFinance();
}

export async function seedIfEmpty(): Promise<void> {
  cache = null;
  if ((await countUsers()) === 0) {
    const password = process.env.ADMIN_PASSWORD || randomBytes(12).toString('base64url');
    const hash = await hashPassword(password);
    await prisma.user.create({
      data: {
        id: id(),
        username: 'admin',
        name: 'Administração do Grupo',
        email: 'admin@arnofriedrich.org.br',
        passwordHash: hash,
        role: 'admin',
        origin: 'manual',
      },
    });
    await prisma.user.create({
      data: {
        id: id(),
        username: process.env.ADMIN_USER ?? 'tesouraria',
        name: 'Tesouraria do Grupo',
        email: 'tesouraria@arnofriedrich.org.br',
        passwordHash: hash,
        role: 'tesoureiro',
        origin: 'manual',
      },
    });
    if (process.env.ADMIN_PASSWORD) {
      console.log('Usuários iniciais criados: admin e tesouraria (senha de ADMIN_PASSWORD)');
    } else {
      console.log(
        `Usuários iniciais criados: admin e tesouraria\n` +
          `Senha gerada agora: ${password}\n` +
          `Anote-a e troque no primeiro acesso, ou defina ADMIN_PASSWORD no .env antes do primeiro start.`,
      );
    }
  }

  const settings = await prisma.settings.findFirst({ select: { id: true } });
  if (!settings) {
    await prisma.settings.create({
      data: {
        openingBalance: 0,
        groupName: 'Grupo Escoteiro Arno Friedrich',
        mensalidadeDueDay: DEFAULT_MENSALIDADE_DUE_DAY,
      },
    });
  }

  cache = await readFinance(prisma);
}

function emptyFinance(): DatabaseShape {
  return {
    members: [],
    memberGuardians: [],
    memberSiblings: [],
    memberAccounts: [],
    memberArrears: [],
    memberStatusHistory: [],
    movementTypes: [],
    fees: [],
    projects: [],
    transactions: [],
    trash: [],
    monthClosings: [],
    feeSchedule: [],
    chargeMonths: [],
    settings: {
      openingBalance: 0,
      groupName: 'Grupo Escoteiro Arno Friedrich',
      mensalidadeDueDay: DEFAULT_MENSALIDADE_DUE_DAY,
    },
  };
}

async function readFinance(sql: Db): Promise<DatabaseShape> {
  const [
    members,
    guardians,
    siblings,
    accounts,
    arrears,
    types,
    fees,
    projects,
    items,
    transactions,
    settings,
    trash,
    closings,
    feePeriods,
    statusHistory,
    allocations,
    chargeMonths,
  ] = await Promise.all([
    sql.member.findMany({ orderBy: { name: 'asc' } }),
    sql.memberGuardian.findMany({ orderBy: { name: 'asc' } }),
    sql.memberSibling.findMany(),
    sql.memberAccount.findMany({ orderBy: { holderName: 'asc' } }),
    sql.memberArrears.findMany({ orderBy: { createdAt: 'desc' } }),
    sql.movementType.findMany({ orderBy: { name: 'asc' } }),
    sql.fee.findMany({ orderBy: { name: 'asc' } }),
    sql.project.findMany({ orderBy: [{ year: 'asc' }, { branch: 'asc' }] }),
    sql.projectItem.findMany(),
    sql.transaction.findMany({ orderBy: [{ date: 'desc' }, { createdAt: 'desc' }] }),
    sql.settings.findFirst(),
    sql.transactionTrash.findMany({ orderBy: { deletedAt: 'desc' } }),
    sql.monthClosing.findMany({ orderBy: { yearMonth: 'asc' } }),
    sql.feeSchedulePeriod.findMany({ orderBy: { startMonth: 'asc' } }),
    sql.memberStatusHistory.findMany({ orderBy: { at: 'desc' } }),
    sql.mensalidadeAllocation.findMany(),
    sql.mensalidadeMonth.findMany({ orderBy: { yearMonth: 'asc' } }),
  ]);

  const itemsByProject = new Map<string, FinancialProject['items']>();
  for (const row of items) {
    const list = itemsByProject.get(row.projectId) ?? [];
    list.push({
      id: row.id,
      category: row.category,
      description: row.description,
      planned: Number(row.planned),
      movementTypeId: row.movementTypeId ?? undefined,
    });
    itemsByProject.set(row.projectId, list);
  }

  const defaultSettings: Settings = {
    openingBalance: 0,
    groupName: 'Grupo Escoteiro Arno Friedrich',
    mensalidadeDueDay: DEFAULT_MENSALIDADE_DUE_DAY,
  };

  return {
    members: members.map(mapMember),
    memberGuardians: guardians.map(mapGuardian),
    memberSiblings: siblings.map(mapSibling),
    memberAccounts: accounts.map(mapAccount),
    memberArrears: arrears.map(mapArrears),
    memberStatusHistory: statusHistory.map((row) => ({
      id: row.id,
      memberId: row.memberId,
      at: row.at.toISOString(),
      byId: row.byId ?? null,
      fromStatus: (row.fromStatus as MemberStatusHistory['fromStatus']) ?? null,
      toStatus: row.toStatus as MemberStatusHistory['toStatus'],
      reason: row.reason,
      effectiveDate: row.effectiveDate ? dateOnly(row.effectiveDate) : null,
      kind: (row.kind as MemberStatusHistory['kind']) ?? null,
      confirmedBy: row.confirmedBy ?? null,
      corrections: Array.isArray(row.corrections)
        ? (row.corrections as unknown as MemberStatusHistory['corrections'])
        : [],
    })),
    movementTypes: types.map(mapMovementType),
    fees: fees.map(mapFee),
    projects: projects.map((row) => ({
      id: row.id,
      branch: row.branch as FinancialProject['branch'],
      year: row.year,
      name: row.name,
      description: row.description,
      items: itemsByProject.get(row.id) ?? [],
      ...mapAudit(row),
    })),
    transactions: transactions.map(mapTransaction),
    trash: trash.map((row) => ({
      id: row.id,
      transaction: row.payload as unknown as Transaction,
      deletedAt: row.deletedAt.toISOString(),
      deletedBy: row.deletedById ?? undefined,
    })),
    monthClosings: closings.map((row) => ({
      yearMonth: row.yearMonth,
      closedAt: row.closedAt.toISOString(),
      closedBy: row.closedById ?? undefined,
      income: Number(row.income),
      expense: Number(row.expense),
      balance: Number(row.balance),
    })),
    // Sem períodos gravados: a tabela padrão passa a ser gravada na próxima alteração.
    feeSchedule: feePeriods.length ? feePeriods.map(mapFeePeriod) : structuredClone(DEFAULT_FEE_SCHEDULE),
    chargeMonths: chargeMonths.map((row) => ({
      yearMonth: row.yearMonth,
      enabled: row.enabled,
      reason: row.reason,
      createdAt: row.createdAt.toISOString(),
      createdBy: row.createdById ?? undefined,
      updatedAt: row.updatedAt?.toISOString(),
      updatedBy: row.updatedById ?? undefined,
    })),
    allocations: allocations.map(mapAllocation),
    settings: settings
      ? {
          openingBalance: Number(settings.openingBalance),
          groupName: settings.groupName,
          mensalidadeDueDay: resolveMensalidadeDueDay(settings.mensalidadeDueDay),
        }
      : defaultSettings,
  };
}

function mapAudit(row: {
  origin: string;
  createdAt: Date;
  createdById: string | null;
  updatedAt: Date | null;
  updatedById: string | null;
}) {
  return {
    origin: (row.origin === 'manual' ? 'manual' : row.origin === 'sicredi' ? 'sicredi' : 'integration') as RecordOrigin,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdById ?? undefined,
    updatedAt: row.updatedAt?.toISOString(),
    updatedBy: row.updatedById ?? undefined,
  };
}

function mapMember(row: {
  id: string;
  name: string;
  email: string;
  phone: string;
  branch: string;
  role: string;
  monthlyFee: Prisma.Decimal;
  feeOverride: Prisma.Decimal | null;
  chiefChild: boolean;
  status: string;
  joinedAt: Date;
  clubeLtc: boolean;
  origin: string;
  createdAt: Date;
  createdById: string | null;
  updatedAt: Date | null;
  updatedById: string | null;
}): Member {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    branch: row.branch as Member['branch'],
    role: row.role as Member['role'],
    monthlyFee: Number(row.monthlyFee),
    feeOverride: row.feeOverride == null ? null : Number(row.feeOverride),
    chiefChild: row.chiefChild,
    status: row.status as Member['status'],
    joinedAt: dateOnly(row.joinedAt),
    clubeLtc: row.clubeLtc,
    ...mapAudit(row),
  };
}

function mapSibling(row: {
  id: string;
  memberId: string;
  siblingId: string;
  createdAt: Date;
  createdById: string | null;
}) {
  return {
    id: row.id,
    memberId: row.memberId,
    siblingId: row.siblingId,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdById ?? undefined,
  };
}

function mapGuardian(row: {
  id: string;
  memberId: string;
  name: string;
  relationship: string;
  phone: string;
  email: string;
  origin: string;
  createdAt: Date;
  createdById: string | null;
  updatedAt: Date | null;
  updatedById: string | null;
}): MemberGuardian {
  return {
    id: row.id,
    memberId: row.memberId,
    name: row.name,
    relationship: row.relationship ?? '',
    phone: row.phone ?? '',
    email: row.email ?? '',
    ...mapAudit(row),
  };
}

function mapAccount(row: {
  id: string;
  memberId: string;
  holderName: string;
  holderKind: string;
  relationship: string;
  pixKey: string;
  bank: string;
  agency: string;
  accountNumber: string;
  document: string;
  notes: string | null;
  isPrimary: boolean;
  active: boolean;
  origin: string;
  createdAt: Date;
  createdById: string | null;
  updatedAt: Date | null;
  updatedById: string | null;
}): MemberAccount {
  return {
    id: row.id,
    memberId: row.memberId,
    holderName: row.holderName,
    holderKind: row.holderKind as MemberAccount['holderKind'],
    relationship: row.relationship ?? '',
    pixKey: row.pixKey ?? '',
    bank: row.bank ?? '',
    agency: row.agency ?? '',
    accountNumber: row.accountNumber ?? '',
    document: row.document ?? '',
    notes: row.notes ?? undefined,
    isPrimary: row.isPrimary,
    active: row.active,
    ...mapAudit(row),
  };
}

function mapMovementType(row: {
  id: string;
  name: string;
  direction: string;
  audience: string;
  description: string;
  pixKey: string;
  branch: string;
  active: boolean;
  origin: string;
  createdAt: Date;
  createdById: string | null;
  updatedAt: Date | null;
  updatedById: string | null;
}): MovementType {
  return {
    id: row.id,
    name: row.name,
    direction: row.direction as MovementType['direction'],
    audience: (row.audience as MovementType['audience']) || 'general',
    description: row.description ?? '',
    pixKey: row.pixKey ?? '',
    branch: (row.branch as MovementType['branch']) || 'grupo',
    active: row.active,
    ...mapAudit(row),
  };
}

function mapFee(row: {
  id: string;
  name: string;
  amount: Prisma.Decimal;
  origin: string;
  createdAt: Date;
  createdById: string | null;
  updatedAt: Date | null;
  updatedById: string | null;
}): Fee {
  return {
    id: row.id,
    name: row.name,
    amount: Number(row.amount),
    ...mapAudit(row),
  };
}

function mapComposition(value: Prisma.JsonValue): FeeComposition {
  const raw = (value ?? {}) as Record<string, unknown>;
  const num = (key: string) => {
    const n = Number(raw[key]);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    group: num('group'),
    branch: num('branch'),
    snack: num('snack'),
    clubOnTime: num('clubOnTime'),
    clubLate: num('clubLate'),
    dilution: num('dilution'),
    lateFee: num('lateFee'),
    pendingSplit: raw.pendingSplit === true,
  };
}

function mapFeePeriod(row: {
  id: string;
  startMonth: string;
  endMonth: string | null;
  note: string;
  regular: Prisma.JsonValue;
  pioneer: Prisma.JsonValue;
  familyNonMember: Prisma.JsonValue | null;
  familyMember: Prisma.JsonValue | null;
  origin: string;
  createdAt: Date;
  createdById: string | null;
  updatedAt: Date | null;
  updatedById: string | null;
}): FeeSchedulePeriod {
  return {
    id: row.id,
    startMonth: row.startMonth,
    endMonth: row.endMonth,
    note: row.note ?? '',
    regular: mapComposition(row.regular),
    pioneer: mapComposition(row.pioneer),
    familyNonMember: row.familyNonMember == null ? null : mapComposition(row.familyNonMember),
    familyMember: row.familyMember == null ? null : mapComposition(row.familyMember),
    ...mapAudit(row),
  };
}

function mapArrears(row: {
  id: string;
  memberId: string;
  originalAmount: Prisma.Decimal;
  balance: Prisma.Decimal;
  installmentAmount: Prisma.Decimal;
  totalCount: number;
  remainingCount: number;
  startYearMonth: string;
  chargeMode: string;
  note: string;
  status: string;
  origin: string;
  createdAt: Date;
  createdById: string | null;
  updatedAt: Date | null;
  updatedById: string | null;
}): MemberArrears {
  return {
    id: row.id,
    memberId: row.memberId,
    originalAmount: Number(row.originalAmount),
    balance: Number(row.balance),
    installmentAmount: Number(row.installmentAmount),
    totalCount: row.totalCount,
    remainingCount: row.remainingCount,
    startYearMonth: row.startYearMonth,
    chargeMode: row.chargeMode === 'separate' ? 'separate' : 'embed',
    note: row.note ?? '',
    status: row.status === 'settled' ? 'settled' : row.status === 'cancelled' ? 'cancelled' : 'active',
    ...mapAudit(row),
  };
}

function mapAllocation(row: {
  transactionId: string;
  memberId: string;
  periodStart: string;
  source: string;
  memberBranch: string;
  clubeLtc: boolean;
  late: boolean;
  clubFeeIncluded: boolean;
  groupShare: Prisma.Decimal;
  branchShare: Prisma.Decimal;
  snackShare: Prisma.Decimal;
  clubShare: Prisma.Decimal;
  dilution: Prisma.Decimal;
  lateFee: Prisma.Decimal;
  arrears: Prisma.Decimal;
  expected: Prisma.Decimal;
  received: Prisma.Decimal;
  difference: Prisma.Decimal;
  pendingSplit: boolean;
  basis: string;
  computedAt: Date;
}): MensalidadeAllocation {
  return {
    transactionId: row.transactionId,
    memberId: row.memberId,
    periodStart: row.periodStart,
    source: row.source as MensalidadeAllocation['source'],
    memberBranch: row.memberBranch as MensalidadeAllocation['memberBranch'],
    clubeLtc: row.clubeLtc,
    late: row.late,
    clubFeeIncluded: row.clubFeeIncluded,
    group: Number(row.groupShare),
    branch: Number(row.branchShare),
    snack: Number(row.snackShare),
    club: Number(row.clubShare),
    dilution: Number(row.dilution),
    lateFee: Number(row.lateFee),
    arrears: Number(row.arrears),
    expected: Number(row.expected),
    received: Number(row.received),
    difference: Number(row.difference),
    pendingSplit: row.pendingSplit,
    basis: row.basis,
    computedAt: row.computedAt.toISOString(),
  };
}

function mapTransaction(row: {
  id: string;
  date: Date;
  type: string;
  nature: string;
  movementTypeId: string;
  description: string;
  amount: Prisma.Decimal;
  branch: string;
  method: string;
  paymentStatus: string;
  paidAt: Date | null;
  memberId: string | null;
  memberAccountId: string | null;
  memberGuardianId: string | null;
  projectId: string | null;
  notes: string | null;
  notaKey: string | null;
  notaFileName: string | null;
  notaContentType: string | null;
  externalId: string | null;
  clubFeeIncluded: boolean | null;
  splitGroupId: string | null;
  splitTotal: Prisma.Decimal | null;
  splitIndex: number | null;
  splitCount: number | null;
  arrearsId: string | null;
  arrearsYearMonth: string | null;
  origin: string;
  importSource: string | null;
  sourceDate: Date | null;
  sourceDescription: string | null;
  sourceAmount: Prisma.Decimal | null;
  createdAt: Date;
  createdById: string | null;
  updatedAt: Date | null;
  updatedById: string | null;
}): Transaction {
  return {
    id: row.id,
    date: dateOnly(row.date),
    type: row.type as Transaction['type'],
    nature: row.nature as Transaction['nature'],
    movementTypeId: row.movementTypeId,
    description: row.description,
    amount: Number(row.amount),
    branch: row.branch as Transaction['branch'],
    method: row.method as Transaction['method'],
    paymentStatus: row.paymentStatus === 'pending' ? 'pending' : 'paid',
    paidAt: row.paidAt ? dateOnly(row.paidAt) : undefined,
    memberId: row.memberId ?? undefined,
    memberAccountId: row.memberAccountId ?? undefined,
    memberGuardianId: row.memberGuardianId ?? undefined,
    projectId: row.projectId ?? undefined,
    notes: row.notes ?? undefined,
    notaKey: row.notaKey ?? undefined,
    notaFileName: row.notaFileName ?? undefined,
    notaContentType: row.notaContentType ?? undefined,
    externalId: row.externalId ?? undefined,
    clubFeeIncluded: row.clubFeeIncluded ?? undefined,
    splitGroupId: row.splitGroupId ?? undefined,
    splitTotal: row.splitTotal != null ? Number(row.splitTotal) : undefined,
    splitIndex: row.splitIndex ?? undefined,
    splitCount: row.splitCount ?? undefined,
    arrearsId: row.arrearsId ?? undefined,
    arrearsYearMonth: row.arrearsYearMonth ?? undefined,
    importSource:
      row.importSource === 'csv' || row.importSource === 'pdf' || row.importSource === 'sicredi'
        ? row.importSource
        : undefined,
    sourceDate: row.sourceDate ? dateOnly(row.sourceDate) : undefined,
    sourceDescription: row.sourceDescription ?? undefined,
    sourceAmount: row.sourceAmount != null ? Number(row.sourceAmount) : undefined,
    ...mapAudit(row),
  };
}
