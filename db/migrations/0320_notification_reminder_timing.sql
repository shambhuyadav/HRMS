-- 0320 Reminder timing is part of the dated notification rule (FR-085 "configurable supported channels and reminder timing"; FR-082
-- "configurable reminders for confirmation review"; BR-031 "Reminders follow configured lead time"; DF03; DF11; docs/03 I-98, decided
-- under owner delegation, 6 Nov 2026). The reminder job held the timing as constants in notification/reminders.ts; it now reads it
-- from the revision in force of the rule named after the reminder's event, and HR changes it by the same future-dated revision,
-- published by someone other than its author, as the wording (I-35, 0133). The other rules of the same event (CONFIRMATION_DUE_HR,
-- an ..._EMAIL rule) deliver the occurrences that rule schedules, so every recipient of one occurrence hears of it together and once.
--
--   wait_business_days   APPROVAL_REMINDER, APPROVAL_ESCALATION: a pending task is reminded, or escalated to the fallback list,
--                        once it has waited this many business days (1 to 30; DF03 starts them at 2 and 5).
--   lead_days            CONFIRMATION_DUE: the days before the current due date on which a live review is reminded, 0 being the
--                        due date itself (1 to 10 different days of 0 to 365, largest first; DF11 starts it at 30, 7, 1 and 0).
--   overdue_every_days   CONFIRMATION_OVERDUE: an overdue review is reminded every this many days after its due date (1 to 30;
--                        DF11 "weekly overdue" starts it at 7).
--
-- The bounds are technical (wide enough for any policy), not business values; rules.ts refuses the same with TIMING_OUT_OF_RANGE.
-- Each column is set on exactly the rule it times and on no other, and a revision's timing is fixed once written: a change is a new
-- revision. Every stored revision of the four timed rules, in every company, gets the values the code used, so reminders do not change
-- until a published revision says otherwise (the update moves the row version of a revision still waiting for approval, whose
-- approver then reloads it). lead_minutes (0010) is left as it was: no notice is timed in minutes.
--
-- To reverse: drop the trigger, its function, the constraint, the three columns and hrms_reminder_lead_days_valid, and put the
-- constants back in reminders.ts.

-- Days before a due date: 1 to 10 different days of 0 to 365, stored largest first.
create function hrms_reminder_lead_days_valid(p smallint[]) returns boolean language sql immutable as $$
  select cardinality(p) between 1 and 10
     and p = coalesce((select array_agg(distinct d order by d desc) from unnest(p) as d where d between 0 and 365), '{}'::smallint[])
$$;

alter table notification_rule
  add column wait_business_days smallint check (wait_business_days between 1 and 30),
  add column lead_days smallint[] check (hrms_reminder_lead_days_valid(lead_days)),
  add column overdue_every_days smallint check (overdue_every_days between 1 and 30);

-- The DF03 and DF11 values the reminder job used until now (catalogue.ts REMINDER_TIMING_START writes them for new companies).
update notification_rule set wait_business_days = 2 where code = 'APPROVAL_REMINDER' and event_type = 'APPROVAL_REMINDER';
update notification_rule set wait_business_days = 5 where code = 'APPROVAL_ESCALATION' and event_type = 'APPROVAL_ESCALATION';
update notification_rule set lead_days = '{30,7,1,0}' where code = 'CONFIRMATION_DUE' and event_type = 'CONFIRMATION_DUE';
update notification_rule set overdue_every_days = 7 where code = 'CONFIRMATION_OVERDUE' and event_type = 'CONFIRMATION_OVERDUE';

-- The timed rule always carries its timing, and no other rule carries any.
alter table notification_rule add constraint notification_rule_reminder_timing_applies check (
  (wait_business_days is not null) = (code = event_type and event_type in ('APPROVAL_REMINDER', 'APPROVAL_ESCALATION'))
  and (lead_days is not null) = (code = event_type and event_type = 'CONFIRMATION_DUE')
  and (overdue_every_days is not null) = (code = event_type and event_type = 'CONFIRMATION_OVERDUE'));

-- A revision's timing is fixed once written, as its wording is: a change is a new revision.
create function hrms_notification_rule_timing_fixed() returns trigger language plpgsql as $$
begin
  if (new.wait_business_days, new.lead_days, new.overdue_every_days) is distinct from (old.wait_business_days, old.lead_days, old.overdue_every_days) then
    raise exception 'the reminder timing of a rule revision is fixed once written; a change is a new revision' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger notification_rule_timing_fixed before update on notification_rule
  for each row execute function hrms_notification_rule_timing_fixed();
