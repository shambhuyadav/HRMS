-- 0330 The receipt links of a submitted expense revision are frozen with its lines (FR-072 "a returned claim retains its submitted
-- evidence"; FR-074 "retain earlier submitted revisions"; BR-017; DF06; docs/03 I-94 item 2, decided under owner delegation,
-- 6 Nov 2026).
--
-- 0012 froze a submitted revision and its lines (hrms_expense_revision_frozen, hrms_expense_line_frozen) but not the expense_receipt
-- rows that tie those lines to their receipt files, so a direct write could swap or drop the evidence a reviewer judged. The API never
-- does: it replaces a line's receipt only while the revision is the claimant's unsubmitted draft (expense/service.ts reviseDraft), and
-- a returned claim is corrected in a new revision. The database now holds the same rule as for the lines, with the same error code: a
-- receipt link is added, changed or removed only while its line's revision has not been submitted. An update is judged by the line
-- the link leaves and by the line it is on afterwards, so a link cannot be moved into or out of a submitted revision either.
--
-- To reverse: drop the trigger expense_receipt_frozen and the functions hrms_expense_receipt_frozen and
-- hrms_expense_line_in_submitted_revision.

-- Whether a line belongs to a revision that has been submitted, and so is frozen (0012).
create function hrms_expense_line_in_submitted_revision(p_company_id uuid, p_line_id uuid) returns boolean language sql stable as $$
  select exists (select 1 from expense_line l
                   join expense_revision r on r.company_id = l.company_id and r.id = l.revision_id
                  where l.company_id = p_company_id and l.id = p_line_id and r.submitted_at is not null)
$$;

create function hrms_expense_receipt_frozen() returns trigger language plpgsql as $$
begin
  -- Updating or removing a link: the line it was on.
  if tg_op in ('UPDATE', 'DELETE') then
    if hrms_expense_line_in_submitted_revision(old.company_id, old.line_id) then
      raise exception 'receipts of a submitted expense revision are immutable' using errcode = '23514';
    end if;
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  -- Adding or updating a link: the line it is on afterwards.
  if hrms_expense_line_in_submitted_revision(new.company_id, new.line_id) then
    raise exception 'receipts of a submitted expense revision are immutable' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger expense_receipt_frozen before insert or update or delete on expense_receipt for each row execute function hrms_expense_receipt_frozen();
