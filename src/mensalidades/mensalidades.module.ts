import { Module } from '@nestjs/common';
import { ChargeCalendarController } from './charge-calendar.controller';
import { ChargeCalendarService } from './charge-calendar.service';
import { FeeScheduleController } from './fee-schedule.controller';
import { FeeScheduleService } from './fee-schedule.service';
import { MensalidadesController } from './mensalidades.controller';
import { MensalidadesService } from './mensalidades.service';

@Module({
  controllers: [MensalidadesController, FeeScheduleController, ChargeCalendarController],
  providers: [MensalidadesService, FeeScheduleService, ChargeCalendarService],
})
export class MensalidadesModule {}
