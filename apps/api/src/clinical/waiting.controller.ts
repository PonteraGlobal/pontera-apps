import { Controller, ForbiddenException, Get, Inject, NotFoundException, Param, ParseUUIDPipe } from '@nestjs/common';
import { PLACEHOLDER_RED_FLAGS } from '@pontera/shared';
import { CRYPTO, DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { FieldCrypto } from '../common/crypto';
import { AuditService } from '../audit/audit.service';
import { CurrentPrincipal, GrantedScopes, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';

const label = (ids: string[]) => ids.map((id) => PLACEHOLDER_RED_FLAGS.rules.find((r) => r.id === id)?.label ?? id);
function requireClinical(scopes: string[]) {
  if (!scopes.some((s) => s === 'assigned' || s === 'governance')) throw new ForbiddenException('clinical staff only');
}

/** Intakes nobody has picked up yet. The list carries no personal data; the complaint is read one at a time and audited. */
@Controller('api/v1/clinical/waiting')
export class WaitingController {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CRYPTO) private readonly crypto: FieldCrypto, private readonly audit: AuditService) {}

  @Get() @RequirePermission('intake', 'read')
  async list(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[]) {
    requireClinical(scopes);
    const r = await this.db.tx((c) => c.query<{ id: string; status: string; created_at: string; red_flag_rule_ids: string[]; priority: string; triaged: boolean; has_note: boolean; assigned_to_me: boolean | null }>('SELECT * FROM waiting_intakes(50)'), { userId: p.userId });
    return { items: r.rows.map((x) => ({ id: x.id, status: x.status, createdAt: x.created_at, redFlag: x.red_flag_rule_ids.length > 0, labels: label(x.red_flag_rule_ids), priority: x.priority, triaged: x.triaged, hasNote: x.has_note, assignedToMe: !!x.assigned_to_me })) };
  }

  @Get(':id') @RequirePermission('intake', 'read')
  async detail(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[], @Param('id', ParseUUIDPipe) id: string) {
    requireClinical(scopes);
    return this.db.tx(async (c) => {
      const row = (await c.query<{ complaint_enc: Buffer; member_user_id: string; created_at: string; red_flag_rule_ids: string[] }>(
        'SELECT complaint_enc, member_user_id, created_at, red_flag_rule_ids FROM intakes WHERE id=$1', [id])).rows[0];
      if (!row) throw new NotFoundException();
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: 'intake.read', resourceType: 'intake', resourceId: id, outcome: 'success', retentionClass: 'clinical_access' }, c);
      const noteEnc = (await c.query<{ n: Buffer | null }>('SELECT triage_note_for($1) AS n', [id])).rows[0]?.n;
      const dep = (await c.query<{ dependant_id: string; full_name_enc: Buffer; born_on_enc: Buffer; relationship: string }>('SELECT * FROM patient_of_intake($1)', [id])).rows[0];
      const patient = dep ? { forDependant: true, name: this.crypto.decrypt(dep.full_name_enc, `dependant:${dep.dependant_id}:name`), relationship: dep.relationship,
        ageYears: Math.floor((Date.now() - Date.parse(this.crypto.decrypt(dep.born_on_enc, `dependant:${dep.dependant_id}:born`))) / 31_557_600_000) } : { forDependant: false };
      return { id, patient, createdAt: row.created_at, labels: label(row.red_flag_rule_ids), redFlag: row.red_flag_rule_ids.length > 0, complaint: this.crypto.decrypt(row.complaint_enc, `intake:${row.member_user_id}`),
        triageNote: noteEnc ? this.crypto.decrypt(noteEnc, `triage:${id}`) : null };
    }, { userId: p.userId });
  }
}
