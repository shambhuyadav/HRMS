# Adding a business module

For developers. How a new HR module (leave, assets, appraisal and the rest are modules) is built next to the others without
disturbing them, and how it is switched on. The worked example is the asset register (`apps/api/src/modules/assets/`, migration
`0049_assets.sql`). Decisions: ADR-10 in `docs/05_architecture_decision_record.md`; written for item EN-12 of the 1 Dec 2026
enhancement tracker (`docs/03` I-102).

## 1. What a module is made of

| Part | Where | The assets example |
|---|---|---|
| Registration (grants, workflows, notifications, reference lists, My ESS tabs) | `apps/api/src/modules/<key>/registration.ts` | `assetsRegistration` |
| Routes | `apps/api/src/modules/<key>/routes.ts` | `assetsRoutes` |
| Service code | `apps/api/src/modules/<key>/*.ts` | `service.ts`, `requests.ts`, `common.ts` |
| Outbox events that become notifications (optional) | `apps/api/src/modules/<key>/events.ts` | `ASSETS_EVENTS` |
| Daily jobs (optional) | `apps/api/src/modules/jobs-registry.ts` | none |
| Database | `db/migrations/NNNN_<name>.sql` | `0049_assets.sql` |
| Screens | `apps/web/src/pages/<key>/` and its `routes.ts` | `ASSETS_SCREENS` |
| Tests | next to the code: `*.api.test.ts` (API and database), `*.test.tsx` (web) | `assets.api.test.ts` |

The type of a registration, with a comment on every field, is `ModuleRegistration` in `apps/api/src/modules/registry-types.ts`.

## 2. Register it, switched off

1. Write `registration.ts` with `active: false`. The essentials, from the assets module:

   ```ts
   export const assetsRegistration: ModuleRegistration = {
     key: 'assets',
     active: false, // true only when it is switched on (section 4)
     roleGrants: {
       EMPLOYEE: { defaultDuties: ['asset.read.operational', 'asset_request.submit.operational'] },
       HR_ADMINISTRATOR: { ceiling: ADMIN_DUTIES },
     },
     workflows: [{ kind: 'asset_request', steps: [{ sequence: 1, permission: 'asset_request.decide.operational', selectionRule: 'HR_FALLBACK_LIST' }] }],
     notifications: [/* code, eventType, selector, subject, body, placeholders */],
   };
   ```

   A `defaultDuty` is given to every holder of the role; a `ceiling` only allows a grant that someone must still approve. Notification
   text carries only the placeholders listed, never reasons, amounts or private data.
2. Add it to `ALL_MODULES` in `apps/api/src/modules/registry.ts`, its routes to `routes-registry.ts`, and, if it has them, its events
   to `events-registry.ts` and its daily jobs to `jobs-registry.ts`. Each registry skips a module that is not active.
3. Add its screens to `apps/web/src/screens-registry.ts`. Each screen names the permission that shows it; the server checks every
   call again.

While `active` is false, nothing of the module exists for anyone: no grants (so its screens stay out of every menu, since each needs a
permission), no routes, no events and no jobs.

## 3. Build and test it behind the two switches

Save the migration as a draft, `NNNN_<name>.draft.sql`: `db/migrate.ts` skips drafts, so a half-written file cannot break anyone
else's run. Then name both in the runs that should include them:

```powershell
$env:HRMS_DRAFT_MIGRATIONS = '0049_assets.draft.sql'   # applies this draft migration
$env:HRMS_DRAFT_MODULES = 'assets'                     # treats this module as active
npx vitest run apps/api/src/modules/assets/
```

Both switches are refused in production (`db/migrate.ts` throws; `registry.ts` ignores the module list), so a draft can never
reach the live server by accident.

## 4. Switch it on (one change)

1. **Number the migration after the newest one already applied anywhere**, then rename it from `.draft.sql` to `.sql`. Migrations
   run in name order and are checksummed once applied; a number below one the live database has passed would run out of order
   (draft `0246` became `0350` for this reason, `docs/03` I-100). Never edit a migration that has been applied.
2. Set `active: true`.
3. Run the full suites (`npm run typecheck`, `npm run lint`, `npm test`): a new active module changes the role baselines and the
   menus other tests see.
4. Record the decision in `docs/03_decision_register.md` and the requirement rows in `docs/06_traceability_register.md`.
5. After the deploy: if the module added **default duties** to an existing role, run the duty refresh (dry run first;
   `deploy/README.md` "Updating"), because existing approved grants do not pick up new defaults by themselves.
6. Before go-live, the pre-go-live check (`npm run db:check-go-live`) must have read a database at the newest migration; the release
   gate (`npm run release:gate`) refuses otherwise.
