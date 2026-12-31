import {
  CredentialKeyMissingError,
  decryptCredential,
  decryptCredentials,
  encryptCredential,
  encryptCredentials,
  redactCredentials,
} from '../credentialEncryption';

/**
 * WP-05 — the credential encryption helper, which moved from
 * `reactory-reactor/utils/credential-encryption.ts` into reactory-core and is
 * now the source of truth for every user's stored PAT (the wallet's
 * `ciphertext`).
 *
 * The ticket pins its contract: "Do not change the algorithm/envelope
 * (`enc:{iv}:{tag}:{ciphertext}`, key `sha256(REACTORY_CREDENTIAL_KEY)`,
 * `CredentialKeyMissingError`)". These tests are that contract's regression
 * guard: the envelope shape, the random IV, the legacy-plaintext passthrough,
 * the malformed-envelope error, the GCM auth failure on a tampered value, the
 * configuration error, and the batch/redaction helpers.
 *
 * The marks below are obviously fake, so the repository's secret scanner is
 * not tripped; the assertions only need distinctive strings.
 */

const CREDENTIAL_KEY = 'FAKE-CREDENTIAL-KEY-MARKER';
const VALUE = 'FAKE-PAT-VALUE-MARKER';
const UNICODE_VALUE = 'FAKE-ÜNÏCODE-✓-PAT-MARKER';
const PREFIX = 'enc:';
/** A plausible envelope that no key can decrypt: wrong key for this ciphertext. */
const OTHER_KEY = 'FAKE-SOME-OTHER-CREDENTIAL-KEY-MARKER';

const encryptWithKey = (plaintext: string, key: string): string => {
  const saved = process.env.REACTORY_CREDENTIAL_KEY;
  process.env.REACTORY_CREDENTIAL_KEY = key;
  try {
    return encryptCredential(plaintext);
  } finally {
    if (saved === undefined) delete process.env.REACTORY_CREDENTIAL_KEY;
    else process.env.REACTORY_CREDENTIAL_KEY = saved;
  }
};

/** Spelled out here rather than exported from the helper: the moved file's API must stay
 * identical to the original. Eight U+2022 BULLET characters, as `redactCredentials` writes. */
const MASKED = '\u2022'.repeat(8);

/** Splits `enc:{iv}:{tag}:{ciphertext}` into its three base64 parts. */
const partsOf = (envelope: string): { iv: string; tag: string; data: string } => {
  const [iv, tag, data] = envelope.slice(PREFIX.length).split(':');
  return { iv, tag, data };
};

/** Re-assembles an envelope from its parts. */
const envelopeOf = (iv: string, tag: string, data: string): string =>
  `${PREFIX}${iv}:${tag}:${data}`;

/** Flips one byte of a base64 field, so the value is no longer the one sealed. */
const flip = (base64: string): string => {
  const bytes = Buffer.from(base64, 'base64');
  bytes[0] = bytes[0] ^ 0xff;
  return bytes.toString('base64');
};

beforeEach(() => {
  process.env.REACTORY_CREDENTIAL_KEY = CREDENTIAL_KEY;
});

afterAll(() => {
  delete process.env.REACTORY_CREDENTIAL_KEY;
});

describe('the envelope', () => {
  it('is `enc:` followed by three base64 parts: iv, auth tag, ciphertext', () => {
    const envelope = encryptCredential(VALUE);

    expect(envelope.startsWith(PREFIX)).toBe(true);
    const raw = envelope.slice(PREFIX.length).split(':');
    expect(raw).toHaveLength(3);
    raw.forEach((part) => {
      expect(part).toMatch(/^[A-Za-z0-9+/]+=*$/);
      expect(Buffer.from(part, 'base64').toString('base64')).toBe(part);
    });

    // A 16-byte IV and a 16-byte GCM auth tag, base64 encoded.
    const { iv, tag } = partsOf(envelope);
    expect(Buffer.from(iv, 'base64')).toHaveLength(16);
    expect(Buffer.from(tag, 'base64')).toHaveLength(16);
  });

  it('carries no part of the plaintext or the key', () => {
    const envelope = encryptCredential(VALUE);

    expect(envelope).not.toContain(VALUE);
    expect(envelope).not.toContain(CREDENTIAL_KEY);
  });

  it('uses a fresh random IV, so two encrypts of one plaintext differ', () => {
    const first = encryptCredential(VALUE);
    const second = encryptCredential(VALUE);

    expect(first).not.toBe(second);
    expect(partsOf(first).iv).not.toBe(partsOf(second).iv);
    // Both still decrypt to the same value: the IV is in the envelope, not the key.
    expect(decryptCredential(first)).toBe(VALUE);
    expect(decryptCredential(second)).toBe(VALUE);
  });
});

describe('encryptCredential / decryptCredential', () => {
  it('round-trips an ASCII value', () => {
    expect(decryptCredential(encryptCredential(VALUE))).toBe(VALUE);
  });

  it('round-trips a non-ASCII value', () => {
    expect(decryptCredential(encryptCredential(UNICODE_VALUE))).toBe(UNICODE_VALUE);
  });

  it('round-trips a value with colons, which the envelope also uses as a separator', () => {
    const withColons = 'FAKE-PAT:WITH:COLONS:MARKER';
    expect(decryptCredential(encryptCredential(withColons))).toBe(withColons);
  });

  it('round-trips an empty value (an operator can save a blank-ish secret)', () => {
    const envelope = encryptCredential('');
    expect(envelope.startsWith(PREFIX)).toBe(true);
    expect(decryptCredential(envelope)).toBe('');
  });

  it('passes a value without the `enc:` prefix through as legacy plaintext', () => {
    // The documented passthrough: a value stored before encryption existed is
    // returned unchanged rather than throwing. WP-07's git runner relies on it.
    expect(decryptCredential(VALUE)).toBe(VALUE);
    expect(decryptCredential('')).toBe('');
    expect(decryptCredential('FAKE-LEGACY-TOKEN-MARKER')).toBe('FAKE-LEGACY-TOKEN-MARKER');
  });

  it('does not need the key to pass a legacy plaintext value through', () => {
    delete process.env.REACTORY_CREDENTIAL_KEY;

    expect(decryptCredential(VALUE)).toBe(VALUE);
  });
});

describe('decryptCredential refusals', () => {
  it('throws "Invalid encrypted credential format" for a malformed envelope', () => {
    expect(() => decryptCredential('enc:a:b')).toThrow('Invalid encrypted credential format');
    expect(() => decryptCredential('enc:a:b:c:d')).toThrow('Invalid encrypted credential format');
    expect(() => decryptCredential('enc:')).toThrow('Invalid encrypted credential format');
  });

  it('throws an error (not a value) for a malformed envelope, without the key present', () => {
    // The key is derived before the shape is checked, so a malformed envelope
    // still reports the configuration problem first - it never returns a value.
    delete process.env.REACTORY_CREDENTIAL_KEY;

    expect(() => decryptCredential('enc:a:b')).toThrow(CredentialKeyMissingError);
  });

  it('throws when the auth tag was tampered with (GCM authentication failure)', () => {
    const envelope = encryptCredential(VALUE);
    const { iv, tag, data } = partsOf(envelope);
    const tampered = envelopeOf(iv, flip(tag), data);

    expect(() => decryptCredential(tampered)).toThrow();
    // A silent switch away from an authenticated mode would stop throwing here.
    expect(() => decryptCredential(tampered)).toThrowError();
  });

  it('throws when the ciphertext was tampered with', () => {
    const envelope = encryptCredential(VALUE);
    const { iv, tag, data } = partsOf(envelope);

    expect(() => decryptCredential(envelopeOf(iv, tag, flip(data)))).toThrow();
  });

  it('throws when the value was encrypted with a different key', () => {
    const foreign = encryptWithKey(VALUE, OTHER_KEY);

    expect(() => decryptCredential(foreign)).toThrow();
  });

  it('never returns the plaintext of a tampered value', () => {
    const envelope = encryptCredential(VALUE);
    const { iv, tag, data } = partsOf(envelope);

    let result: string | null = null;
    try {
      result = decryptCredential(envelopeOf(iv, flip(tag), data));
    } catch {
      result = null;
    }
    expect(result).toBeNull();
  });
});

describe('CredentialKeyMissingError', () => {
  it('is thrown by encryptCredential when REACTORY_CREDENTIAL_KEY is unset', () => {
    delete process.env.REACTORY_CREDENTIAL_KEY;

    expect(() => encryptCredential(VALUE)).toThrow(CredentialKeyMissingError);
  });

  it('is thrown by decryptCredential when REACTORY_CREDENTIAL_KEY is unset', () => {
    const envelope = encryptCredential(VALUE);
    delete process.env.REACTORY_CREDENTIAL_KEY;

    expect(() => decryptCredential(envelope)).toThrow(CredentialKeyMissingError);
  });

  it('is a distinct, named error and not a generic failure', () => {
    delete process.env.REACTORY_CREDENTIAL_KEY;

    let caught: unknown;
    try {
      encryptCredential(VALUE);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CredentialKeyMissingError);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('CredentialKeyMissingError');
    expect((caught as Error).message).toContain('REACTORY_CREDENTIAL_KEY');
    expect((caught as Error).constructor).toBe(CredentialKeyMissingError);
  });

  it('treats an empty REACTORY_CREDENTIAL_KEY as unset', () => {
    process.env.REACTORY_CREDENTIAL_KEY = '';

    expect(() => encryptCredential(VALUE)).toThrow(CredentialKeyMissingError);
  });
});

describe('encryptCredentials / decryptCredentials', () => {
  it('encrypts every non-empty string value and leaves the rest alone', () => {
    const input: Record<string, any> = {
      clientId: 'FAKE-CLIENT-ID-MARKER',
      clientSecret: VALUE,
      empty: '',
      retries: 3,
      enabled: true,
      nothing: null,
      nested: { untouched: VALUE },
    };

    const encrypted = encryptCredentials(input);

    expect(Object.keys(encrypted)).toEqual(Object.keys(input));
    expect(encrypted.clientId).toMatch(/^enc:/);
    expect(encrypted.clientSecret).toMatch(/^enc:/);
    expect(encrypted.clientId).not.toContain('FAKE-CLIENT-ID-MARKER');
    expect(encrypted.clientSecret).not.toContain(VALUE);
    // Non-strings and the empty string are passed through unchanged.
    expect(encrypted.empty).toBe('');
    expect(encrypted.retries).toBe(3);
    expect(encrypted.enabled).toBe(true);
    expect(encrypted.nothing).toBeNull();
    expect(encrypted.nested).toEqual({ untouched: VALUE });
    // The input object is not mutated.
    expect(input.clientSecret).toBe(VALUE);
  });

  it('round-trips through decryptCredentials, including a legacy plaintext value', () => {
    const input = { apiKey: VALUE, legacy: 'FAKE-LEGACY-MARKER', port: 443 };
    const encrypted = encryptCredentials(input);

    const decrypted = decryptCredentials({ ...encrypted, legacy: 'FAKE-LEGACY-MARKER' });

    expect(decrypted).toEqual({ apiKey: VALUE, legacy: 'FAKE-LEGACY-MARKER', port: 443 });
  });

  it('handles an empty object', () => {
    expect(encryptCredentials({})).toEqual({});
    expect(decryptCredentials({})).toEqual({});
  });

  it('leaves a non-string value alone on the way back', () => {
    expect(decryptCredentials({ retries: 3, enabled: true, nothing: null })).toEqual({
      retries: 3,
      enabled: true,
      nothing: null,
    });
  });
});

describe('redactCredentials', () => {
  it('masks an encrypted value whatever the key is called', () => {
    const encrypted = encryptCredentials({ endpoint: 'https://git.example.com' });

    const redacted = redactCredentials(encrypted);

    expect(redacted.endpoint).toBe(MASKED);
    expect(redacted.endpoint).not.toMatch(/^enc:/);
  });

  it('masks a name that says key, secret or token', () => {
    const redacted = redactCredentials({
      apiKey: 'FAKE-PLAIN-KEY-MARKER',
      clientSecret: 'FAKE-PLAIN-SECRET-MARKER',
      accessToken: 'FAKE-PLAIN-TOKEN-MARKER',
    });

    expect(redacted).toEqual({ apiKey: MASKED, clientSecret: MASKED, accessToken: MASKED });
    expect(JSON.stringify(redacted)).not.toContain('FAKE-PLAIN');
  });

  it('keeps a value whose name says none of those, and a non-string value', () => {
    const redacted = redactCredentials({
      endpoint: 'https://git.example.com',
      username: 'octocat',
      retries: 3,
    });

    expect(redacted).toEqual({ endpoint: 'https://git.example.com', username: 'octocat', retries: 3 });
  });

  it('keeps the shape of the object it is given and does not mutate it', () => {
    const input: Record<string, any> = { clientSecret: VALUE, endpoint: 'https://git.example.com' };

    const redacted = redactCredentials(input);

    expect(Object.keys(redacted)).toEqual(Object.keys(input));
    expect(input.clientSecret).toBe(VALUE);
  });

  it('handles an empty object', () => {
    expect(redactCredentials({})).toEqual({});
  });
});
