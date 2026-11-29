-- 0321 Fallback reviewer entries have start and end dates (FR-003 "maintain manager and reviewer assignments with start/end dates";
-- "Requests resolve to the valid manager for the configured routing date"; BR-005 "approved dated manager/reviewer relationships";
-- DF03; docs/03 I-57 "Not built: fallback-list dates", built under I-98, decided under owner delegation, 6 Nov 2026).
--
-- An entry is on its kind's list from effective_from (inclusive) until effective_to (exclusive; none means open-ended), company-local
-- dates as manager assignments are, and only while it is active. Routing, the missing-reviewer check and escalation notices read the
-- entries valid on the routing date, the company business date (workflow/engine.ts fallbackEntryValid). Every existing entry is valid
-- from the business date it was created, with no end, so nothing routes differently today; an entry written without a start (the
-- development seed, older callers) starts on the business date it is written. One period per reviewer and kind: the unique key stays,
-- and a new period replaces the old one through workflow/admin.ts, which audits both.
--
-- To reverse: drop the trigger, its function, the constraint and the two columns.

alter table workflow_fallback_reviewer
  add column effective_from date,
  add column effective_to date;

update workflow_fallback_reviewer set effective_from = hrms_business_date(company_id, created_at);

alter table workflow_fallback_reviewer
  alter column effective_from set not null,
  add constraint workflow_fallback_reviewer_period check (effective_to is null or effective_to > effective_from);

-- An entry written without a start starts on the company business date it is written.
create function hrms_fallback_reviewer_start() returns trigger language plpgsql as $$
begin
  if new.effective_from is null then
    new.effective_from := hrms_business_date(new.company_id, now());
  end if;
  return new;
end $$;
create trigger workflow_fallback_reviewer_start before insert on workflow_fallback_reviewer
  for each row execute function hrms_fallback_reviewer_start();
