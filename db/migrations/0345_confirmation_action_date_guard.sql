-- 0345 The confirmation history is never dated before joining (BR-030; gap fixes of 29 Nov 2026, decided under owner delegation,
-- 6 Nov 2026, docs/03 I-97 item 3).
--
-- BR-030 "Actual confirmation cannot precede joining date". The service refuses such a decision (confirmation/service.ts, RULE_VIOLATION)
-- and the database already holds the rule on the case (0009: actual_confirmation_date >= start_date, the joining date the case opened
-- from) and on the employee (0001: confirmation_date >= joining_date). The decision history (confirmation_action, 0009) had no such
-- guard, so a write outside the service could record a confirmation dated before joining. A check cannot read the employee's row, so a
-- trigger holds it: a CONFIRMED action's actual confirmation date is on or after the employee's joining date. The history is
-- append-only (0009 confirmation_action_append_only), so checking each new row is enough. The refusal is a check violation (23514) that
-- names this guard as its constraint, as a check constraint's refusal would, so it can be traced to this rule.
--
-- Like 0143, this looks at new rows only: no stored row is read or changed, so a database with existing rows always upgrades (the
-- service wrote every existing row under the same rule). To reverse: drop the trigger and its function.

create function hrms_confirmation_action_not_before_joining() returns trigger language plpgsql as $$
declare
  joined date;
begin
  -- Only a CONFIRMED action has an actual confirmation date (0009 check).
  if new.actual_confirmation_date is null then
    return new;
  end if;
  select joining_date into joined from employee where company_id = new.company_id and id = new.employee_id;
  if new.actual_confirmation_date < joined then
    raise exception 'the actual confirmation date % is before the joining date %', new.actual_confirmation_date, joined
      using errcode = '23514', constraint = 'confirmation_action_not_before_joining', table = 'confirmation_action';
  end if;
  return new;
end $$;
create trigger confirmation_action_not_before_joining before insert on confirmation_action
  for each row execute function hrms_confirmation_action_not_before_joining();
