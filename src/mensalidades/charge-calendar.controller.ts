import { Body, Controller, Get, Put, Query } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../shared/auth/current-user.decorator';
import { Roles } from '../shared/auth/roles.decorator';
import type { AuthPayload } from '../shared/auth/token';
import { ApiAuth } from '../shared/swagger/api-auth.decorator';
import { ChargeCalendarService } from './charge-calendar.service';

const changeSchema = {
  schema: {
    type: 'object',
    required: ['yearMonth', 'enabled'],
    properties: {
      yearMonth: { type: 'string', example: '2026-12' },
      enabled: { type: 'boolean', example: true },
      reason: { type: 'string', example: 'Aprovado em reunião da diretoria' },
    },
  },
};

@ApiTags('Mensalidades')
@ApiAuth()
@Controller('api/charge-months')
export class ChargeCalendarController {
  constructor(private readonly calendar: ChargeCalendarService) {}

  @Get()
  @ApiOperation({
    summary: 'Meses de cobrança do ano',
    description: 'Por padrão, março a novembro. Traz o que já existe de mensalidade paga e em aberto em cada mês.',
  })
  @ApiQuery({ name: 'year', required: false, example: 2026 })
  list(@Query('year') year?: string) {
    return this.calendar.list(year);
  }

  @Get('preview')
  @Roles('admin')
  @ApiOperation({ summary: 'Prévia de habilitar ou desabilitar um mês', description: 'Não grava nada.' })
  @ApiQuery({ name: 'yearMonth', example: '2026-12' })
  @ApiQuery({ name: 'enabled', enum: ['true', 'false'] })
  preview(@Query('yearMonth') yearMonth?: string, @Query('enabled') enabled?: string) {
    return this.calendar.preview(yearMonth, enabled);
  }

  @Put()
  @Roles('admin')
  @ApiOperation({
    summary: 'Habilitar ou desabilitar a mensalidade de um mês',
    description:
      'Habilitar cria as cobranças do mês (se o ano já foi gerado). Desabilitar manda as cobranças em aberto para a lixeira; pagas não mudam.',
  })
  @ApiBody(changeSchema)
  change(@Body() body: unknown, @CurrentUser() auth: AuthPayload) {
    return this.calendar.change(body, auth.userId);
  }
}
