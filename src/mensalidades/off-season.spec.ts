import type { DatabaseShape, Member, Transaction } from '../shared/types';
import { ensureIdentifyType, ingestTransactions } from '../statement/ingest';
import { setChargeMonth } from './charge-calendar';
import { isMensalidadeYearGenerated, settleMensalidade, syncMensalidades } from './mensalidades';
import { confirmReconciliation, reconciliationSuggestions } from './reconciliation';

const TODAY = '2026-12-16';

function makeDb(partial: Partial<Member> = {}): DatabaseShape {
  const base = {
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
  } as const;
  const db: DatabaseShape = {
    members: [
      { ...base, id: 'a', name: 'Helena Prates Souza', ...partial },
      { ...base, id: 'b', name: 'Bruno Teixeira Lima' },
    ],
    memberGuardians: [],
    memberSiblings: [],
    memberAccounts: [],
    movementTypes: [],
    fees: [],
    projects: [],
    transactions: [],
    settings: { openingBalance: 0, groupName: 'Arno' },
  };
  syncMensalidades(db, 2026, 'u', '2026-03-01');
  ensureIdentifyType(db, 'u');
  return db;
}

const of = (db: DatabaseShape, memberId: string, ym: string) =>
  db.transactions.filter((tx) => tx.memberId === memberId && tx.date.startsWith(ym));

function payAll(db: DatabaseShape, memberId: string, except: string[] = []) {
  for (const tx of db.transactions.filter((item) => item.memberId === memberId && item.paymentStatus === 'pending')) {
    if (except.includes(tx.date.slice(0, 7))) continue;
    settleMensalidade(db, { transactionId: tx.id, timing: 'on_time', paidAt: tx.date }, 'u', tx.date);
  }
}

function pay(db: DatabaseShape, amount: number, date = '2026-12-10', externalId = `E-${date}-${amount}`) {
  const movementTypeId = db.movementTypes.find((item) => item.name === 'Mensalidade')!.id;
  return ingestTransactions(
    db,
    [
      {
        date,
        type: 'income',
        nature: 'fixed',
        movementTypeId,
        description: 'RECEBIMENTO PIX HELENA PRATES SOUZA',
        amount,
        branch: 'escoteiro',
        method: 'pix',
        memberId: 'a',
        externalId,
      },
    ],
    'u',
  );
}

describe('pagamento em mês sem cobrança', () => {
  it.each(['2026-12-10', '2027-01-10', '2027-02-10'])('em dia: o pagamento de %s quita março de 2027', (date) => {
    const db = makeDb();
    payAll(db, 'a');
    expect(pay(db, 75, date)).toEqual(expect.objectContaining({ created: [], unidentified: [] }));
    const march = of(db, 'a', '2027-03');
    expect(march).toHaveLength(1);
    expect(march[0]).toEqual(expect.objectContaining({ paymentStatus: 'paid', paidAt: date, amount: 75 }));
    expect(of(db, 'a', date.slice(0, 7))).toHaveLength(0);
  });

  it('não dá o ano seguinte como gerado, e gerar depois não cobra março de novo', () => {
    const db = makeDb();
    payAll(db, 'a');
    pay(db, 75);
    expect(isMensalidadeYearGenerated(db, 2027)).toBe(false);
    syncMensalidades(db, 2027, 'u', TODAY);
    expect(isMensalidadeYearGenerated(db, 2027)).toBe(true);
    expect(of(db, 'a', '2027-03')).toHaveLength(1);
    expect(of(db, 'b', '2027-03')).toHaveLength(1);
  });

  it('quita o atrasado mais antigo antes de março', () => {
    const db = makeDb();
    payAll(db, 'a', ['2026-10', '2026-11']);
    pay(db, 75);
    expect(of(db, 'a', '2026-10')[0].paymentStatus).toBe('paid');
    expect(of(db, 'a', '2026-11')[0].paymentStatus).toBe('pending');
    expect(of(db, 'a', '2027-03')).toHaveLength(0);
  });

  it.each([[[] as string[]], [['2026-11']]])('valor diferente vai para conferência (em aberto: %j)', (open) => {
    const db = makeDb();
    payAll(db, 'a', open);
    const result = pay(db, 74);
    expect(result.paid).toEqual([]);
    expect(result.unidentified).toHaveLength(1);
    expect(db.transactions.find((tx) => tx.id === result.unidentified[0])?.notes).toContain('Conferir:');
    expect(of(db, 'a', '2027-03')).toHaveLength(0);
    // Reimportar não duplica.
    expect(pay(db, 74).created).toEqual([]);
  });

  it('segundo pagamento com março já pago vai para conferência', () => {
    const db = makeDb();
    payAll(db, 'a');
    pay(db, 75);
    expect(pay(db, 75, '2027-01-10').unidentified).toHaveLength(1);
    expect(of(db, 'a', '2027-03')).toHaveLength(1);
  });

  it('não cria março para quem está inativo', () => {
    const db = makeDb();
    payAll(db, 'a');
    db.members[0].status = 'inactive';
    expect(pay(db, 75).unidentified).toHaveLength(1);
  });

  it('dezembro habilitado em Meses de cobrança segue a regra normal', () => {
    const db = makeDb();
    payAll(db, 'a');
    setChargeMonth(db, { yearMonth: '2026-12', enabled: true }, 'u', '2026-12-01');
    pay(db, 75, '2026-12-08');
    expect(of(db, 'a', '2026-12')[0].paymentStatus).toBe('paid');
    expect(of(db, 'a', '2027-03')).toHaveLength(0);
  });

  it('cobrança avulsa lançada à mão em janeiro é quitada pelo Pix de janeiro', () => {
    const db = makeDb();
    payAll(db, 'a');
    const january = { ...of(db, 'a', '2026-11')[0], id: 'jan', date: '2027-01-20', paymentStatus: 'pending' as const };
    delete january.paidAt;
    db.transactions.push(january);
    expect(pay(db, 75, '2027-01-10').paid).toEqual(['jan']);
    expect(of(db, 'a', '2027-03')).toHaveLength(0);
  });

  it('crédito sem tipo: sugere março sem gravar e cria a cobrança só ao confirmar', () => {
    const db = makeDb();
    payAll(db, 'a');
    const credit: Transaction = {
      id: 'c',
      date: '2026-12-10',
      paidAt: '2026-12-10',
      type: 'income',
      nature: 'variable',
      movementTypeId: db.movementTypes.find((item) => item.name === 'A identificar')!.id,
      description: 'RECEBIMENTO PIX HELENA PRATES SOUZA',
      amount: 75,
      branch: 'grupo',
      method: 'pix',
      paymentStatus: 'paid',
      origin: 'integration',
      createdAt: '2026-12-10T00:00:00.000Z',
    };
    db.transactions.push(credit);
    const [item] = reconciliationSuggestions(db, { from: '2026-12-01', to: '2026-12-31' }, new Set(), TODAY);
    expect(item.suggestion?.yearMonth).toBe('2027-03');
    expect(of(db, 'a', '2027-03')).toHaveLength(0);
    confirmReconciliation(db, 'c', item.suggestion!.pendingId, 'u');
    expect(of(db, 'a', '2027-03')).toEqual([expect.objectContaining({ id: 'c', paymentStatus: 'paid' })]);
  });
});
