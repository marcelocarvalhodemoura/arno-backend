import { createArrearsPlan } from '../arrears/arrears';
import type { DatabaseShape, Member } from '../shared/types';
import { listChargeMonths, previewChargeMonth, setChargeMonth } from './charge-calendar';
import {
  buildMensalidadeReport,
  listOpenMensalidades,
  previewAllocateMensalidades,
  previewGenerateMensalidades,
  settleMensalidade,
  syncMensalidades,
} from './mensalidades';

function member(id: string, partial: Partial<Member> = {}): Member {
  return {
    id,
    name: `Jovem ${id}`,
    email: '',
    phone: '',
    branch: 'escoteiro',
    role: 'jovem',
    monthlyFee: 75,
    status: 'active',
    clubeLtc: true,
    joinedAt: '2025-03-01',
    origin: 'manual',
    createdAt: '2025-03-01T00:00:00.000Z',
    ...partial,
  };
}

function makeDb(members: Member[]): DatabaseShape {
  return {
    members,
    memberGuardians: [],
    memberSiblings: [],
    memberAccounts: [],
    movementTypes: [],
    fees: [],
    projects: [],
    transactions: [],
    settings: { openingBalance: 0, groupName: 'Arno' },
  };
}

const TODAY = '2026-07-01';
const monthsOf = (db: DatabaseShape, memberId: string) =>
  db.transactions
    .filter((tx) => tx.memberId === memberId)
    .map((tx) => tx.date.slice(0, 7))
    .sort();

describe('calendário de cobrança', () => {
  it('cobra de março a novembro quando nada foi configurado', () => {
    const list = listChargeMonths(makeDb([member('a')]), 2026, TODAY);
    expect(list.months.filter((item) => item.enabled).map((item) => item.month)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('habilitar dezembro cria a cobrança só daquele mês e só para os ativos', () => {
    const db = makeDb([member('a'), member('b', { status: 'inactive' })]);
    syncMensalidades(db, 2026, 'u', TODAY);
    const result = setChargeMonth(db, { yearMonth: '2026-12', enabled: true, reason: 'Diretoria' }, 'u', TODAY);
    expect(result).toEqual(expect.objectContaining({ createdCount: 1, createdAmount: 75, trashedCount: 0 }));
    expect(monthsOf(db, 'a')).toHaveLength(10);
    expect(monthsOf(db, 'a')).toContain('2026-12');
    expect(monthsOf(db, 'b')).toEqual([]);
    // Abrir a grade de novo não apaga nem duplica, e o mês aparece na grade e nas cobranças em aberto.
    expect(syncMensalidades(db, 2026, 'u', TODAY)).toBe(0);
    expect(buildMensalidadeReport(db, 2026, TODAY).months).toContain(12);
    expect(listOpenMensalidades(db, 'a', TODAY).map((item) => item.month)).toContain(12);
    expect(buildMensalidadeReport(db, 2027, TODAY).months).not.toContain(12);
  });

  it('habilitar janeiro cobra quem já era do grupo e não quem entrou depois', () => {
    const db = makeDb([member('a'), member('b', { joinedAt: '2027-02-10' })]);
    const result = setChargeMonth(db, { yearMonth: '2027-01', enabled: true }, 'u', TODAY);
    expect(result).toEqual(expect.objectContaining({ generated: false, createdCount: 0 }));
    expect(previewGenerateMensalidades(db, 2027, TODAY)).toBe(19);
    syncMensalidades(db, 2027, 'u', TODAY);
    expect(monthsOf(db, 'a')[0]).toBe('2027-01');
    expect(monthsOf(db, 'b')[0]).toBe('2027-03');
  });

  it('desabilitar manda as abertas para a lixeira e mantém a paga visível na grade', () => {
    const db = makeDb([member('a'), member('b')]);
    syncMensalidades(db, 2026, 'u', TODAY);
    const paid = db.transactions.find((tx) => tx.memberId === 'a' && tx.date.startsWith('2026-08'))!;
    settleMensalidade(db, { transactionId: paid.id, timing: 'on_time', paidAt: '2026-06-30' }, 'u', TODAY);

    const input = { yearMonth: '2026-08', enabled: false };
    const before = JSON.stringify(db);
    const preview = previewChargeMonth(db, input, TODAY);
    expect(JSON.stringify(db)).toBe(before);
    expect(setChargeMonth(db, input, 'u', TODAY)).toEqual(preview);
    expect(preview).toEqual(expect.objectContaining({ trashedCount: 1, trashedAmount: 75, paidCount: 1 }));

    expect(db.trash).toHaveLength(1);
    expect(monthsOf(db, 'b')).not.toContain('2026-08');
    expect(syncMensalidades(db, 2026, 'u', TODAY)).toBe(0);
    const report = buildMensalidadeReport(db, 2026, TODAY);
    const august = (id: string) =>
      report.rows.find((row) => row.memberId === id)?.cells.find((cell) => cell.month === 8)?.status;
    expect([august('a'), august('b')]).toEqual(['paid', 'none']);
    expect(() =>
      previewAllocateMensalidades(db, { memberId: 'b', timing: 'on_time', yearMonths: ['2026-07', '2026-08'] }),
    ).toThrow('Não há cobrança de mensalidade em agosto 2026');

    expect(setChargeMonth(db, { yearMonth: '2026-08', enabled: true }, 'u', TODAY).createdCount).toBe(1);
    expect(db.chargeMonths).toHaveLength(1);
  });

  it('a parcela do acordo embutido passa para o próximo mês cobrado', () => {
    const db = makeDb([member('a')]);
    syncMensalidades(db, 2026, 'u', TODAY);
    createArrearsPlan(
      db,
      { memberId: 'a', amount: 60, installments: 2, startYearMonth: '2026-08', chargeMode: 'embed' },
      'u',
    );
    const installments = () =>
      buildMensalidadeReport(db, 2026, TODAY)
        .rows[0].cells.filter((cell) => cell.arrearsInstallment)
        .map((cell) => cell.month);
    const arrearsTxs = () =>
      db.transactions
        .filter((tx) => tx.arrearsYearMonth)
        .map((tx) => tx.arrearsYearMonth)
        .sort();
    expect(installments()).toEqual([8, 9]);
    expect(arrearsTxs()).toEqual(['2026-08', '2026-09']);

    const result = setChargeMonth(db, { yearMonth: '2026-08', enabled: false }, 'u', TODAY);
    expect(result).toEqual(expect.objectContaining({ trashedCount: 1, trashedAmount: 75, movedInstallments: 1 }));
    expect(installments()).toEqual([9, 10]);
    expect(arrearsTxs()).toEqual(['2026-09', '2026-10']);
    expect(db.transactions.some((tx) => tx.date.startsWith('2026-08'))).toBe(false);
    expect(db.memberArrears?.[0].balance).toBe(60);
  });

  it('desabilitar um mês com parcela já paga não desloca as parcelas seguintes', () => {
    const db = makeDb([member('a')]);
    syncMensalidades(db, 2026, 'u', TODAY);
    createArrearsPlan(
      db,
      { memberId: 'a', amount: 90, installments: 3, startYearMonth: '2026-07', chargeMode: 'embed' },
      'u',
    );
    const july = db.transactions.find((tx) => tx.date.startsWith('2026-07') && !tx.arrearsYearMonth)!;
    settleMensalidade(db, { transactionId: july.id, timing: 'on_time', paidAt: TODAY }, 'u', TODAY);
    setChargeMonth(db, { yearMonth: '2026-07', enabled: false }, 'u', TODAY);
    const due = buildMensalidadeReport(db, 2026, TODAY).rows[0].cells.filter((cell) => cell.arrearsInstallment);
    expect(due.map((cell) => cell.month)).toEqual([8, 9]);
  });

  it('avisa quando o mês habilitado já nasce vencido', () => {
    const db = makeDb([member('a')]);
    syncMensalidades(db, 2026, 'u', '2026-12-05');
    const input = { yearMonth: '2026-12', enabled: true };
    expect(previewChargeMonth(db, input, '2026-12-10').createdOverdue).toBe(false);
    expect(previewChargeMonth(db, input, '2026-12-15').createdOverdue).toBe(true);
  });

  it('recusa mês extra que já passou, mês inválido e mudança que não muda nada', () => {
    const db = makeDb([member('a')]);
    expect(() => setChargeMonth(db, { yearMonth: '2026-02', enabled: true }, 'u', TODAY)).toThrow('já passou');
    expect(() => setChargeMonth(db, { yearMonth: '2026-13', enabled: true }, 'u', TODAY)).toThrow('Mês inválido');
    expect(() => setChargeMonth(db, { yearMonth: '2026-05', enabled: true }, 'u', TODAY)).toThrow('já está habilitada');
    expect(setChargeMonth(db, { yearMonth: '2026-07', enabled: false }, 'u', TODAY).enabled).toBe(false);
  });
});
