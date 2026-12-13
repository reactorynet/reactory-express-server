/**
 * WP-12: parsing secret references and input markers, redaction, and the
 * secret map a step reads from.
 */
import { inspect } from 'util';
import {
  collectStepSecretReferences,
  containsSecretMarker,
  forEachStepString,
  isSecretMarker,
  scanTemplateString,
  secretMarkerName,
  usesSecretsRoot,
} from '../../secrets/SecretReferences';
import {
  MIN_SECRET_LENGTH,
  SecretRedactor,
  SecretReferenceError,
  StepSecretValues,
  readStepSecret,
  revealSecretMarkers,
} from '../../secrets/StepSecrets';

describe('scanTemplateString', () => {
  it('takes everything after "secrets." as the name, dots included', () => {
    expect(scanTemplateString('Bearer ${secrets.github.token}').names).toEqual(['github.token']);
    expect(scanTemplateString('${secrets.A_1-b.c}').names).toEqual(['A_1-b.c']);
  });

  it('finds every reference once, in order, including || alternatives', () => {
    const scan = scanTemplateString('${secrets.B} ${input.user || secrets.A} ${secrets.B}');
    expect(scan.names).toEqual(['B', 'A']);
    expect(scan.inputPaths).toEqual(['user']);
    expect(scan.malformed).toEqual([]);
  });

  it.each([
    ['${secrets.}', 'secrets.'],
    ['${secrets}', 'secrets'],
    ['${secrets["x"]}', 'secrets["x"]'],
    ['${secrets.has space}', 'secrets.has space'],
    ['${secrets..x}', 'secrets..x'],
    ["${'Bearer ' + secrets.A}", "'Bearer ' + secrets.A"],
    ['${secrets.-x}', 'secrets.-x'],
  ])('reports %s as malformed', (template, part) => {
    const scan = scanTemplateString(template);
    expect(scan.names).toEqual([]);
    expect(scan.malformed).toEqual([part]);
  });

  it('leaves names that only contain "secrets" alone', () => {
    const scan = scanTemplateString('${steps.secrets.outputs.x} ${variables.secretsCount} ${mysecrets.a}');
    expect(scan.names).toEqual([]);
    expect(scan.malformed).toEqual([]);
  });

  it('reads input paths the way the template resolver does', () => {
    expect(scanTemplateString('${inputs.a.b} ${input.c}').inputPaths).toEqual(['a.b', 'c']);
  });
});

describe('usesSecretsRoot', () => {
  it('spots secrets used as a name in an expression', () => {
    expect(usesSecretsRoot("secrets.A === 'x'")).toBe(true);
    expect(usesSecretsRoot('!secrets["A"]')).toBe(true);
    expect(usesSecretsRoot('steps.secrets.ok')).toBe(false);
    expect(usesSecretsRoot('variables.secretsCount > 0')).toBe(false);
  });
});

describe('secret markers', () => {
  it('a marker is a plain object with an own $secret key', () => {
    expect(isSecretMarker({ $secret: 'A' })).toBe(true);
    expect(isSecretMarker({ $secret: 'A', other: 1 })).toBe(true);
    expect(isSecretMarker({ secret: 'A' })).toBe(false);
    expect(isSecretMarker(['$secret'])).toBe(false);
    expect(isSecretMarker('$secret')).toBe(false);
  });

  it('only a lone, valid name is usable', () => {
    expect(secretMarkerName({ $secret: 'a.b' })).toBe('a.b');
    expect(secretMarkerName({ $secret: 'A', other: 1 } as any)).toBeNull();
    expect(secretMarkerName({ $secret: '' })).toBeNull();
    expect(secretMarkerName({ $secret: 42 } as any)).toBeNull();
  });

  it('finds markers at any depth', () => {
    expect(containsSecretMarker({ a: [{ b: { $secret: 'X' } }] })).toBe(true);
    expect(containsSecretMarker({ a: [{ b: 'x' }] })).toBe(false);
  });
});

describe('forEachStepString', () => {
  it('reads the step, its config and its JSON-string inputs, but not its child steps', () => {
    const seen: string[] = [];
    forEachStepString(
      {
        id: 'loop',
        type: 'for_each',
        config: { items: 'own-items', steps: [{ id: 'child', config: { url: 'child-url' } }] },
        inputs: JSON.stringify({ note: 'from-inputs', thenSteps: [{ id: 'x', config: { a: 'child-then' } }] }),
        branches: [{ steps: [{ id: 'b', config: { a: 'child-branch' } }] }],
      },
      (value) => seen.push(value),
    );
    expect(seen).toEqual(expect.arrayContaining(['loop', 'for_each', 'own-items', 'from-inputs']));
    expect(seen).not.toEqual(expect.arrayContaining(['child-url']));
    expect(seen.join(' ')).not.toMatch(/child-/);
  });

  it('reads inputs that are not JSON as text', () => {
    const seen: string[] = [];
    forEachStepString({ id: 's', inputs: 'not json ${secrets.A}' }, (value) => seen.push(value));
    expect(seen).toContain('not json ${secrets.A}');
  });
});

describe('collectStepSecretReferences', () => {
  const step = {
    id: 'call',
    type: 'api_call',
    config: {
      url: 'https://example.test/${input.path}',
      headers: { Authorization: 'Bearer ${secrets.api.token}', 'X-Other': '${input.creds}' },
    },
  };

  it('collects template names and the markers the step reads through its inputs', () => {
    const references = collectStepSecretReferences(step, {
      path: 'v1',
      creds: { primary: { $secret: 'other.key' }, unused: 'x' },
      notRead: { $secret: 'never' },
    });
    expect(references.templateNames).toEqual(['api.token']);
    expect(references.inputNames).toEqual(['other.key']);
    expect(references.names).toEqual(['api.token', 'other.key']);
    expect(references.malformed).toEqual([]);
  });

  it('reports a malformed marker by its input path', () => {
    const references = collectStepSecretReferences(step, { creds: { $secret: 'bad name' } });
    expect(references.malformed).toEqual(['input.creds']);
  });

  it('is empty for a step with no references', () => {
    expect(collectStepSecretReferences({ id: 'log', type: 'log', config: { message: 'hi ${input.name}' } }, { name: 'x' }))
      .toEqual({ templateNames: [], inputNames: [], inputMarkers: [], names: [], malformed: [] });
  });
});

describe('SecretRedactor', () => {
  const VALUE = 'p@ss word/=+"quoted"';

  it('replaces the value and its JSON, URL and base64 forms', () => {
    const redactor = new SecretRedactor();
    redactor.add('db.password', VALUE);
    const encodings = [
      VALUE,
      JSON.stringify(VALUE).slice(1, -1),
      encodeURIComponent(VALUE),
      Buffer.from(VALUE).toString('base64'),
    ];
    for (const text of encodings) {
      expect(redactor.redactString(`before ${text} after`)).toBe('before [secret:db.password] after');
    }
    expect(redactor.redactString(JSON.stringify({ v: VALUE }))).toBe('{"v":"[secret:db.password]"}');
  });

  it('replaces the longer of two overlapping values whole', () => {
    const redactor = new SecretRedactor();
    redactor.add('short', 'abcdefgh');
    redactor.add('long', 'abcdefgh-ijklmnop');
    expect(redactor.redactString('x abcdefgh-ijklmnop y abcdefgh')).toBe('x [secret:long] y [secret:short]');
  });

  it('copies values with strings and keys redacted, leaving the original alone', () => {
    const redactor = new SecretRedactor();
    redactor.add('k', 'secret-value-1');
    const original = { a: ['x secret-value-1'], ['secret-value-1']: { n: 1, d: new Date(0) } };
    const copy = redactor.redactValue(original);
    expect(copy).toEqual({ a: ['x [secret:k]'], '[secret:k]': { n: 1, d: new Date(0) } });
    expect(original.a[0]).toBe('x secret-value-1');
  });

  it('redacts in place, including keys and cycles', () => {
    const redactor = new SecretRedactor();
    redactor.add('k', 'secret-value-1');
    const data: any = { list: ['secret-value-1'], nested: { 'secret-value-1': 'secret-value-1!' } };
    data.self = data;
    redactor.redactInPlace(data);
    expect(data.list).toEqual(['[secret:k]']);
    expect(data.nested).toEqual({ '[secret:k]': '[secret:k]!' });
  });

  it('returns a clean copy of an error that holds a value, and the error itself otherwise', () => {
    const redactor = new SecretRedactor();
    redactor.add('k', 'secret-value-1');
    const dirty = new TypeError('bad secret-value-1');
    const clean = redactor.redactError(dirty) as Error;
    expect(clean).not.toBe(dirty);
    expect(clean.message).toBe('bad [secret:k]');
    expect(clean.name).toBe('TypeError');
    expect(clean.stack).not.toContain('secret-value-1');
    const harmless = new Error('nothing here');
    expect(redactor.redactError(harmless)).toBe(harmless);
  });

  it('does nothing when it holds no value', () => {
    const redactor = new SecretRedactor();
    expect(redactor.active).toBe(false);
    const value = { a: 'b' };
    expect(redactor.redactValue(value)).toBe(value);
  });

  it('serialises to nothing', () => {
    const redactor = new SecretRedactor();
    redactor.add('k', 'secret-value-1');
    expect(JSON.stringify({ redactor })).toBe('{"redactor":{}}');
    expect(inspect(redactor)).not.toContain('secret-value-1');
  });
});

describe('StepSecretValues and template reads', () => {
  const values = () => new StepSecretValues(new Map([['api.token', 'value-of-the-token']]), new SecretRedactor());

  it('hands a resolved value to the step', () => {
    expect(readStepSecret({ secrets: values() }, 'api.token')).toBe('value-of-the-token');
  });

  it('refuses a name it was not given, and a context without secrets', () => {
    expect(() => readStepSecret({ secrets: values() }, 'other')).toThrow(SecretReferenceError);
    expect(() => readStepSecret({}, 'api.token')).toThrow('Secret "api.token" is not available to this step');
    // A look-alike map from data is not accepted.
    expect(() => readStepSecret({ secrets: { has: () => true, get: () => 'x' } as any }, 'api.token')).toThrow(SecretReferenceError);
  });

  it('serialises to nothing and does not show values when inspected', () => {
    const secrets = values();
    expect(JSON.stringify({ secrets })).toBe('{"secrets":{}}');
    expect(inspect(secrets)).not.toContain('value-of-the-token');
    expect(secrets.names()).toEqual(['api.token']);
  });

  it('protect adds a derived value to the redactor', () => {
    const redactor = new SecretRedactor();
    const secrets = new StepSecretValues(new Map([['a', 'value-of-a-1']]), redactor);
    secrets.protect('derived-credential');
    secrets.protect('short');
    expect(redactor.redactString('derived-credential short')).toBe('[secret:derived] short');
    expect(MIN_SECRET_LENGTH).toBe(8);
  });

  it('reveals markers at any depth and leaves values without markers untouched', () => {
    const context = { secrets: values() };
    const input = { auth: { token: { $secret: 'api.token' } }, list: [{ $secret: 'api.token' }], plain: 1 };
    expect(revealSecretMarkers(input, context)).toEqual({
      auth: { token: 'value-of-the-token' },
      list: ['value-of-the-token'],
      plain: 1,
    });
    expect(input.auth.token).toEqual({ $secret: 'api.token' });
    const plain = { a: 1 };
    expect(revealSecretMarkers(plain, context)).toBe(plain);
    expect(() => revealSecretMarkers({ $secret: 'x', y: 1 }, context)).toThrow('malformed secret marker');
  });
});
