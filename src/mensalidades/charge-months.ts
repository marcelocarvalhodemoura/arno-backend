import type { ChargeMonth, DatabaseShape } from '../shared/types';

/** Meses cobrados por padrão (março a novembro). Dezembro, janeiro e fevereiro só se forem habilitados. */
export const DEFAULT_CHARGE_MONTHS = [3, 4, 5, 6, 7, 8, 9, 10, 11];

export type ChargeCalendar = Pick<DatabaseShape, 'chargeMonths'>;

export function isDefaultChargeMonth(yearMonth: string): boolean {
  return DEFAULT_CHARGE_MONTHS.includes(Number(yearMonth.slice(5, 7)));
}

export function chargeMonthOverride(db: ChargeCalendar, yearMonth: string): ChargeMonth | undefined {
  return db.chargeMonths?.find((item) => item.yearMonth === yearMonth);
}

/** A mensalidade é cobrada neste mês (AAAA-MM)? Vale a escolha da tesouraria; sem escolha, o padrão. */
export function isChargeMonth(db: ChargeCalendar, yearMonth: string): boolean {
  return chargeMonthOverride(db, yearMonth)?.enabled ?? isDefaultChargeMonth(yearMonth);
}

/** Meses (1–12) cobrados no ano, em ordem. */
export function chargeMonthsOf(db: ChargeCalendar, year: number): number[] {
  const months: number[] = [];
  for (let month = 1; month <= 12; month += 1) {
    if (isChargeMonth(db, `${year}-${String(month).padStart(2, '0')}`)) months.push(month);
  }
  return months;
}
