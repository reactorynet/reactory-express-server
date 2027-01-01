/**
 * Suites that need infrastructure the unit pass does not have.
 *
 * These are categorised, not quarantined. Quarantine says "this suite is broken
 * and is excluded until someone fixes it"; this list says "this suite is working
 * as designed and is excluded because of what it requires". Each entry below
 * boots the full server, opens a listening port, or reads and writes a live
 * database, so it cannot pass in a unit run by construction - mocking away the
 * infrastructure would leave nothing worth asserting.
 *
 * `jest.config.ts` (the unit pass, and therefore `yarn test` and `yarn test:ci`)
 * ignores every suite listed here. `jest.integration.config.ts` runs exactly
 * these, via `yarn test:integration`. See test/README.md.
 *
 * Add a suite here when it needs a live external dependency; fix it instead when
 * it only appears to.
 */
const INTEGRATION_SUITES = [
  {
    path: 'src/authentication/strategies/google/GoogleStrategy.spec.ts',
    needs: 'a live MongoDB and a free TCP port for the full ReactoryServer to listen on (:4000)',
  },
  {
    path: 'src/modules/reactory-classroom/tests/unit/seed_apex.test.ts',
    needs: 'a live MongoDB and Postgres. It seeds a committed fixture into the booktutor tenant, then removes the rows, users and ReactoryClient it created, so it can be re-run; it still writes to whatever database it is pointed at, so do not aim it at production.',
  },
  {
    path: 'src/modules/reactory-core/routes/useraccount/__tests__/acceptance/transactionalEmail.acceptance.test.ts',
    needs: 'a live MongoDB (a DISPOSABLE one: the suite creates and deletes its own documents) for the E5 transactional-email acceptance matrix. Point it at one with TRANSACTIONAL_EMAIL_MONGO_URI; it defaults to mongodb://127.0.0.1:27017/reactory-transactional-email-acceptance.',
  },
  {
    path: 'src/modules/reactory-core/workflow/definitions/__tests__/WorkflowDefinitionStore.mongo.test.ts',
    needs: 'a live MongoDB, from WORKFLOW_DEFINITION_STORE_MONGO_URI or else MONGOOSE. It runs the workflow definition store scenarios against the real reactory_workflow_definitions collection, creating its indexes, and deletes only the documents it wrote (by client ids generated for the run).',
  },
  {
    path: 'src/modules/reactory-core/workflow/definitions/__tests__/UserWorkflowDefinitions.mongo.test.ts',
    needs: 'a live MongoDB, from WORKFLOW_DEFINITION_STORE_MONGO_URI or else MONGOOSE. It connects to a database created for the run (reactory-user-definitions-<random>), never the one the URI names, runs the scenarios of the runner\'s user-owned definition loader and sync pass against a real reactory_workflow_definitions collection there, and drops that database at the end.',
  },
  {
    path: 'src/modules/reactory-core/workflow/approvals/__tests__/StepApprovalStore.mongo.test.ts',
    needs: 'a live MongoDB (7), from WORKFLOW_STEP_APPROVAL_STORE_MONGO_URI or else MONGOOSE. It connects to a database created for the run (reactory-step-approvals-<random>), never the one the URI names, runs the step approval store scenarios against a real reactory_workflow_step_approvals collection there, including simultaneous changes of one request, and drops that database at the end.',
  },
  {
    path: 'src/modules/reactory-core/workflow/LifecycleManager/__tests__/mongoInitiatorQuery.mongo.test.ts',
    needs: 'a live MongoDB, from WORKFLOW_INSTANCE_SCOPE_MONGO_URI or else MONGOOSE. It connects to a database created for the run (reactory-instance-scope-<random>), never the one the URI names, seeds workflow instances through the real workflow-es MongoDB provider, checks the run-list initiator filter and its indexes, and drops that database at the end.',
  },
  {
    path: 'src/modules/reactory-core/services/Keychain/__tests__/UserKeychainService.mongo.test.ts',
    needs: 'a live MongoDB, from USER_KEYCHAIN_MONGO_URI or else MONGOOSE. It runs the keychain and rotation scenarios against the real reactory_user_keychain_secrets collection, creating its indexes, with keys generated for the run, and deletes only the documents it wrote (by user ids generated for the run). Rotation reads other records but cannot decrypt them, so it never writes them.',
  },
  {
    path: 'src/modules/reactory-core/workflow/Scheduler/__tests__/ScheduleStore.mongo.test.ts',
    needs: 'a live MongoDB, from WORKFLOW_SCHEDULE_STORE_MONGO_URI or else MONGOOSE. It connects to a database created for the run (reactory-schedule-store-<random>), never the one the URI names, runs the schedule store and scheduler scenarios against real reactory_workflow_schedules and SchedulerLock collections there, and drops that database at the end.',
  },
  {
    path: 'src/modules/reactory-core/services/Workflow/__tests__/ReactoryWorkflowService.ownedSchedules.mongo.test.ts',
    needs: 'a live MongoDB, from WORKFLOW_SCHEDULE_STORE_MONGO_URI or else MONGOOSE. It connects to a database created for the run (reactory-owned-schedules-<random>), never the one the URI names, runs the personal schedule scenarios of the workflow service against a real reactory_workflow_schedules collection there, and drops that database at the end.',
  },
  {
    path: 'src/modules/reactory-core/services/Workflow/__tests__/ReactoryWorkflowService.userDefinitions.mongo.test.ts',
    needs: 'a live MongoDB, from WORKFLOW_DEFINITION_STORE_MONGO_URI or else MONGOOSE. It connects to a database created for the run (reactory-user-workflows-<random>), never the one the URI names, runs the user-owned workflow definition scenarios of the workflow service against a real reactory_workflow_definitions collection there, and drops that database at the end.',
  },
  {
    path: 'src/modules/reactory-core/services/Workflow/__tests__/ReactoryWorkflowService.userPromotion.mongo.test.ts',
    needs: 'a live MongoDB, from WORKFLOW_DEFINITION_STORE_MONGO_URI or else MONGOOSE. It connects to a database created for the run (reactory-user-promotion-<random>), never the one the URI names, runs the promotion scenarios of the workflow service against a real reactory_workflow_definitions collection there, and drops that database at the end.',
  },
];

// Both projects derive their patterns from this list, so a path that is not a
// literal breaks the guarantee that they cannot overlap: the ignore side is a
// regex (escaped) while the testMatch side is a glob (not). Reject such a path
// here rather than letting a suite silently fall into both projects, or neither.
for (const { path } of INTEGRATION_SUITES) {
  if (/[*?[\]{}]/.test(path)) {
    throw new Error(
      `Integration suite path contains a glob metacharacter: ${path}. ` +
        'The ignore and testMatch patterns are derived from it in different ' +
        'languages and would no longer agree.',
    );
  }
}

const escapeForRegex = (pattern) => pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `testPathIgnorePatterns` entries (regex) that exclude every integration suite.
 * Used by the unit config.
 */
const integrationIgnorePatterns = () =>
  INTEGRATION_SUITES.map(({ path }) => `<rootDir>/${escapeForRegex(path)}$`);

/**
 * `testMatch` entries (literal glob paths) that select every integration suite.
 * Used by the integration config.
 */
const integrationTestMatch = () => INTEGRATION_SUITES.map(({ path }) => `<rootDir>/${path}`);

module.exports = { INTEGRATION_SUITES, integrationIgnorePatterns, integrationTestMatch };
