-- 0341 Late punches on payroll-locked days go to HR, never into the locked day (BR-037 "Late punches enter approved open-period
-- amendment processing; locked historical results are not silently rewritten"; BR-047; FR-022 "payroll-lock dependencies"; gap fixes
-- of 29 Nov 2026, decided under owner delegation, 6 Nov 2026, docs/03 I-96 item 2).
--
-- A day a frozen payroll record used is final (0111): processing skips it and counts it SKIPPED_LOCKED. A punch stored for such a day
-- after that record froze was never seen by the payroll that used the day, and until now nothing but that count told anyone. When
-- processing skips a locked day it now also queues each punch of the day's capture window stored after the freeze: one row per
-- punch, so processing the day again adds none. HR sees the open rows and resolves each in the open period with a reason; the locked
-- day itself never changes (0111 attendance_record_guard still refuses it).
--
-- Guards, in line with the service (attendance/late-punches.ts):
--   a row is written OPEN, for a punch of the same employee stored after the freeze of a frozen, calculated record of that employee
--   that covers the work date, by the processing job that found it;
--   it changes only once, from OPEN to RESOLVED with who resolved it, when and why; a resolved row never changes, and none is deleted.
-- A new table only: nothing stored is read or changed, so every database upgrades. To reverse: drop the table and its functions.

create table attendance_late_punch (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid not null references company (id) on delete restrict,
  employee_id        uuid not null,
  punch_id           uuid not null,
  work_date          date not null,
  -- The frozen record that used the day (the earliest frozen one, when several did).
  payroll_record_id  uuid not null,
  -- The processing run that found the punch.
  bulk_job_id        uuid not null,
  state              text not null check (state in ('OPEN', 'RESOLVED')),
  resolution_reason  text check (resolution_reason is null or (btrim(resolution_reason) <> '' and length(resolution_reason) <= 1000)),
  resolved_by        uuid references user_account (id) on delete restrict,
  resolved_at        timestamptz,
  created_at         timestamptz not null default now(),
  created_by         uuid not null references user_account (id) on delete restrict,
  updated_at         timestamptz not null default now(),
  updated_by         uuid references user_account (id) on delete restrict,
  version            integer not null default 1 check (version > 0),
  unique (company_id, id),
  -- One queue row per punch: a rerun of the day queues nothing more.
  unique (company_id, punch_id),
  foreign key (company_id, employee_id) references employee (company_id, id) on delete restrict,
  foreign key (company_id, punch_id) references attendance_punch (company_id, id) on delete restrict,
  foreign key (company_id, payroll_record_id, employee_id) references payroll_record (company_id, id, employee_id) on delete restrict,
  foreign key (company_id, bulk_job_id) references bulk_job (company_id, id) on delete restrict,
  constraint attendance_late_punch_resolution_complete check ((state = 'RESOLVED') = (resolved_by is not null and resolved_at is not null and resolution_reason is not null))
);
-- The queue HR reads: by employee and date, and the open rows of a company by date.
create index attendance_late_punch_employee_idx on attendance_late_punch (company_id, employee_id, work_date);
create index attendance_late_punch_open_idx on attendance_late_punch (company_id, work_date, id) where (state = 'OPEN');

create function hrms_attendance_late_punch_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.state <> 'OPEN' then
      raise exception 'a late punch enters the queue open' using errcode = '23514', constraint = 'attendance_late_punch_guard', table = 'attendance_late_punch';
    end if;
    if not exists (
      select 1 from attendance_punch p
        join payroll_record r on r.company_id = p.company_id and r.id = new.payroll_record_id and r.employee_id = p.employee_id
       where p.company_id = new.company_id and p.id = new.punch_id and p.employee_id = new.employee_id
         and r.frozen_at is not null and r.calculation_status = 'CALCULATED' and r.eligible_from <= new.work_date and r.eligible_to >= new.work_date
         and new.work_date <= hrms_business_date(r.company_id, r.frozen_at) and p.created_at > r.frozen_at
    ) then
      raise exception 'a late punch is a punch of the employee stored after the freeze of a payroll record that used its day'
        using errcode = '23514', constraint = 'attendance_late_punch_guard', table = 'attendance_late_punch';
    end if;
    return new;
  end if;
  -- An update: only the one resolution, and nothing else about the row.
  if old.state <> 'OPEN' or new.state <> 'RESOLVED'
     or (new.employee_id, new.punch_id, new.work_date, new.payroll_record_id, new.bulk_job_id)
        is distinct from (old.employee_id, old.punch_id, old.work_date, old.payroll_record_id, old.bulk_job_id) then
    raise exception 'a late punch is resolved once, and nothing else about it changes'
      using errcode = '23514', constraint = 'attendance_late_punch_guard', table = 'attendance_late_punch';
  end if;
  return new;
end $$;
create trigger attendance_late_punch_guard before insert or update on attendance_late_punch
  for each row execute function hrms_attendance_late_punch_guard();
create trigger attendance_late_punch_touch before update on attendance_late_punch for each row execute function hrms_touch();
create trigger attendance_late_punch_no_delete before delete on attendance_late_punch for each row execute function hrms_no_delete();
create trigger attendance_late_punch_job_kind before insert on attendance_late_punch
  for each row execute function hrms_bulk_job_row_kind('ATTENDANCE_PROCESSING');
