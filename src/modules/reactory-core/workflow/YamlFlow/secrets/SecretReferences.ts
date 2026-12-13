/**
 * Secret references in YAML workflow definitions and run inputs.
 *
 * Two forms refer to a secret in the keychain of the user a run belongs to:
 *
 *   - `${secrets.NAME}` in a step's configuration. Names may contain dots, so
 *     everything after `secrets.` is the name: `${secrets.github.token}` names
 *     the secret `github.token`.
 *   - `{ "$secret": "NAME" }` as a value in a run's inputs, including a
 *     schedule's properties. The marker, never the value, is what the run's data
 *     holds. A step template that resolves an input whose value is (or contains)
 *     a marker receives the secret in its place.
 *
 * This file only reads definitions and inputs. It never touches the keychain,
 * so the save-time validator and the run-time adapter can share it.
 */

import { SECRET_NAME_PATTERN } from '../../../services/Keychain/validation';

/** Key of a secret marker in run inputs. */
export const SECRET_MARKER_KEY = '$secret';

/** A secret marker as it appears in run inputs. */
export interface SecretMarker {
  $secret: string;
}

/** Same pattern as the template resolver in BaseYamlStep. */
const TEMPLATE_EXPRESSION = /\$\{([^}]+)\}/g;

/** A complete, well-formed reference: `secrets.` followed by a valid name. */
const SECRET_REFERENCE = /^secrets\.(.+)$/;

/** `secrets` used as a root name anywhere in an expression part. */
const SECRET_ROOT = /(^|[^.\w$])secrets\s*(\.|\[|$)/;

/** An input path in a template part, as BaseYamlStep resolves it. */
const INPUT_REFERENCE = /^(?:input|inputs)\.(.+)$/;

/** What the engine and the save-time check need from the step registry. */
export interface ISecretAcceptanceLookup {
  /** Whether the step type may refer to secrets; false for an unknown type. */
  acceptsSecrets(stepType: string): boolean;
}

/**
 * Whether a piece of expression text uses `secrets` as a root name, as in a
 * condition or loop expression (`secrets.TOKEN === 'x'`). Such an expression
 * can never read a secret; the save-time check reports it.
 */
export function usesSecretsRoot(text: string): boolean {
  return typeof text === 'string' && SECRET_ROOT.test(text);
}

/** Whether a name is one the keychain accepts. */
export function isValidSecretReferenceName(name: unknown): name is string {
  return typeof name === 'string' && SECRET_NAME_PATTERN.test(name);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

/**
 * Whether a value is meant as a secret marker: a plain object with an own
 * `$secret` key. A marker with other keys, or whose name is not valid, is still
 * a marker (so it is never passed on as data), but `secretMarkerName` refuses it.
 */
export function isSecretMarker(value: unknown): value is SecretMarker {
  return isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, SECRET_MARKER_KEY);
}

/** The name a marker refers to, or null when the marker is malformed. */
export function secretMarkerName(marker: SecretMarker): string | null {
  const keys = Object.keys(marker);
  if (keys.length !== 1) return null;
  const name = marker[SECRET_MARKER_KEY];
  return isValidSecretReferenceName(name) ? name : null;
}

/** Visit every marker inside a value (the value itself included). */
export function forEachSecretMarker(value: unknown, visit: (marker: SecretMarker) => void): void {
  const seen = new Set<object>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object' || seen.has(node as object)) return;
    if (isSecretMarker(node)) {
      visit(node);
      return;
    }
    seen.add(node as object);
    if (Array.isArray(node)) node.forEach(walk);
    else if (isPlainObject(node)) Object.values(node).forEach(walk);
    seen.delete(node as object);
  };
  walk(value);
}

/**
 * Visit every marker inside a value with its path: `basePath` followed by the
 * keys from the value down to the marker (array indices as text).
 */
export function forEachSecretMarkerAt(
  value: unknown,
  basePath: string[],
  visit: (marker: SecretMarker, path: string[]) => void,
): void {
  const seen = new Set<object>();
  const walk = (node: unknown, path: string[]): void => {
    if (!node || typeof node !== 'object' || seen.has(node as object)) return;
    if (isSecretMarker(node)) {
      visit(node, path);
      return;
    }
    seen.add(node as object);
    if (Array.isArray(node)) node.forEach((item, index) => walk(item, [...path, String(index)]));
    else if (isPlainObject(node)) Object.entries(node).forEach(([key, item]) => walk(item, [...path, key]));
    seen.delete(node as object);
  };
  walk(value, basePath);
}

/** Whether a value is, or contains, a secret marker. */
export function containsSecretMarker(value: unknown): boolean {
  let found = false;
  forEachSecretMarker(value, () => {
    found = true;
  });
  return found;
}

/**
 * Read a dotted input path the way BaseYamlStep.resolveExpression does, so the
 * pre-resolution finds exactly the markers the step's templates will reach.
 */
export function readInputPath(inputs: unknown, path: string): unknown {
  let current: any = inputs;
  for (const key of path.split('.')) {
    if (current && typeof current === 'object' && key in current) {
      current = current[key];
    } else {
      return undefined;
    }
  }
  return current;
}

/** What one template string refers to. */
export interface TemplateSecretScan {
  /** Well-formed `${secrets.NAME}` names, in order of appearance, without duplicates. */
  names: string[];
  /** Expression parts that use `secrets` but are not a well-formed reference. */
  malformed: string[];
  /** Input paths (`input.x.y` → `x.y`) the template reads. */
  inputPaths: string[];
}

function pushUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

/**
 * Scan one string for secret references and input reads. The template is split
 * the way BaseYamlStep resolves it: each `${...}`, then each `||` alternative.
 */
export function scanTemplateString(template: string, into?: TemplateSecretScan): TemplateSecretScan {
  const scan: TemplateSecretScan = into || { names: [], malformed: [], inputPaths: [] };
  if (typeof template !== 'string' || !template.includes('${')) return scan;
  TEMPLATE_EXPRESSION.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_EXPRESSION.exec(template)) !== null) {
    for (const rawPart of match[1].split('||')) {
      const part = rawPart.trim();
      const reference = part.match(SECRET_REFERENCE);
      if (reference) {
        if (isValidSecretReferenceName(reference[1])) pushUnique(scan.names, reference[1]);
        else pushUnique(scan.malformed, part);
        continue;
      }
      if (SECRET_ROOT.test(part)) {
        pushUnique(scan.malformed, part);
        continue;
      }
      const input = part.match(INPUT_REFERENCE);
      if (input) pushUnique(scan.inputPaths, input[1]);
    }
  }
  return scan;
}

/** Keys that hold child steps; a step's own references never include its children's. */
const CHILD_STEP_KEYS = new Set(['steps', 'thenSteps', 'elseSteps', 'compensate', 'compensateSteps', 'branches']);

/**
 * Every string in a step's own definition, leaving out its child steps (a
 * container's children are separate steps with their own references). `inputs`
 * may be the JSON string the designer stores; it is read as an object when it
 * parses.
 */
export function forEachStepString(step: Record<string, any>, visit: (value: string) => void): void {
  const seen = new Set<object>();
  const walk = (node: unknown, skipChildLists: boolean): void => {
    if (typeof node === 'string') {
      visit(node);
      return;
    }
    if (!node || typeof node !== 'object' || seen.has(node as object)) return;
    seen.add(node as object);
    if (Array.isArray(node)) {
      node.forEach((item) => walk(item, false));
    } else {
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (skipChildLists && CHILD_STEP_KEYS.has(key)) continue;
        if (skipChildLists && (key === 'config' || key === 'inputs')) {
          walkHolder(value);
          continue;
        }
        walk(value, false);
      }
    }
    seen.delete(node as object);
  };
  const walkHolder = (value: unknown): void => {
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === 'object') {
          walk(parsed, !Array.isArray(parsed));
          return;
        }
      } catch {
        /* not JSON: scan it as text */
      }
      visit(value);
      return;
    }
    walk(value, !!value && typeof value === 'object' && !Array.isArray(value));
  };
  walk(step, true);
}

/** The secret references in one step's own definition. */
export function scanStepTemplates(step: Record<string, any>): TemplateSecretScan {
  const scan: TemplateSecretScan = { names: [], malformed: [], inputPaths: [] };
  forEachStepString(step, (value) => scanTemplateString(value, scan));
  return scan;
}

/** What a step refers to once the run's inputs are known. */
export interface StepSecretReferences {
  /** Names from `${secrets.NAME}` in the step's configuration. */
  templateNames: string[];
  /** Names from markers the step's input reads reach. */
  inputNames: string[];
  /** Each well-formed marker the step's input reads reach, with its path in the run's inputs. */
  inputMarkers: Array<{ path: string[]; name: string }>;
  /** Every distinct name the step needs, templates first. */
  names: string[];
  /** Malformed references: template parts, and markers without a valid name. */
  malformed: string[];
}

/**
 * The secrets a step will need when it runs with the given inputs: its own
 * `${secrets.NAME}` references, and the markers reachable through every
 * `${input.PATH}` it reads.
 */
export function collectStepSecretReferences(
  step: Record<string, any>,
  inputs: unknown,
): StepSecretReferences {
  const scan = scanStepTemplates(step);
  const inputNames: string[] = [];
  const inputMarkers: Array<{ path: string[]; name: string }> = [];
  const malformed = [...scan.malformed];
  for (const path of scan.inputPaths) {
    forEachSecretMarkerAt(readInputPath(inputs, path), path.split('.'), (marker, at) => {
      const name = secretMarkerName(marker);
      if (name) {
        pushUnique(inputNames, name);
        if (!inputMarkers.some((known) => known.name === name && known.path.join('\u0000') === at.join('\u0000'))) {
          inputMarkers.push({ path: at, name });
        }
      } else pushUnique(malformed, `input.${path}`);
    });
  }
  const names = [...scan.names];
  inputNames.forEach((name) => pushUnique(names, name));
  return { templateNames: scan.names, inputNames, inputMarkers, names, malformed };
}
