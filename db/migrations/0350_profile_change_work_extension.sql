-- 0350 The work phone extension in the employee's own profile change request (FR-059; DF04; DF16; I-89 item 5 left it unbuilt;
-- decided under owner delegation, 6 Nov 2026, finished 30 Nov 2026, docs/03 I-100). First written on 9 Nov as the draft 0246, which
-- named I-92; that number is 0245's (the dashboard figures), so this decision has its own. The live database had passed 0246 before
-- it was finished, so it is renumbered here to run after 0345 everywhere.
-- 0240 made the extension an operational work contact on the employee record, changed under employee.update.operational like the
-- work email, which the profile change request already covers. The request now accepts it too, under the same maker-checker
-- route: the employee asks, an HR reviewer from the explicit list approves, and approval applies it through the ordinary update
-- path (modules/self-service/service.ts). Applying it needs only the right a reviewer already holds to decide the step
-- (employee.update.operational, the extension's own change right): no new right and no widened grant.
-- A request holds the extension already trimmed, as a string of 1 to 8 digits, or as JSON null, which asks to clear it. The digits
-- rule is 0240's employee_work_phone_extension_digits, so an approved value always fits the record; anything else (a number, an
-- empty or spaced string) is refused. The API refuses a bad value first with the record's own code, INVALID_WORK_PHONE_EXTENSION.
-- The other conditions are 0023's, unchanged. Existing requests are unaffected: their keys are a subset of the new list.
-- current_values has no key rule, so a new request's snapshot simply carries the extension too.
-- To reverse: take it out of PROFILE_FIELDS in modules/self-service/service.ts (and the route and screens), so no new request
-- names it. Restoring 0023's check (displayName and workEmail only) also needs every row that names it gone (requested ?
-- 'workPhoneExtension'), since an added check is validated against existing rows; until then this check stays, and is harmless.
alter table profile_change_request drop constraint profile_change_request_requested_check;
alter table profile_change_request
  add constraint profile_change_request_requested_check check (
    jsonb_typeof(requested) = 'object' and requested <> '{}'::jsonb
    and requested - array['displayName', 'workEmail', 'workPhoneExtension'] = '{}'::jsonb
    and (not requested ? 'workPhoneExtension'
         or jsonb_typeof(requested -> 'workPhoneExtension') = 'null'
         or (jsonb_typeof(requested -> 'workPhoneExtension') = 'string' and requested ->> 'workPhoneExtension' ~ '^[0-9]{1,8}$'))
  );
