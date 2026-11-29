-- 0325 Approval of uploaded perquisites and past salary (FR-031 "every input must carry ... approval state; only approved inputs feed
-- the calculation"; CL-084, CL-085, CL-119; I-93, decided under owner delegation, 6 Nov 2026, gap fixes of 29 Nov 2026).
--
-- A committed PERQUISITES_V1 or PAST_SALARY_V1 batch (0270) waits for one decision of an independent approver: APPROVED, or REJECTED
-- with a reason. The decision is a row of its own, append-only, so the uploaded rows stay append-only as 0270 made them. Per key
-- (employee, month and type; employee, year and source) the latest revision whose batch is APPROVED is the value the income tax
-- projection reads (statutory/evaluate.ts through payroll-extras/approved-inputs.ts); a later revision awaiting its decision, or
-- rejected, changes nothing. A batch committed before this migration waits for its decision like any other.
--
-- The guard below holds the API's rules (payroll-extras/tax-inputs.ts decideTaxInputBatch): only a committed batch of these two kinds is
-- decided, once; never by whoever uploaded or recorded it (maker-checker, as every payroll approval); never by anyone linked to an
-- employee whose row is in it (C4); a rejection carries its reason.
--
-- Permission: payroll_tax_input.approve.amount, a confidential ceiling-only grant of the HR Administrator like the other tax input grants
-- (0270, DF02), never a default duty. New companies get it from modules/payroll-extras/registration.ts.
--
-- To reverse: drop the table, its function and the permission added here.

create table payroll_tax_input_decision (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references company (id) on delete restrict,
  -- The committed perquisite or past salary batch decided (import_job of kind payroll_perquisite or payroll_past_salary).
  import_job_id         uuid not null,
  decision              text not null check (decision in ('APPROVED', 'REJECTED')),
  reason                text check (reason is null or (btrim(reason) <> '' and length(reason) <= 500)),
  decided_at            timestamptz not null default now(),
  decided_by            uuid not null references user_account (id) on delete restrict,
  acting_assignment_id  uuid not null,
  unique (company_id, id),
  -- One decision per batch, never changed.
  unique (company_id, import_job_id),
  foreign key (company_id, import_job_id) references import_job (company_id, id) on delete restrict,
  foreign key (company_id, acting_assignment_id) references role_assignment (company_id, id) on delete restrict,
  -- A rejection says why.
  check (decision = 'APPROVED' or reason is not null)
);
create trigger payroll_tax_input_decision_append_only before update or delete on payroll_tax_input_decision for each row execute function hrms_append_only();

create function hrms_tax_input_decision_guard() returns trigger language plpgsql as $$
declare
  batch_kind text;
  batch_state text;
  uploaded_by uuid;
begin
  select kind, state, submitted_by into batch_kind, batch_state, uploaded_by
    from import_job where company_id = new.company_id and id = new.import_job_id;
  if batch_kind is null or batch_kind not in ('payroll_perquisite', 'payroll_past_salary') or batch_state <> 'COMMITTED' then
    raise exception 'only a committed perquisite or past salary batch is decided' using errcode = '23514';
  end if;
  -- Maker-checker: whoever uploaded the batch, or recorded one of its rows, never decides it.
  if new.decided_by = uploaded_by
     or exists (select 1 from payroll_perquisite q where q.company_id = new.company_id and q.import_job_id = new.import_job_id and q.created_by = new.decided_by)
     or exists (select 1 from payroll_past_salary s where s.company_id = new.company_id and s.import_job_id = new.import_job_id and s.created_by = new.decided_by) then
    raise exception 'the preparer of a tax input batch never decides it' using errcode = '23514';
  end if;
  -- C4: nor anyone who is or was linked to an employee with a row in it.
  if exists (select 1 from user_employee_link l
              where l.company_id = new.company_id and l.user_id = new.decided_by
                and (exists (select 1 from payroll_perquisite q where q.company_id = l.company_id and q.import_job_id = new.import_job_id and q.employee_id = l.employee_id)
                     or exists (select 1 from payroll_past_salary s where s.company_id = l.company_id and s.import_job_id = new.import_job_id and s.employee_id = l.employee_id))) then
    raise exception 'a tax input batch holding your own record is decided by someone else' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger payroll_tax_input_decision_guard before insert on payroll_tax_input_decision for each row execute function hrms_tax_input_decision_guard();

-- The approved revision of a key is found from its batch: the rows of a batch, by batch.
create index payroll_perquisite_import_job on payroll_perquisite (company_id, import_job_id);
create index payroll_past_salary_import_job on payroll_past_salary (company_id, import_job_id);

-- Permission -----------------------------------------------------------------------------------------------------------------------
insert into permission (resource, action, field_group) values ('payroll_tax_input', 'approve', 'amount')
on conflict (resource, action, field_group) do nothing;

-- The HR Administrator's ceiling, as modules/payroll-extras/registration.ts gives a new company (approved assignments keep their frozen
-- allowlists, 0099: the grant is approved per assignment).
insert into role_permission (company_id, role_id, permission_id, effect)
select r.company_id, r.id, p.id, 'ALLOW'
  from role r
  join permission p on p.resource = 'payroll_tax_input' and p.action = 'approve' and p.field_group = 'amount'
 where r.code = 'HR_ADMINISTRATOR'
on conflict (company_id, role_id, permission_id) do nothing;
