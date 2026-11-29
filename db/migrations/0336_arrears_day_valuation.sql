-- 0336 Arrears valued day by day against what was already given, and never as zero pay (FR-035; FR-092; BR-038; DF05; DF15; H2;
-- I-79). Decided under owner delegation, 6 Nov 2026 (gap fixes of 29 Nov 2026; docs/03 I-95).
--
-- 1. covered_from / covered_to: the first and last day of the origin record that the case's source revision covered when the case was
--    raised. The calculation (payroll-adjustments/arrears.ts computeArrears) values each day against the source of the latest approved
--    or paid case of the record covering that day, else the arrangement the record was calculated from; so a second revision of one
--    processed month is valued against the first one's case, and nothing is paid twice. The days are written once, by the API or, when
--    a writer leaves them out, by this guard from the same rule (hrms_payroll_arrears_coverage); they never change.
-- 2. A case is never raised or approved against an arrangement without monthly salary components, which the calculation would read as
--    zero pay: the source revision and every arrangement the origin record was calculated from over the covered days carry them.
-- Existing cases get their days from the source revision as it stands; a corrected (superseded) one was open-ended when it was
-- corrected (only the latest change is corrected), so its days run from its start to the end of the record. A case raised before a
-- later revision shortened its source may show fewer days than it valued: the stored data tells no more. Nothing else stored changes.
-- To reverse: drop the trigger, the two functions, the check and the two columns.

alter table payroll_arrears_case
  add column covered_from date,
  add column covered_to date,
  add constraint payroll_arrears_case_covered check ((covered_from is null) = (covered_to is null) and covered_to >= covered_from);

-- The days of record p_record that revision p_source covers (effective_to is exclusive, 0011).
create function hrms_payroll_arrears_coverage(p_company uuid, p_record uuid, p_source uuid, out covered_from date, out covered_to date)
language sql stable as $$
  select min(greatest(s.segment_start, sa.effective_from)), max(least(s.segment_end, coalesce(sa.effective_to - 1, s.segment_end)))
    from payroll_record_segment s
    join salary_arrangement sa on sa.company_id = s.company_id and sa.id = p_source
   where s.company_id = p_company and s.record_id = p_record
     and greatest(s.segment_start, sa.effective_from) <= least(s.segment_end, coalesce(sa.effective_to - 1, s.segment_end))
$$;

-- Backfill: a key addition to decided cases, not a change to what was decided, so the decision guard and the version stamp stay out.
alter table payroll_arrears_case disable trigger payroll_arrears_case_guard;
alter table payroll_arrears_case disable trigger payroll_arrears_case_touch;
update payroll_arrears_case c
   set covered_from = x.covered_from, covered_to = x.covered_to
  from (select k.id,
               min(greatest(s.segment_start, sa.effective_from)) as covered_from,
               max(least(s.segment_end, coalesce((case when sa.superseded_at is null then sa.effective_to end) - 1, s.segment_end))) as covered_to
          from payroll_arrears_case k
          join salary_arrangement sa on sa.company_id = k.company_id and sa.id = k.source_arrangement_id
          join payroll_record_segment s on s.company_id = k.company_id and s.record_id = k.origin_payroll_record_id
         where greatest(s.segment_start, sa.effective_from) <= least(s.segment_end, coalesce((case when sa.superseded_at is null then sa.effective_to end) - 1, s.segment_end))
         group by k.id) x
 where x.id = c.id;
alter table payroll_arrears_case enable trigger payroll_arrears_case_guard;
alter table payroll_arrears_case enable trigger payroll_arrears_case_touch;

create function hrms_payroll_arrears_valuation_guard() returns trigger language plpgsql as $$
declare
  expected record;
begin
  if tg_op = 'UPDATE' then
    if (new.covered_from, new.covered_to) is distinct from (old.covered_from, old.covered_to) then
      raise exception 'the days an arrears case valued never change' using errcode = '23514';
    end if;
    -- Approval checks the components again; no other update concerns them.
    if not (old.state = 'SUBMITTED' and new.state = 'APPROVED') then
      return new;
    end if;
  else
    select * into expected from hrms_payroll_arrears_coverage(new.company_id, new.origin_payroll_record_id, new.source_arrangement_id);
    if new.covered_from is null and new.covered_to is null then
      new.covered_from := expected.covered_from;
      new.covered_to := expected.covered_to;
    elsif (new.covered_from, new.covered_to) is distinct from (expected.covered_from, expected.covered_to) then
      raise exception 'an arrears case values the days its source revision covers in the origin record' using errcode = '23514';
    end if;
  end if;
  if not exists (select 1 from salary_component sc
                  where sc.company_id = new.company_id and sc.salary_arrangement_id = new.source_arrangement_id and sc.basis = 'MONTHLY')
     or exists (select 1 from payroll_record_segment s
                 where s.company_id = new.company_id and s.record_id = new.origin_payroll_record_id
                   and s.segment_start <= new.covered_to and s.segment_end >= new.covered_from
                   and not exists (select 1 from salary_component sc
                                    where sc.company_id = s.company_id and sc.salary_arrangement_id = s.salary_arrangement_id and sc.basis = 'MONTHLY')) then
    raise exception 'an arrears case never values an arrangement without monthly salary components' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger payroll_arrears_case_valuation_guard before insert or update on payroll_arrears_case
  for each row execute function hrms_payroll_arrears_valuation_guard();
