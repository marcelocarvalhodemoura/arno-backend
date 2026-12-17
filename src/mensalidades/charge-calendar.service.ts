import { HttpStatus, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { fail, parseDto } from '../shared/http/api';
import { errorMessage } from '../shared/http/errors';
import { loadDb, mutate } from '../shared/persistence/finance-store';
import { listChargeMonths, previewChargeMonth, setChargeMonth } from './charge-calendar';

const changeBody = z.object({
  yearMonth: z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/),
  enabled: z.boolean(),
  reason: z.string().max(200).optional().default(''),
});

@Injectable()
export class ChargeCalendarService {
  async list(yearQuery?: string) {
    const year = Number(yearQuery ?? new Date().getFullYear());
    if (!Number.isInteger(year) || year < 2000 || year > 2099) fail('Informe um ano válido', HttpStatus.BAD_REQUEST);
    return listChargeMonths(await loadDb(), year);
  }

  async preview(yearMonth?: string, enabled?: string) {
    const flag = enabled === 'true' ? true : enabled === 'false' ? false : undefined;
    const data = parseDto(changeBody, { yearMonth, enabled: flag }, 'Informe o mês (AAAA-MM) e se ele é cobrado');
    const db = await loadDb();
    try {
      return previewChargeMonth(db, data);
    } catch (error) {
      fail(errorMessage(error, 'Não foi possível calcular a mudança'), HttpStatus.BAD_REQUEST);
    }
  }

  async change(body: unknown, userId: string) {
    const data = parseDto(changeBody, body, 'Informe o mês (AAAA-MM) e se ele é cobrado');
    try {
      return await mutate((db) => setChargeMonth(db, data, userId));
    } catch (error) {
      fail(errorMessage(error, 'Não foi possível alterar o mês'), HttpStatus.BAD_REQUEST);
    }
  }
}
