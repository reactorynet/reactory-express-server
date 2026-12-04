# Test plan — retention overlap guard (B5)

Ticket: REACTORY-302016408/20261121/139462751 (Ticket B).
File under test: `src/modules/reactory-core/workflow/ArchiveManager/retentionOverlap.ts`.

## Why

Two retention mechanisms exist and must never run on the same data:

1. the env-gated timer (`WORKFLOW_RETENTION_DAYS`) inside `WorkflowRunner`, and
2. the scheduled `core.ArchiveWorkflowRuns@1.0.0` YAML workflow.

Extracting the decision into a pure function makes the acceptance criterion
"the B5 conflict guard logs on startup when both mechanisms are enabled"
testable without booting a runner. The runner then has no branching logic of its
own: it logs `message` and obeys `timerShouldRun`.

## Cases

1. `WORKFLOW_RETENTION_DAYS` unset / 0 / negative / non-numeric → no conflict,
   timer does not run (the documented default: retention is off).
2. Retention configured, no archive schedule → timer runs, no conflict.
3. Retention configured AND the archive workflow is scheduled → **conflict**,
   timer does not run, and the message names `WORKFLOW_RETENTION_DAYS`,
   `core.ArchiveWorkflowRuns@1.0.0`, and the word DISABLED so an operator can
   find the cause in the startup log.
4. The message reports the configured day count and the schedule count.
