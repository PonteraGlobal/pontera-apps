import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { Public } from '../rbac/rbac';
import { NotificationService } from '../notify/notification.service';

@Controller('health')
export class HealthController {
  constructor(@Inject(DB) private readonly db: Db, private readonly notifications: NotificationService) {}

  @Public() @Get('live')
  live() { return { status: 'ok' }; }

  @Public() @Get('ready')
  async ready() {
    // paging: 'not_live' means alerts are recorded but no real person is reached (F-45/F-47). Never hidden.
    try { await this.db.query('SELECT 1'); return { status: 'ready', paging: this.notifications.anyLive ? 'live' : 'not_live' }; }
    catch { throw new ServiceUnavailableException({ status: 'database_unavailable' }); }
  }
}
