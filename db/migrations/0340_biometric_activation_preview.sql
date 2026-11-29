-- 0340 A biometric mapping revision takes effect only after a passing safe preview of itself (BR-035; DF09 "Profile activation
-- requires a successful synthetic/safe preview"; DF13 "changing it requires preview and revision activation"; gap fixes of 29 Nov
-- 2026, decided under owner delegation, 6 Nov 2026, docs/03 I-96 item 3).
--
-- The safe preview (biometric/routes.ts POST /biometric/mappings/:id/preview) maps sample records with one revision and applies no
-- attendance event (DF13). Until now its outcome was answered and forgotten, so nothing could require it (I-63 "Not built"). Each
-- preview is now kept, append-only: the revision, how many samples it was given and how many of them mapped. A preview passes when it
-- mapped at least one sample and every sample it was given. The latest preview of a revision decides, so a later failed preview
-- withdraws an earlier pass. A preview belongs to its revision only: a new revision needs its own. An approved revision never changes
-- (0014 biometric_field_mapping_frozen), so its preview needs no time limit.
--
-- Two guards hold the API's rules here, each on the transition the API makes (as 0115 does for a policy's activation; the API writes
-- every revision unapproved and every profile disabled, and only these updates make them take effect):
--   approving a revision (approved_by set) needs the latest preview of that revision to have passed;
--   activating a profile (active from false to true) needs the approved revision in force now, with a passing latest preview.
-- Rows already stored are neither read nor changed, so a database with approved revisions and active profiles always upgrades: an
-- active profile whose revision was approved before this migration keeps running, and is refused only when it is activated again
-- without a passing preview. Each refusal is a check violation (23514) naming its guard as the constraint, as a check constraint's
-- refusal would. To reverse: drop the two triggers, their functions and the table.

create table biometric_mapping_preview (
  id                   uuid primary key default gen_random_uuid(),
  company_id           uuid not null references company (id) on delete restrict,
  profile_id           uuid not null,
  mapping_revision_id  uuid not null,
  -- The samples the preview was given and how many of them mapped; never the samples themselves (they may hold device identities).
  record_count         integer not null check (record_count >= 0),
  mapped_count         integer not null check (mapped_count >= 0 and mapped_count <= record_count),
  passed               boolean not null,
  created_at           timestamptz not null default now(),
  created_by           uuid not null references user_account (id) on delete restrict,
  unique (company_id, id),
  foreign key (company_id, mapping_revision_id, profile_id) references biometric_mapping_revision (company_id, id, profile_id) on delete restrict,
  constraint biometric_mapping_preview_passed_rule check (passed = (record_count > 0 and mapped_count = record_count))
);
-- The latest preview of a revision is the one read.
create index biometric_mapping_preview_latest_idx on biometric_mapping_preview (company_id, mapping_revision_id, created_at desc);
create trigger biometric_mapping_preview_append_only before update or delete on biometric_mapping_preview
  for each row execute function hrms_append_only();

-- Whether the latest preview of this revision passed; false when it has none.
create function hrms_biometric_preview_passed(p_company uuid, p_revision uuid) returns boolean language sql stable as $$
  select coalesce((select p.passed from biometric_mapping_preview p
                    where p.company_id = p_company and p.mapping_revision_id = p_revision
                    order by p.created_at desc, p.id desc limit 1), false)
$$;

create function hrms_biometric_approval_previewed() returns trigger language plpgsql as $$
begin
  if not hrms_biometric_preview_passed(new.company_id, new.id) then
    raise exception 'a biometric mapping revision is approved only after a passing preview of itself'
      using errcode = '23514', constraint = 'biometric_mapping_approval_previewed', table = 'biometric_mapping_revision';
  end if;
  return new;
end $$;
create trigger biometric_mapping_approval_previewed before update of approved_by on biometric_mapping_revision
  for each row when (old.approved_by is null and new.approved_by is not null)
  execute function hrms_biometric_approval_previewed();

create function hrms_biometric_activation_previewed() returns trigger language plpgsql as $$
begin
  if not exists (
    select 1 from biometric_mapping_revision m
     where m.company_id = new.company_id and m.profile_id = new.id and m.approved_by is not null
       and m.effective_from <= now() and (m.effective_to is null or m.effective_to > now())
       and hrms_biometric_preview_passed(m.company_id, m.id)
  ) then
    raise exception 'a biometric profile is activated only with an approved mapping revision in force that passed its latest preview'
      using errcode = '23514', constraint = 'biometric_profile_activation_previewed', table = 'biometric_profile';
  end if;
  return new;
end $$;
create trigger biometric_profile_activation_previewed before update of active on biometric_profile
  for each row when (not old.active and new.active)
  execute function hrms_biometric_activation_previewed();
