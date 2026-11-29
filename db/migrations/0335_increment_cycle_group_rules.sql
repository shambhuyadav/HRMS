-- 0335 Increment-cycle assignment by group rule (FR-091 "assign employees by approved company/group rules"; DF15 "Cycle definition,
-- policy assignment and changes retain effective history"; C4). Decided under owner delegation, 6 Nov 2026 (gap fixes of 29 Nov
-- 2026; docs/03 I-95, which answers I-40 item 5).
--
-- increment_cycle_group_rule: from a date, the employees of one department, grade or location follow one increment cycle code. The
-- cycle an employee follows on a date is, in order: their own plan revision in force (an individual assignment, or the plan a
-- review opening recorded), else the matching group rule with the lowest precedence number, else the company-default cycle. The
-- group is read from the employee's employment assignment on that date, so it has effective history; employment type is left out
-- because the employee record holds only its current value.
--
-- * A rule is dated configuration: drafted by one HR user and activated by another (as cycle revisions are, 0050), never edited.
--   It starts on its activation day or later. Ending it is a proposed end date confirmed by someone other than its proposer; the
--   end only ever moves earlier, and a rule never reopens.
-- * Deterministic precedence: two active rules never share a precedence number over overlapping periods, and one group never has
--   two active rules over overlapping periods; so on any date at most one matching rule has the lowest number.
-- Nothing stored is read or changed, so this cannot stop an upgrade. To reverse: drop the table and its function.

create table increment_cycle_group_rule (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references company (id) on delete restrict,
  dimension           text not null check (dimension in ('DEPARTMENT', 'GRADE', 'LOCATION')),
  -- Exactly the column of the rule's dimension names the group.
  department_id       uuid,
  grade_id            uuid,
  location_id         uuid,
  -- The cycle code the group follows; cycle_id is the revision chosen when the rule was drafted (any revision of the code).
  cycle_id            uuid not null,
  cycle_code          text not null,
  -- Lower first. Unique among active rules over any date (exclusion below).
  precedence          integer not null check (precedence > 0),
  effective_from      date not null,
  -- Exclusive end; equal to the start when the rule is ended before it began.
  effective_to        date check (effective_to >= effective_from),
  reason              text not null check (btrim(reason) <> '' and length(reason) <= 1000),
  state               text not null check (state in ('DRAFT', 'ACTIVE', 'CANCELLED')),
  activated_by        uuid references user_account (id) on delete restrict,
  activated_at        timestamptz,
  -- A pending end: the date proposed, by whom and why, until another user confirms it.
  proposed_end_date   date,
  end_proposed_by     uuid references user_account (id) on delete restrict,
  end_reason          text check (end_reason is null or (btrim(end_reason) <> '' and length(end_reason) <= 1000)),
  created_at          timestamptz not null default now(),
  created_by          uuid not null references user_account (id) on delete restrict,
  updated_at          timestamptz not null default now(),
  updated_by          uuid references user_account (id) on delete restrict,
  version             integer not null default 1 check (version > 0),
  unique (company_id, id),
  foreign key (company_id, department_id) references department (company_id, id) on delete restrict,
  foreign key (company_id, grade_id) references grade (company_id, id) on delete restrict,
  foreign key (company_id, location_id) references location (company_id, id) on delete restrict,
  foreign key (company_id, cycle_id, cycle_code) references increment_cycle (company_id, id, code) on delete restrict,
  check (case dimension
           when 'DEPARTMENT' then department_id is not null and grade_id is null and location_id is null
           when 'GRADE' then grade_id is not null and department_id is null and location_id is null
           else location_id is not null and department_id is null and grade_id is null
         end),
  -- Independent activation (C4): a draft carries no activation; the activator is never the author.
  check ((state = 'DRAFT' or state = 'CANCELLED') = (activated_by is null)),
  check ((activated_by is null) = (activated_at is null)),
  check (activated_by is null or activated_by <> created_by),
  -- A pending end belongs to an active rule and is all there or not at all.
  check (num_nonnulls(proposed_end_date, end_proposed_by, end_reason) in (0, 3)),
  check (proposed_end_date is null or state = 'ACTIVE'),
  exclude using gist (company_id with =, dimension with =, (coalesce(department_id, grade_id, location_id)) with =,
                      daterange(effective_from, effective_to, '[)') with &&) where (state = 'ACTIVE'),
  exclude using gist (company_id with =, precedence with =, daterange(effective_from, effective_to, '[)') with &&) where (state = 'ACTIVE')
);
create index increment_cycle_group_rule_in_force_idx on increment_cycle_group_rule (company_id, effective_from) where (state = 'ACTIVE');

-- What a rule is never changes; a draft is activated or cancelled once; an active rule's end only moves earlier, from a pending
-- end, by someone other than whoever proposed it. Never deleted.
create function hrms_increment_cycle_group_rule_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.state <> 'DRAFT' or new.proposed_end_date is not null then
      raise exception 'an increment cycle group rule starts as a draft' using errcode = '23514';
    end if;
    return new;
  end if;
  if (new.company_id, new.dimension, new.department_id, new.grade_id, new.location_id, new.cycle_id, new.cycle_code, new.precedence,
      new.effective_from, new.reason, new.created_at, new.created_by)
     is distinct from
     (old.company_id, old.dimension, old.department_id, old.grade_id, old.location_id, old.cycle_id, old.cycle_code, old.precedence,
      old.effective_from, old.reason, old.created_at, old.created_by) then
    raise exception 'an increment cycle group rule is immutable; draft a new rule' using errcode = '23514';
  end if;
  if new.state <> old.state and not (old.state = 'DRAFT' and new.state in ('ACTIVE', 'CANCELLED')) then
    raise exception 'increment cycle group rule state % cannot become %', old.state, new.state using errcode = '23514';
  end if;
  if old.state = 'CANCELLED' then
    raise exception 'a cancelled increment cycle group rule is final' using errcode = '23514';
  end if;
  if old.state = 'ACTIVE' and (new.activated_by, new.activated_at) is distinct from (old.activated_by, old.activated_at) then
    raise exception 'the activation of an increment cycle group rule is final' using errcode = '23514';
  end if;
  if old.state = 'DRAFT' and new.effective_to is distinct from old.effective_to then
    raise exception 'a draft increment cycle group rule is never edited; cancel it and draft again' using errcode = '23514';
  end if;
  if old.state = 'ACTIVE' and new.effective_to is distinct from old.effective_to then
    if new.effective_to is null or (old.effective_to is not null and new.effective_to >= old.effective_to) then
      raise exception 'the end of an increment cycle group rule only moves earlier' using errcode = '23514';
    end if;
    if old.proposed_end_date is distinct from new.effective_to or new.updated_by is not distinct from old.end_proposed_by then
      raise exception 'an increment cycle group rule ends on a proposed end confirmed by someone else' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
create trigger increment_cycle_group_rule_guard before insert or update on increment_cycle_group_rule
  for each row execute function hrms_increment_cycle_group_rule_guard();
create trigger increment_cycle_group_rule_touch before update on increment_cycle_group_rule for each row execute function hrms_touch();
create trigger increment_cycle_group_rule_no_delete before delete on increment_cycle_group_rule for each row execute function hrms_no_delete();
