# Test Plan — P0-09 Knowledge Base library route (reactory client)

## Scope
Mirror the booktutor client's Knowledge Base library entry point into the
reactory client config (`kb.LibraryHome@1.0.0`) and prove it is reachable:
left-nav entry -> /library -> `library-category-home` -> `kb.LibraryHome@1.0.0`.

## Test Scenarios
- [x] Scenario 1: `library-category-home` exists with the booktutor key, path
      convention (`/library/:category?/:subcategory?/?search=:searchTerm?`),
      roles `['USER']`, `public: false`, `exact: false` and FQN
      `kb.LibraryHome@1.0.0`.
- [x] Scenario 2: it is the only `/library` route (nothing shadows it) and is a
      prefix route, so the `/library` menu link resolves into it.
- [x] Scenario 3: `componentProps` carries the same `mode: 'view'` +
      route/query substitution shape booktutor passes, and is JSON-serialisable.
- [x] Scenario 4: exactly one top-level left-nav entry for `/library`, with the
      `book` icon and the `reactory:reactory.menu.library` label key.
- [x] Scenario 5: the menu entry and the route gate on the same roles, and that
      role set does not rely on the booktutor-only `LIBRARY` role.
- [x] Scenario 6: no duplicate route key and no new duplicate path + exact pair.

## Out of scope (asserted elsewhere)
- `organizationRoutes.test.ts` pins the complete route-path set; the one added
  path is recorded there.

## Coverage Targets
- Target: 80% minimum
- Current: config-only change; the guard suite asserts every branch of the new
  declarations (route fields, menu entry, role agreement).

## Test Results
- [ ] Tests run (see report.json for command, exit code and counts)
- [ ] Plan updated with results
