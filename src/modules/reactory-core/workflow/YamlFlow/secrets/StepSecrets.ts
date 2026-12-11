/**
 * The secret values one step may read, and the redactor that keeps them out of
 * everything the run stores or logs.
 *
 * The engine adapter (execution/YamlStepBody.ts) resolves the secrets a step
 * refers to before the step runs and hands them to the step as a
 * `StepSecretValues` on its execution context. That object lives only as long
 * as the step's execution: it is never written to the run's data, and it
 * serialises to nothing useful (`toJSON`, `util.inspect`), so a step that
 * dumps its context by mistake still writes no value.
 *
 * After the step, the adapter passes every output, metadata object, error
 * message and log line through the same `SecretRedactor`.
 *
 * Short values. A value is replaced wherever it occurs, as a substring. For a
 * very short value that would rewrite unrelated text (a three-letter secret
 * would be cut out of every word that contains it), and a value that cannot be
 * replaced everywhere cannot be kept out of the run's data. So a secret shorter
 * than MIN_SECRET_LENGTH characters is refused: the step fails with a message
 * that names the secret and says why, and the value is never handed to it.
 */

import { inspect } from 'util';
import { isSecretMarker, secretMarkerName } from './SecretReferences';

/** Shortest secret value a step may use; shorter ones are refused (see above). */
export const MIN_SECRET_LENGTH = 8;

/** What replaces a secret value in stored and logged text. */
export function secretPlaceholder(name: string): string {
  return `[secret:${name}]`;
}

/** The forms a value can take in text a step produces. */
function variantsOf(value: string): string[] {
  const variants = new Set<string>([value]);
  // Inside a JSON string (a body or a logged object).
  variants.add(JSON.stringify(value).slice(1, -1));
  // In a URL (a query parameter, a path segment).
  try {
    variants.add(encodeURIComponent(value));
  } catch {
    /* lone surrogate: no encoded form */
  }
  // Base64 on its own (a header value encoded by the step).
  variants.add(Buffer.from(value, 'utf8').toString('base64'));
  variants.add(Buffer.from(value, 'utf8').toString('base64').replace(/=+$/, ''));
  return Array.from(variants).filter((variant) => variant.length >= MIN_SECRET_LENGTH);
}

interface RedactionEntry {
  text: string;
  replacement: string;
}

/** Replaces secret values, in any of their common encodings, with a placeholder. */
export class SecretRedactor {
  #entries: RedactionEntry[] = [];

  /** Add a value to redact, under the name the placeholder shows. */
  public add(name: string, value: string): void {
    if (typeof value !== 'string' || value.length === 0) return;
    const replacement = secretPlaceholder(name);
    for (const text of variantsOf(value)) {
      if (!this.#entries.some((entry) => entry.text === text)) {
        this.#entries.push({ text, replacement });
      }
    }
    // Longest first, so a value that contains another is replaced whole.
    this.#entries.sort((a, b) => b.text.length - a.text.length);
  }

  /** Whether there is anything to redact. */
  public get active(): boolean {
    return this.#entries.length > 0;
  }

  /** Whether a string holds any value this redactor knows. */
  public contains(text: string): boolean {
    return typeof text === 'string' && this.#entries.some((entry) => text.includes(entry.text));
  }

  public redactString(text: string): string {
    if (typeof text !== 'string' || !this.active) return text;
    let result = text;
    for (const entry of this.#entries) {
      if (result.includes(entry.text)) result = result.split(entry.text).join(entry.replacement);
    }
    return result;
  }

  /** A redacted copy of a value: strings and object keys, at any depth. */
  public redactValue<T>(value: T): T {
    if (!this.active) return value;
    const seen = new WeakMap<object, any>();
    const copy = (node: any): any => {
      if (typeof node === 'string') return this.redactString(node);
      if (!node || typeof node !== 'object') return node;
      if (seen.has(node)) return seen.get(node);
      if (Array.isArray(node)) {
        const out: any[] = [];
        seen.set(node, out);
        node.forEach((item) => out.push(copy(item)));
        return out;
      }
      if (node instanceof Date) return node;
      if (node instanceof Error) return this.redactError(node);
      const out: Record<string, any> = {};
      seen.set(node, out);
      for (const [key, item] of Object.entries(node)) out[this.redactString(key)] = copy(item);
      return out;
    };
    return copy(value);
  }

  /**
   * Redact a value in place: every string property and array element, and
   * every object key, at any depth. Used on the run's own data, which the
   * engine persists by reference.
   */
  public redactInPlace(value: unknown): void {
    if (!this.active) return;
    const seen = new Set<object>();
    const walk = (node: any): void => {
      if (!node || typeof node !== 'object' || seen.has(node) || node instanceof Date) return;
      seen.add(node);
      if (Array.isArray(node)) {
        for (let index = 0; index < node.length; index += 1) {
          if (typeof node[index] === 'string') node[index] = this.redactString(node[index]);
          else walk(node[index]);
        }
        return;
      }
      for (const key of Object.keys(node)) {
        let item = node[key];
        if (typeof item === 'string') {
          item = this.redactString(item);
          node[key] = item;
        } else {
          walk(item);
        }
        const safeKey = this.redactString(key);
        if (safeKey !== key) {
          delete node[key];
          node[safeKey] = item;
        }
      }
    };
    walk(value);
  }

  /** The same error, or a copy whose message and stack hold no value. */
  public redactError<E>(error: E): E | Error {
    if (!(error instanceof Error) || !this.active) return error;
    const messageHasValue = this.contains(error.message);
    const stackHasValue = typeof error.stack === 'string' && this.contains(error.stack);
    if (!messageHasValue && !stackHasValue) return error;
    const safe = new Error(this.redactString(error.message));
    safe.name = error.name;
    if (typeof error.stack === 'string') safe.stack = this.redactString(error.stack);
    return safe;
  }

  public toJSON(): Record<string, never> {
    return {};
  }

  public [inspect.custom](): string {
    return '[SecretRedactor]';
  }
}

/**
 * The secrets one step may read. Only the engine adapter creates one, after it
 * has resolved the step's references through the keychain.
 */
export class StepSecretValues {
  #values: Map<string, string>;

  #redactor: SecretRedactor;

  constructor(values: Map<string, string>, redactor: SecretRedactor) {
    this.#values = new Map(values);
    this.#redactor = redactor;
  }

  public has(name: string): boolean {
    return this.#values.has(name);
  }

  public get(name: string): string | undefined {
    return this.#values.get(name);
  }

  /** Names available to the step. */
  public names(): string[] {
    return Array.from(this.#values.keys());
  }

  /**
   * Register a value the step derived from a secret (for example the base64
   * credentials of a basic auth header), so it is redacted as well.
   */
  public protect(value: string, name = 'derived'): void {
    if (typeof value === 'string' && value.length >= MIN_SECRET_LENGTH) this.#redactor.add(name, value);
  }

  public toJSON(): Record<string, never> {
    return {};
  }

  public [inspect.custom](): string {
    return '[StepSecretValues]';
  }
}

/** A secret reference a step cannot satisfy. The message names the secret, never a value. */
export class SecretReferenceError extends Error {
  public readonly code = 'SECRET_REFERENCE';

  constructor(message: string) {
    super(message);
    this.name = 'SecretReferenceError';
  }
}

/** What BaseYamlStep needs from its context to read secrets. */
export interface SecretReadingContext {
  secrets?: StepSecretValues;
}

/**
 * The value of a secret the step refers to. Throws when the step was not given
 * it: the adapter resolves every reference before the step runs, so a missing
 * one means the step does not accept secrets or is running outside the engine.
 */
export function readStepSecret(context: SecretReadingContext | undefined, name: string): string {
  const secrets = context?.secrets;
  if (secrets instanceof StepSecretValues && secrets.has(name)) {
    return secrets.get(name) as string;
  }
  throw new SecretReferenceError(
    `Secret "${name}" is not available to this step. Secrets are resolved only for steps that accept them, ` +
      'when the workflow runs on the engine.',
  );
}

/**
 * A value with every secret marker in it replaced by the secret it names. The
 * value itself is returned when it holds no marker.
 */
export function revealSecretMarkers(value: unknown, context: SecretReadingContext | undefined): any {
  if (!value || typeof value !== 'object') return value;
  const seen = new WeakMap<object, any>();
  let replaced = false;
  const copy = (node: any): any => {
    if (!node || typeof node !== 'object') return node;
    if (isSecretMarker(node)) {
      const name = secretMarkerName(node);
      if (!name) {
        throw new SecretReferenceError(
          'An input holds a malformed secret marker; a marker is { "$secret": "NAME" } and nothing else.',
        );
      }
      replaced = true;
      return readStepSecret(context, name);
    }
    if (seen.has(node)) return seen.get(node);
    if (Array.isArray(node)) {
      const out: any[] = [];
      seen.set(node, out);
      node.forEach((item) => out.push(copy(item)));
      return out;
    }
    if (Object.getPrototypeOf(node) !== Object.prototype && Object.getPrototypeOf(node) !== null) return node;
    const out: Record<string, any> = {};
    seen.set(node, out);
    for (const [key, item] of Object.entries(node)) out[key] = copy(item);
    return out;
  };
  const result = copy(value);
  return replaced ? result : value;
}
