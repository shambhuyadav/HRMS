// Late punches on payroll-locked days (BR-037 "Late punches enter approved open-period amendment processing; locked historical
// results are not silently rewritten"; BR-047; FR-022 "payroll-lock dependencies"; migration 0341).
//
// Decided under owner delegation, 6 Nov 2026 (gap fixes of 29 Nov 2026, docs/03 I-96 item 2). A day a frozen payroll record used is
// final: processing skips it (SKIPPED_LOCKED, service.ts) and an amendment is refused (PAYROLL_LOCKED). A punch of that day's capture
// window stored after the record froze is a late punch: the payroll that used the day never saw it. When processing skips the day it
// queues each such punch, once, for HR. A holder of the attendance amendment duty sees the queue over their row scope and resolves
// each entry in the open period with a reason saying how it was handled there; nothing here changes the locked day or values pay.
// A punch stored before the freeze is not late: the payroll used the day as processed then.
import { writeAudit } from '../../audit/audit.js';
import type { Queryable } from '../../db/queryable.js';
import { HttpError, notFound, stale } from '../../http/errors.js';
import { reassertAccess } from '../../http/guard.js';
import { type AccessGrant, assertNotOwnRecord, canAccessEmployee, employeeScopePredicate, SqlParams } from '../access/authorize.js';

/**
 * Queues the late punches of one locked day of one employee, found by processing job `jobId`: the punches of the day's capture window
 * (the shift revision in force and its buffer, as evaluation reads them) stored after the freeze of the earliest frozen record that
 * used the day. A punch the same employee and time already holds under another key is a repeat (0114) and adds nothing new. Without a
 * shift no punch is read for the day, so none is late. A punch already queued is left as it is, so a rerun of the day adds nothing.
 */
export async function queueLatePunches(tx: Queryable, grant: AccessGrant, jobId: string, employeeId: string, day: string): Promise<void> {
  await tx.query(
    `with c as (select business_timezone as tz from company where id = $1),
          used as (select r.id, r.frozen_at from payroll_record r
                    where r.company_id = $1 and r.employee_id = $2 and r.eligible_from <= $3::date and r.eligible_to >= $3::date
                      and r.frozen_at is not null and r.calculation_status = 'CALCULATED' and $3::date <= hrms_business_date(r.company_id, r.frozen_at)
                    order by r.frozen_at, r.id limit 1),
          sa as (select a.shift_id as id, f.* from shift_assignment a cross join lateral hrms_shift_in_force(a.company_id, a.shift_id, $3::date) f
                  where a.company_id = $1 and a.employee_id = $2 and a.effective_from <= $3::date and (a.effective_to is null or a.effective_to > $3::date)),
          capture as (select (($3::date + sa.in_time) at time zone c.tz) - make_interval(mins => b.buffer) as from_at,
                             (($3::date + sa.in_time) at time zone c.tz) + make_interval(mins => sa.minutes + b.buffer) as to_at
                        from sa cross join c cross join lateral (select coalesce(hrms_shift_buffer($1, sa.id, sa.revision_id), 0) as buffer) b)
     insert into attendance_late_punch (company_id, employee_id, punch_id, work_date, payroll_record_id, bulk_job_id, state, created_by, updated_by)
     select p.company_id, p.employee_id, p.id, $3::date, used.id, $4, 'OPEN', $5, $5
       from used cross join capture
       join attendance_punch p on p.company_id = $1 and p.employee_id = $2 and p.occurred_at >= capture.from_at and p.occurred_at < capture.to_at
      where p.created_at > used.frozen_at and p.repeat_of_punch_id is null
     on conflict (company_id, punch_id) do nothing`,
    [grant.companyId, employeeId, day, jobId, grant.userId],
  );
}

/** Rows per page of the queue: the default and the most one page returns (technical bounds, not business rules). */
export const LATE_PUNCH_PAGE_DEFAULT = 25;
export const LATE_PUNCH_PAGE_MAX = 100;

export interface LatePunchQuery {
  state?: 'OPEN' | 'RESOLVED' | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
}

/**
 * The queue over the caller's row scope, oldest work date first: the punch as stored, the locked day and the payroll period of the
 * record that used it, and how each resolved entry was handled. Operational fields and the resolution reason HR wrote.
 */
export async function listLatePunches(db: Queryable, grant: AccessGrant, q: LatePunchQuery) {
  const page = Math.max(q.page ?? 1, 1);
  const pageSize = Math.min(Math.max(q.pageSize ?? LATE_PUNCH_PAGE_DEFAULT, 1), LATE_PUNCH_PAGE_MAX);
  const params = new SqlParams();
  const conditions = [employeeScopePredicate(grant, { company: 'l.company_id', employee: 'l.employee_id' }, params)];
  if (q.state) conditions.push(`l.state = ${params.add(q.state)}::text`);
  const where = conditions.join(' and ');
  const from = `from attendance_late_punch l
       join employee e on e.company_id = l.company_id and e.id = l.employee_id
       join attendance_punch p on p.company_id = l.company_id and p.id = l.punch_id
       join payroll_record r on r.company_id = l.company_id and r.id = l.payroll_record_id
       join payroll_run ru on ru.company_id = r.company_id and ru.id = r.run_id
       join payroll_period pp on pp.company_id = ru.company_id and pp.id = ru.period_id`;
  const total = Number((await db.query<{ n: string }>(`select count(*) as n ${from} where ${where}`, params.values)).rows[0]?.n ?? 0);
  const rows = await db.query(
    `select l.id, l.employee_id as "employeeId", e.employee_code as "employeeCode", e.display_name as "employeeName", to_char(l.work_date, 'YYYY-MM-DD') as "workDate",
            p.occurred_at as "occurredAt", p.direction, p.source_kind as "sourceKind", p.created_at as "storedAt", pp.period_code as "payrollPeriodCode", r.frozen_at as "frozenAt",
            l.state, l.resolution_reason as "resolutionReason", l.resolved_at as "resolvedAt", l.version
       ${from} where ${where}
      order by l.work_date, e.employee_code, p.occurred_at, l.id limit ${params.add(pageSize)}::int offset ${params.add((page - 1) * pageSize)}::int`,
    params.values,
  );
  return { items: rows.rows, total, page, pageSize };
}

/**
 * Resolves one queued late punch in the open period: by a holder of the amendment duty (re-resolved after the row lock), in row scope,
 * never on their own record (C4; DF02), under the version shown, with a reason saying how it was handled. The locked day stays as it is.
 */
export async function resolveLatePunch(tx: Queryable, grant: AccessGrant, id: string, input: { expectedVersion: number; reason: string }) {
  const row = (
    await tx.query<{ employee_id: string; state: string; version: number; work_date: string }>(
      `select employee_id, state, version, to_char(work_date, 'YYYY-MM-DD') as work_date from attendance_late_punch where company_id = $1 and id = $2 for update`,
      [grant.companyId, id],
    )
  ).rows[0];
  if (!row || !(await canAccessEmployee(tx, grant, row.employee_id))) throw notFound();
  await reassertAccess(tx, grant, 'attendance', 'amend', ['operational']);
  await assertNotOwnRecord(tx, grant, row.employee_id);
  if (row.version !== input.expectedVersion) stale();
  if (row.state !== 'OPEN') throw new HttpError(409, 'INVALID_STATE', 'This late punch has already been resolved');
  const reason = input.reason.trim();
  await tx.query(
    `update attendance_late_punch set state = 'RESOLVED', resolution_reason = $3, resolved_by = $4, resolved_at = now(), updated_by = $4 where company_id = $1 and id = $2`,
    [grant.companyId, id, reason, grant.userId],
  );
  await writeAudit(tx, {
    companyId: grant.companyId,
    resource: 'attendance_late_punch',
    recordKey: id,
    actorUserId: grant.userId,
    actingAssignmentId: grant.assignmentId,
    action: 'RESOLVE',
    priorVersion: row.version,
    before: { operational: { state: 'OPEN', workDate: row.work_date } },
    after: { operational: { state: 'RESOLVED', workDate: row.work_date } },
    reason,
  });
  return { id, state: 'RESOLVED' };
}
