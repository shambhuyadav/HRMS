-- 0326 Tax adjustments (FR-036 "a tax adjustment has a reason and audit trail"; I-93, decided under owner delegation, 6 Nov 2026, gap
-- fixes of 29 Nov 2026). Before this there was no way to adjust an employee's tax at all: the TDS was only ever the pack's computation.
--
-- payroll_tax_adjustment: an amount added to (positive) or taken from (negative) one employee's income tax for a financial year, with
-- the reason it is made. Proposed under payroll_tax_input.adjust.amount, then decided once, APPROVED or REJECTED (with a reason), under
-- payroll_tax_input.approve.amount by someone else: never the proposer (maker-checker), never anyone linked to the employee (C4). Only an
-- APPROVED adjustment changes tax: the year's tax plus the approved adjustments (never below zero) is what the TDS projection, and the
-- TDS of a final settlement, recover after the tax already deducted (statutory/evaluate.ts). Nothing about an adjustment is edited or
-- deleted; a wrong approved one is undone by a further adjustment of the opposite amount, with its own reason and approval. No limit on
-- the amount is configured: each case is the approver's decision.
--
-- The guard below holds the API's rules (payroll-extras/tax-adjustments.ts). Permission: payroll_tax_input.adjust.amount, a confidential
-- ceiling-only grant of the HR Administrator like the other tax input grants (0270, 0325), never a default duty. New companies get it
-- from modules/payroll-extras/registration.ts.
--
-- To reverse: drop the table, its function and the permission added here.

create table payroll_tax_adjustment (
  id                      uuid primary key default gen_random_uuid(),
  company_id              uuid not null references company (id) on delete restrict,
  employee_id             uuid not null,
  fiscal_year             text not null check (fiscal_year ~ '^[0-9]{4}-[0-9]{2}$'),
  -- Added to the year's tax when positive, taken from it when negative; an adjustment of nothing is not one.
  amount                  numeric(19, 2) not null check (amount <> 0),
  reason                  text not null check (btrim(reason) <> '' and length(reason) <= 500),
  state                   text not null default 'PROPOSED' check (state in ('PROPOSED', 'APPROVED', 'REJECTED')),
  proposed_at             timestamptz not null default now(),
  proposed_by             uuid not null references user_account (id) on delete restrict,
  proposed_assignment_id  uuid not null,
  decided_at              timestamptz,
  decided_by              uuid references user_account (id) on delete restrict,
  decided_assignment_id   uuid,
  decision_reason         text check (decision_reason is null or (btrim(decision_reason) <> '' and length(decision_reason) <= 500)),
  version                 integer not null default 1 check (version > 0),
  unique (company_id, id),
  foreign key (company_id, employee_id) references employee (company_id, id) on delete restrict,
  foreign key (company_id, proposed_assignment_id) references role_assignment (company_id, id) on delete restrict,
  foreign key (company_id, decided_assignment_id) references role_assignment (company_id, id) on delete restrict,
  -- A decision has its decider, time and assignment; a proposal has none.
  check ((state = 'PROPOSED') = (decided_at is null and decided_by is null and decided_assignment_id is null)),
  -- A rejection says why.
  check (state <> 'REJECTED' or decision_reason is not null),
  -- Maker-checker: whoever proposed an adjustment never decides it.
  constraint payroll_tax_adjustment_independent check (decided_by is distinct from proposed_by)
);
create index payroll_tax_adjustment_employee_year on payroll_tax_adjustment (company_id, employee_id, fiscal_year);

create function hrms_tax_adjustment_guard() returns trigger language plpgsql as $$
declare
  -- The proposer on insert, the decider on a decision.
  acting_user uuid;
begin
  if tg_op = 'DELETE' then
    raise exception 'a tax adjustment is never deleted; reject it, or record an adjustment of the opposite amount' using errcode = '23514';
  end if;
  if tg_op = 'INSERT' then
    if new.state <> 'PROPOSED' or new.version <> 1 then
      raise exception 'a tax adjustment starts as a proposal' using errcode = '23514';
    end if;
    acting_user := new.proposed_by;
  else
    if (new.company_id, new.employee_id, new.fiscal_year, new.amount, new.reason, new.proposed_at, new.proposed_by, new.proposed_assignment_id)
       is distinct from (old.company_id, old.employee_id, old.fiscal_year, old.amount, old.reason, old.proposed_at, old.proposed_by, old.proposed_assignment_id) then
      raise exception 'a tax adjustment is never edited; record an adjustment of the opposite amount' using errcode = '23514';
    end if;
    if old.state <> 'PROPOSED' or new.state = 'PROPOSED' or new.version <> old.version + 1 then
      raise exception 'a proposed tax adjustment is decided once' using errcode = '23514';
    end if;
    acting_user := new.decided_by;
  end if;
  -- C4: nobody proposes or decides an adjustment of the tax of an employee they are or were linked to.
  if exists (select 1 from user_employee_link l where l.company_id = new.company_id and l.user_id = acting_user and l.employee_id = new.employee_id) then
    raise exception 'an adjustment of your own tax is proposed and decided by others' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger payroll_tax_adjustment_guard before insert or update or delete on payroll_tax_adjustment for each row execute function hrms_tax_adjustment_guard();

-- Permission -----------------------------------------------------------------------------------------------------------------------
insert into permission (resource, action, field_group) values ('payroll_tax_input', 'adjust', 'amount')
on conflict (resource, action, field_group) do nothing;

insert into role_permission (company_id, role_id, permission_id, effect)
select r.company_id, r.id, p.id, 'ALLOW'
  from role r
  join permission p on p.resource = 'payroll_tax_input' and p.action = 'adjust' and p.field_group = 'amount'
 where r.code = 'HR_ADMINISTRATOR'
on conflict (company_id, role_id, permission_id) do nothing;
