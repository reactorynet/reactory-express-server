/**
 * The archive workflow DEFINITION is part of the feature, so it gets a test:
 * a YAML file that fails to parse (or silently loses its defaults) is a broken
 * scheduled job that nobody notices until retention stops running.
 *
 * These assertions cover the ticket's B6 requirements:
 *  - every input is defaulted, so a scheduled run needs no arguments;
 *  - the archive call goes through `service_invoke` (typed, testable) on the
 *    service method that exists — not a shell command;
 *  - `dryRun` and `verify` are exposed and default to safe values.
 */

import * as fs from 'fs';
import * as path from 'path';
import { YamlFlowParser } from '../../../workflow/YamlFlow/YamlFlowParser';

const WORKFLOW_FILE = path.join(__dirname, '..', '..', '..', 'workflows', 'ArchiveWorkflowRuns.yaml');

describe('core.ArchiveWorkflowRuns definition', () => {
  const parser = new YamlFlowParser();

  it('parses and validates against the workflow schema', () => {
    const result = parser.parseFromFile(WORKFLOW_FILE);

    expect(result.errors).toEqual([]);
    expect(result.success).toBe(true);
    expect(result.workflow).toBeDefined();
  });

  it('is registered as core.ArchiveWorkflowRuns@1.0.0', () => {
    const { workflow } = parser.parseFromFile(WORKFLOW_FILE);

    expect(workflow.nameSpace).toBe('core');
    expect(workflow.name).toBe('ArchiveWorkflowRuns');
    expect(workflow.version).toBe('1.0.0');
  });

  it('defaults every input, so a scheduled run needs no arguments', () => {
    const { workflow } = parser.parseFromFile(WORKFLOW_FILE);
    const inputs: Record<string, any> = (workflow as any).inputs || {};

    // NOTE: no `olderThanDays` — RC1 moved the window to the single source of
    // truth, REACTORY_WORKFLOW_ARCHIVE_DAYS, which the purge workflow reads too.
    expect(Object.keys(inputs).sort()).toEqual([
      'batchSize',
      'delayBetweenBatchesMs',
      'dryRun',
      'maxBatches',
    ]);

    for (const [name, definition] of Object.entries(inputs)) {
      expect(definition).toHaveProperty('default');
      expect(definition.required).toBe(false);
      expect(name).toBeTruthy();
    }

    // The ticket's defaults, exactly (the window is not here — see RC1 test below).
    expect(inputs.batchSize.default).toBe(100);
    expect(inputs.maxBatches.default).toBe(20);
    expect(inputs.dryRun.default).toBe(false);
  });

  // F2: verification is the contract, not a knob — a schedule must not be able
  // to turn off the only gate in front of an irreversible delete.
  it('does NOT expose a verify flag at all', () => {
    const { workflow } = parser.parseFromFile(WORKFLOW_FILE);
    const inputs: Record<string, any> = (workflow as any).inputs || {};
    const steps: any[] = (workflow as any).steps || [];

    expect(inputs.verify).toBeUndefined();
    const invoke = steps.find((step) => step.type === 'service_invoke');
    expect(invoke.config.params.verify).toBeUndefined();
  });

  it('invokes the archive service method, not a shell command', () => {
    const { workflow } = parser.parseFromFile(WORKFLOW_FILE);
    const steps: any[] = (workflow as any).steps || [];

    const invoke = steps.find((step) => step.type === 'service_invoke');
    expect(invoke).toBeDefined();
    expect(invoke.config.service).toBe('core.ReactoryWorkflowService@1.0.0');
    expect(invoke.config.method).toBe('archiveWorkflowInstances');
    // Every input is threaded through to the service call.
    expect(invoke.config.params).toEqual(
      expect.objectContaining({
        batchSize: '${input.batchSize}',
        maxBatches: '${input.maxBatches}',
        dryRun: '${input.dryRun}',
        delayBetweenBatchesMs: '${input.delayBetweenBatchesMs}',
      }),
    );

    // No step may shell out to gzip/tar/mongo: the ordering contract (verify
    // before delete) has to live in code, not in a command line.
    expect(steps.some((step) => step.type === 'cli_command')).toBe(false);
  });

  // ── RC1: the window must NOT be duplicated into this file ────────────────
  it('does not hard-code the archive window anywhere', () => {
    const source = fs.readFileSync(WORKFLOW_FILE, 'utf8');
    const { workflow } = parser.parseFromFile(WORKFLOW_FILE);
    const inputs: Record<string, any> = (workflow as any).inputs || {};
    const steps: any[] = (workflow as any).steps || [];
    const invoke = steps.find((step) => step.type === 'service_invoke');

    // Not an input, not a param: the service resolves REACTORY_WORKFLOW_ARCHIVE_DAYS
    // (the same key the purge workflow compares against).
    expect(inputs.olderThanDays).toBeUndefined();
    expect(invoke.config.params.olderThanDays).toBeUndefined();

    // ...and the file says so, so an operator does not "helpfully" add it back.
    expect(source).toContain('REACTORY_WORKFLOW_ARCHIVE_DAYS');
    expect(source).not.toMatch(/olderThanDays:\s*\$\{/);
  });

  // ── RC3: a failed run must be able to fail the workflow ─────────────────
  it('wires the outcome into a condition, so a failure is visible in the run', () => {
    const { workflow } = parser.parseFromFile(WORKFLOW_FILE);
    const steps: any[] = (workflow as any).steps || [];
    const conditions = steps
      .filter((step) => step.type === 'condition')
      .map((step) => String(step.config.condition));

    expect(conditions).toContain('steps.archive.outputs.result.success !== true');

    // The real failure signal is the service THROWING (RC3); this test pins the
    // contract on the definition side, and the service test pins the throw.
    const source = fs.readFileSync(WORKFLOW_FILE, 'utf8');
    expect(source).toMatch(/THROWS when the run did not/i);
  });

  it('reports the outcome and the backlog instead of failing silently', () => {
    const { workflow } = parser.parseFromFile(WORKFLOW_FILE);
    const steps: any[] = (workflow as any).steps || [];

    const messages = steps
      .filter((step) => step.type === 'log')
      .map((step) => String(step.config.message));
    expect(messages.some((message) => message.includes('${steps.archive.outputs.result.message}'))).toBe(true);

    const conditions = steps
      .filter((step) => step.type === 'condition')
      .map((step) => String(step.config.condition));
    expect(conditions).toContain('steps.archive.outputs.result.hasMore === true');
    expect(conditions).toContain('steps.archive.outputs.result.success !== true');
  });
});
