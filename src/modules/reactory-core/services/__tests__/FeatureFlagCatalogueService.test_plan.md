# `FeatureFlagCatalogueService.test.ts` — TDD Plan

**Target:** `src/modules/reactory-core/services/FeatureFlagCatalogueService.ts`
**Under test:** `collectFeatureFlagDeclarations`, `featureFlagFqn`, `seedFeatureFlagCatalogue`,
`FeatureFlagCatalogueService.onStartup`
**Ticket:** REACTORY-302016408/20270101/3017383329 — the catalogue is never populated

## The defect being fixed

`ReactoryFeatureFlagCatalogue` reads `reactory_feature_flags` (`FeatureFlagResolver.ts:33-39`),
and nothing ever wrote to that collection, so the Application → Feature Flags panel had no flag
to offer — an administrator had to type an FQN from memory. The flags the modules declare
(`src/modules/reactory-core/index.ts` — nine in core, `core.WorkspaceGit@1.0.0` among them) were
inert metadata: the module type does not even carry `featureFlags`, so nobody read them.

The fix seeds the catalogue at startup from `context.modules`, upserting by
`(nameSpace, name, version)` and deleting rows no module declares any more. Per-tenant values
(`ReactoryClient.featureFlags`, `ReactoryEffectiveFeatureFlags`) are untouched, and nothing is
auto-enabled — this is about the *catalogue of definitions* only.

## Fixture strategy

No database in the unit pass, so the seeder takes the model it writes through as a parameter
(`IFeatureFlagCatalogueModel`: `bulkWrite` + `deleteMany`). `support/inMemoryFeatureFlagModel.ts`
implements exactly those two operations with real filter semantics — upsert by filter match, and
`$nor: [key, ...]` matching the rows no declared key still names — and the service's own
`jest.mock` of `models/ReactoryFeatureFlag` points at the same instance, so `onStartup` is
exercised end to end.

The core module index cannot be imported here (it pulls in every service, model and resolver of
the module, and the unit pass has no database), so the last test reads its `featureFlags` array
literal out of the source text and evaluates it as the plain data it is. That is the declaration
the server loads at boot, not a hand-copied fixture.

## Cases

| # | Case | Guards |
|---|---|---|
| 1 | A declaration maps straight onto the stored document (nameSpace, name, version, title, description, permissions, form) and its FQN is `nameSpace.name@version` | AC1 |
| 2 | A declaration that omits the namespace / version / title takes the module's namespace, `1.0.0`, and its own name | schema defaults |
| 3 | Entries with no `name` are skipped; repeats by FQN keep the first; output is ordered by FQN | one row per FQN |
| 4 | A module with no flags, and a missing module list, yield nothing | tolerance |
| 5 | First run inserts one row per flag and reports `inserted` | AC1 |
| 6 | A second run inserts 0 and the row count is unchanged | AC2 |
| 7 | A changed declaration rewrites its row instead of adding a second | AC2 |
| 8 | A flag dropped from the module is removed; a flag added appears | AC3 |
| 9 | No declared flag at all removes every row | AC3 |
| 10 | No modules on the context touches nothing (an empty list is not evidence every flag was removed) | no accidental wipe |
| 11 | `onStartup` seeds from `context.modules` and logs the summary | AC1 |
| 12 | `onStartup` twice leaves one row | AC2 |
| 13 | `onStartup` with no modules warns and changes nothing | safety |
| 14 | A failing seed is logged and does not throw, so boot continues | startup resilience |
| 15 | The real core declarations seed `core.WorkspaceGit@1.0.0` with every field the panel shows | AC1 |

`FeatureFlagResolver.catalogue.test.ts` covers the read side: the seeded rows come back to an
ADMIN and the query still refuses a user without the role (AC5).
