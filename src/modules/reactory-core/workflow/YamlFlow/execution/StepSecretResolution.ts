/**
 * Pre-resolution of the secrets a step refers to.
 *
 * Template resolution is synchronous, so the engine adapter resolves every
 * secret a step needs before the step runs: `resolveStepSecrets` reads the
 * step's references (its own `${secrets.NAME}` and the input markers its
 * templates reach), checks the step type accepts secrets, and reads each value
 * from the keychain of the run's own identity.
 *
 * Whose keychain: the user and client stamped on the run (`__identity`, rebuilt
 * into the step's Reactory context). A shared workflow therefore never reads
 * its author's secrets. A run whose identity names no user has no keychain, and
 * a reference in it fails the step.
 *
 * The keychain capability is issued here, at module level, and never leaves
 * this file: not on a context, not in workflow data, not in a return value.
 */

import type Reactory from '@reactorynet/reactory-core';
import { issueUserKeychainCapability } from '../../../services/Keychain/capability';
import { USER_KEYCHAIN_SERVICE_ID, isUserKeychainError } from '../../../services/Keychain/errors';
import type UserKeychainService from '../../../services/Keychain/UserKeychainService';
import type { WorkflowIdentity } from './YamlFlowRuntime';
import { namesWorkflowUser, userIdOf } from './WorkflowIdentity';
import { ISecretAcceptanceLookup, collectStepSecretReferences } from '../secrets/SecretReferences';
import { MIN_SECRET_LENGTH } from '../secrets/StepSecrets';

/** Audited as the holder of every resolve the engine makes. */
export const WORKFLOW_SECRETS_HOLDER = 'core.workflow-secrets';

const KEYCHAIN = issueUserKeychainCapability(WORKFLOW_SECRETS_HOLDER);

/** Longest purpose field the keychain accepts. */
const MAX_PURPOSE_FIELD = 200;


export interface StepSecretRun {
  /** The YAML step definition. */
  step: Record<string, any>;
  /** The run's inputs (markers, never values). */
  inputs: unknown;
  /** The identity stamped on the run. */
  identity?: WorkflowIdentity | null;
  /** The context rebuilt from that identity. */
  reactoryContext?: Reactory.Server.IReactoryContext | null;
  registry: ISecretAcceptanceLookup;
  /** Named in the keychain's audit record. */
  purpose: {
    workflowId?: string;
    instanceId?: string;
    scheduleId?: string;
  };
}

export type StepSecretResolution =
  | { ok: true; values: Map<string, string> }
  | { ok: false; message: string };

const clip = (value: unknown): string | undefined => {
  if (value === null || value === undefined) return undefined;
  const text = String(value).trim();
  return text ? text.slice(0, MAX_PURPOSE_FIELD) : undefined;
};

const quoteNames = (names: string[]): string => names.map((name) => `"${name}"`).join(', ');

/**
 * Resolve the secrets a step refers to. `{ ok: true, values }` with an empty
 * map when the step refers to none; otherwise every value, or a message that
 * names the secret that failed and never a value.
 */
export async function resolveStepSecrets(run: StepSecretRun): Promise<StepSecretResolution> {
  const { step, registry } = run;
  const references = collectStepSecretReferences(step, run.inputs);
  const stepType = String(step.type);

  if (references.malformed.length > 0) {
    return {
      ok: false,
      message:
        `Malformed secret reference ${references.malformed.map((part) => `"${part}"`).join(', ')}. ` +
        'Refer to a secret as ${secrets.NAME}, or pass { "$secret": "NAME" } as an input value.',
    };
  }
  if (references.names.length === 0) return { ok: true, values: new Map() };

  if (!registry.acceptsSecrets(stepType)) {
    return {
      ok: false,
      message:
        `The "${stepType}" step type does not accept secrets, but this step refers to ${quoteNames(references.names)}. ` +
        'Only steps that send a secret to another system (such as api_call) may use one.',
    };
  }

  if (!namesWorkflowUser(run.identity)) {
    return {
      ok: false,
      message:
        `This run has no user, so it has no keychain to read secret ${quoteNames(references.names)} from. ` +
        'Secrets resolve against the keychain of the user a run belongs to.',
    };
  }

  const context: any = run.reactoryContext;
  const userId = userIdOf(context?.user);
  const clientId = context?.partner?._id ? String(context.partner._id) : undefined;
  if (!userId || !clientId) {
    return {
      ok: false,
      message:
        `This run has no ${userId ? 'client' : 'user'} in its context, so secret ${quoteNames(references.names)} ` +
        'cannot be read from a keychain.',
    };
  }

  const keychain = context?.getService?.(USER_KEYCHAIN_SERVICE_ID) as UserKeychainService | undefined;
  if (!keychain || typeof keychain.resolve !== 'function') {
    return { ok: false, message: `The keychain service (${USER_KEYCHAIN_SERVICE_ID}) is not available.` };
  }

  const values = new Map<string, string>();
  for (const name of references.names) {
    let value: string;
    try {
      value = await keychain.resolve(KEYCHAIN, {
        owner: { userId, clientId },
        name,
        purpose: {
          reason: 'workflow step secret reference',
          workflowId: clip(run.purpose.workflowId),
          instanceId: clip(run.purpose.instanceId),
          scheduleId: clip(run.purpose.scheduleId),
          stepId: clip(step.id),
        },
      });
    } catch (error) {
      if (isUserKeychainError(error) && error.code === 'NOT_FOUND') {
        return {
          ok: false,
          message: `Secret "${name}" is not in the keychain of the user this run belongs to.`,
        };
      }
      const code = isUserKeychainError(error) ? error.code : 'INTERNAL';
      return { ok: false, message: `Secret "${name}" could not be read from the keychain (${code}).` };
    }
    if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) {
      return {
        ok: false,
        message:
          `Secret "${name}" is shorter than ${MIN_SECRET_LENGTH} characters. A value that short cannot be ` +
          'kept out of the run\'s data reliably, so it is not used; store a longer value.',
      };
    }
    values.set(name, value);
  }
  return { ok: true, values };
}
