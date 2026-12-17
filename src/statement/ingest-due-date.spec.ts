import type { DatabaseShape, Transaction } from '../shared/types';
import { ingestTransactions, type IngestRow } from './ingest';
import { syncMensalidades } from '../mensalidades/mensalidades';

const DUE = '2026-06-10';
const PIX = 'RECEBIMENTO PIX HELENA PRATES SOUZA';

function makeDb(): DatabaseShape {
  const db: DatabaseShape = {
    members: [
      {
        id: 'a',
        name: 'Helena Prates Souza',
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
      },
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
  return db;
}

const charge = (db: DatabaseShape): Transaction => db.transactions.find((tx) => tx.date === DUE)!;

function row(db: DatabaseShape, partial: Partial<IngestRow> = {}): IngestRow {
  return {
    date: DUE,
    type: 'income',
    nature: 'fixed',
    movementTypeId: charge(db).movementTypeId,
    description: PIX,
    amount: 75,
    branch: 'escoteiro',
    method: 'pix',
    memberId: 'a',
    ...partial,
  };
}

describe('Pix pago no dia do vencimento', () => {
  it.each([
    ['Pix do Sicredi (com id)', 'E-1'],
    ['extrato em arquivo (sem id)', undefined],
  ])('%s: dá baixa na mensalidade e reimportar não repete', (_label, externalId) => {
    const db = makeDb();
    const total = db.transactions.length;
    const { id } = charge(db);
    const result = ingestTransactions(db, [row(db, { externalId })], 'u');
    expect(result).toEqual(expect.objectContaining({ paid: [id], created: [], skipped: [] }));
    expect(charge(db)).toEqual(expect.objectContaining({ paymentStatus: 'paid', paidAt: DUE, sourceDate: DUE }));

    const again = ingestTransactions(db, [row(db, { externalId })], 'u');
    expect(again.paid).toEqual([]);
    expect(again.skipped).toHaveLength(1);
    expect(db.transactions).toHaveLength(total);
  });

  it('sem associado reconhecido: o crédito entra no caixa em vez de sumir', () => {
    const db = makeDb();
    db.movementTypes.push({ ...db.movementTypes[0], id: 'ident', name: 'A identificar', direction: 'both' });
    const result = ingestTransactions(db, [row(db, { memberId: undefined, movementTypeId: 'ident' })], 'u');
    expect(result.unidentified).toHaveLength(1);
    expect(charge(db).paymentStatus).toBe('pending');
  });

  it('pagamento já importado e reaberto à mão continua reconhecido como o mesmo Pix', () => {
    const db = makeDb();
    ingestTransactions(db, [row(db)], 'u');
    charge(db).paymentStatus = 'pending';
    const again = ingestTransactions(db, [row(db)], 'u');
    expect(again.created).toEqual([]);
    expect(again.skipped).toHaveLength(1);
  });
});
