import { inspect } from 'util';
import {
  CREDENTIAL_KEY_ENV,
  FALLBACK_KEY_ID,
  SECRET_KEYS_ENV,
  SecretCryptoError,
  SecretKeyringMissingError,
  SecretRecord,
  decryptSecret,
  encryptSecret,
  loadSecretKeyring,
  needsRotation,
  parseSecretKeys,
  reencrypt,
} from '../secretCrypto';

const OLD_KEY = 'old-master-key-for-unit-tests-0001';
const NEW_KEY = 'new-master-key-for-unit-tests-0002';
const CREDENTIAL_KEY = 'credential-key-for-unit-tests-0003';
const SAUCE = 'secret-sauce-must-never-be-used-0004';

const AAD = ['user-1', 'client-1', 'API_TOKEN'] as const;

const ENV_NAMES = [SECRET_KEYS_ENV, CREDENTIAL_KEY_ENV, 'SECRET_SAUCE'];

/** Expect `promise` to reject with a SecretCryptoError carrying `code`. */
const expectCode = async (promise: Promise<unknown>, code: string): Promise<void> => {
  await expect(promise).rejects.toBeInstanceOf(SecretCryptoError);
  await expect(promise).rejects.toMatchObject({ code });
};

const expectThrowsCode = (fn: () => unknown, code: string): void => {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(SecretCryptoError);
  expect((thrown as SecretCryptoError).code).toBe(code);
};

/** Flip one bit of a base64 value, keeping it canonical and the same length. */
const flipFirstByte = (b64: string): string => {
  const bytes = Buffer.from(b64, 'base64');
  bytes[0] ^= 0x01;
  return bytes.toString('base64');
};

describe('secretCrypto', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(() => {
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  describe('round trip', () => {
    it('decrypts what it encrypted under REACTORY_SECRET_KEYS', async () => {
      process.env[SECRET_KEYS_ENV] = `k1:${OLD_KEY}`;

      const record = await encryptSecret('s3cr3t value ✓', AAD);

      expect(record).toEqual({
        ciphertext: expect.stringMatching(/^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/),
        kid: 'k1',
        salt: expect.any(String),
      });
      expect(Object.keys(record).sort()).toEqual(['ciphertext', 'kid', 'salt']);
      expect(Buffer.from(record.salt, 'base64')).toHaveLength(16);
      expect(JSON.stringify(record)).not.toContain('s3cr3t');
      await expect(decryptSecret(record, AAD)).resolves.toBe('s3cr3t value ✓');
    });

    it('round-trips an empty string', async () => {
      const keyring = parseSecretKeys(`k1:${OLD_KEY}`);
      const record = await encryptSecret('', AAD, keyring);
      await expect(decryptSecret(record, AAD, keyring)).resolves.toBe('');
    });

    it('uses a fresh salt and IV for every record', async () => {
      const keyring = parseSecretKeys(`k1:${OLD_KEY}`);
      const a = await encryptSecret('same', AAD, keyring);
      const b = await encryptSecret('same', AAD, keyring);
      expect(a.salt).not.toBe(b.salt);
      expect(a.ciphertext).not.toBe(b.ciphertext);
    });

    it('accepts a single string as aad', async () => {
      const keyring = parseSecretKeys(`k1:${OLD_KEY}`);
      const record = await encryptSecret('v', 'owner-and-name', keyring);
      await expect(decryptSecret(record, 'owner-and-name', keyring)).resolves.toBe('v');
      await expect(decryptSecret(record, ['owner-and-name'], keyring)).resolves.toBe('v');
    });
  });

  describe('additional authenticated data', () => {
    const keyring = parseSecretKeys(`k1:${OLD_KEY}`);

    it.each([
      ['another user', ['user-2', 'client-1', 'API_TOKEN']],
      ['another client', ['user-1', 'client-2', 'API_TOKEN']],
      ['another secret name', ['user-1', 'client-1', 'OTHER']],
      ['a missing part', ['user-1', 'client-1']],
      ['an extra part', ['user-1', 'client-1', 'API_TOKEN', 'x']],
      ['the same text split differently', ['user-1|client-1', 'API_TOKEN']],
    ])('fails to decrypt with %s', async (_label, wrongAad) => {
      const record = await encryptSecret('value', AAD, keyring);
      await expectCode(decryptSecret(record, wrongAad, keyring), 'DECRYPT_FAILED');
    });

    it('does not treat parts joined with a separator as equal', async () => {
      const record = await encryptSecret('value', ['a|b', 'c'], keyring);
      await expectCode(decryptSecret(record, ['a', 'b|c'], keyring), 'DECRYPT_FAILED');
    });

    it.each([
      ['an empty string', ''],
      ['an empty list', []],
      ['an empty part', ['user-1', '', 'API_TOKEN']],
      ['a non-string part', ['user-1', 42 as unknown as string]],
      ['undefined', undefined as unknown as string],
    ])('refuses %s as aad', async (_label, badAad) => {
      await expectCode(encryptSecret('value', badAad, keyring), 'INVALID_AAD');
      const record = await encryptSecret('value', AAD, keyring);
      await expectCode(decryptSecret(record, badAad, keyring), 'INVALID_AAD');
    });
  });

  describe('tampering', () => {
    const keyring = parseSecretKeys(`k1:${OLD_KEY},k2:${NEW_KEY}`);
    let record: SecretRecord;

    beforeEach(async () => {
      record = await encryptSecret('value', AAD, keyring);
    });

    const withSegment = (index: number, replace: (segment: string) => string): SecretRecord => {
      const parts = record.ciphertext.split(':');
      parts[index] = replace(parts[index]);
      return { ...record, ciphertext: parts.join(':') };
    };

    it('fails when the encrypted data is modified', async () => {
      await expectCode(decryptSecret(withSegment(3, flipFirstByte), AAD, keyring), 'DECRYPT_FAILED');
    });

    it('fails when the IV is modified', async () => {
      await expectCode(decryptSecret(withSegment(1, flipFirstByte), AAD, keyring), 'DECRYPT_FAILED');
    });

    it('fails when the authentication tag is modified', async () => {
      await expectCode(decryptSecret(withSegment(2, flipFirstByte), AAD, keyring), 'DECRYPT_FAILED');
    });

    it('fails when the authentication tag is truncated', async () => {
      const truncated = withSegment(2, (tag) => Buffer.from(tag, 'base64').toString('base64', 0, 12));
      await expectCode(decryptSecret(truncated, AAD, keyring), 'INVALID_RECORD');
    });

    it('fails when the salt is modified', async () => {
      await expectCode(decryptSecret({ ...record, salt: flipFirstByte(record.salt) }, AAD, keyring), 'DECRYPT_FAILED');
    });

    it('fails when the key id is changed to another configured key', async () => {
      expect(record.kid).toBe('k1');
      await expectCode(decryptSecret({ ...record, kid: 'k2' }, AAD, keyring), 'DECRYPT_FAILED');
    });

    it('fails when the key id is relabelled to an alias of the same key', async () => {
      const aliased = parseSecretKeys(`k1:${OLD_KEY},alias:${OLD_KEY}`);
      const own = await encryptSecret('value', AAD, aliased);
      await expectCode(decryptSecret({ ...own, kid: 'alias' }, AAD, aliased), 'DECRYPT_FAILED');
    });

    it('fails when the key id is not in the keyring', async () => {
      await expectCode(decryptSecret({ ...record, kid: 'nope' }, AAD, keyring), 'UNKNOWN_KEY_ID');
    });

    it.each([
      ['an unknown format version', (r: SecretRecord) => ({ ...r, ciphertext: r.ciphertext.replace(/^v1:/, 'v9:') })],
      ['a missing segment', (r: SecretRecord) => ({ ...r, ciphertext: r.ciphertext.split(':').slice(0, 3).join(':') })],
      ['non-canonical base64', (r: SecretRecord) => ({ ...r, salt: `${r.salt}AA` })],
      ['a missing field', (r: SecretRecord) => ({ ciphertext: r.ciphertext, kid: r.kid }) as SecretRecord],
    ])('rejects a record with %s', async (_label, mutate) => {
      await expectCode(decryptSecret(mutate(record), AAD, keyring), 'INVALID_RECORD');
    });

    it('never puts the plaintext, key or aad in an error message', async () => {
      const error = await decryptSecret(withSegment(3, flipFirstByte), AAD, keyring).catch((e: Error) => e);
      expect(error).toBeInstanceOf(SecretCryptoError);
      const text = `${(error as Error).message} ${inspect(error)}`;
      for (const leak of ['value', OLD_KEY, NEW_KEY, ...AAD]) expect(text).not.toContain(leak);
    });
  });

  describe('rotation', () => {
    it('reads old records after a new active key is added, and reencrypt moves them to it', async () => {
      process.env[SECRET_KEYS_ENV] = `k1:${OLD_KEY}`;
      const old = await encryptSecret('rotate me', AAD);
      expect(old.kid).toBe('k1');
      expect(needsRotation(old)).toBe(false);

      // Operator prepends a new key; the old one stays for reading.
      process.env[SECRET_KEYS_ENV] = `k2:${NEW_KEY},k1:${OLD_KEY}`;
      await expect(decryptSecret(old, AAD)).resolves.toBe('rotate me');
      expect(needsRotation(old)).toBe(true);

      const fresh = await encryptSecret('new value', AAD);
      expect(fresh.kid).toBe('k2');

      const moved = await reencrypt(old, AAD);
      expect(moved.kid).toBe('k2');
      expect(moved.salt).not.toBe(old.salt);
      expect(needsRotation(moved)).toBe(false);
      await expect(decryptSecret(moved, AAD)).resolves.toBe('rotate me');

      // Once every record is moved, the old key can be retired.
      process.env[SECRET_KEYS_ENV] = `k2:${NEW_KEY}`;
      await expect(decryptSecret(moved, AAD)).resolves.toBe('rotate me');
      await expectCode(decryptSecret(old, AAD), 'UNKNOWN_KEY_ID');
    });

    it('returns the same record when it is already under the active key', async () => {
      const keyring = parseSecretKeys(`k2:${NEW_KEY},k1:${OLD_KEY}`);
      const record = await encryptSecret('v', AAD, keyring);
      await expect(reencrypt(record, AAD, keyring)).resolves.toBe(record);
    });

    it('refuses to reencrypt with the wrong aad', async () => {
      const record = await encryptSecret('v', AAD, parseSecretKeys(`k1:${OLD_KEY}`));
      const rotated = parseSecretKeys(`k2:${NEW_KEY},k1:${OLD_KEY}`);
      await expectCode(reencrypt(record, ['user-2', 'client-1', 'API_TOKEN'], rotated), 'DECRYPT_FAILED');
    });

    it('moves a record written under the REACTORY_CREDENTIAL_KEY fallback to a keyring', async () => {
      process.env[CREDENTIAL_KEY_ENV] = CREDENTIAL_KEY;
      const legacy = await encryptSecret('from fallback', AAD);
      expect(legacy.kid).toBe(FALLBACK_KEY_ID);

      process.env[SECRET_KEYS_ENV] = `k1:${NEW_KEY},${FALLBACK_KEY_ID}:${CREDENTIAL_KEY}`;
      const moved = await reencrypt(legacy, AAD);
      expect(moved.kid).toBe('k1');
      await expect(decryptSecret(moved, AAD)).resolves.toBe('from fallback');
    });
  });

  describe('keyring configuration', () => {
    it('throws the typed error when no keyring is configured', async () => {
      expect(() => loadSecretKeyring()).toThrow(SecretKeyringMissingError);
      expectThrowsCode(() => loadSecretKeyring(), 'KEYRING_MISSING');
      await expect(encryptSecret('v', AAD)).rejects.toBeInstanceOf(SecretKeyringMissingError);
      await expect(
        decryptSecret({ ciphertext: 'v1:a:b:c', kid: 'k1', salt: 'x' }, AAD),
      ).rejects.toBeInstanceOf(SecretKeyringMissingError);
    });

    it('treats blank variables as unset', () => {
      expectThrowsCode(
        () => loadSecretKeyring({ [SECRET_KEYS_ENV]: '  ', [CREDENTIAL_KEY_ENV]: '' }),
        'KEYRING_MISSING',
      );
    });

    it('does not accept SECRET_SAUCE alone', async () => {
      process.env.SECRET_SAUCE = SAUCE;
      expect(() => loadSecretKeyring()).toThrow(SecretKeyringMissingError);
      await expect(encryptSecret('v', AAD)).rejects.toBeInstanceOf(SecretKeyringMissingError);
    });

    it('falls back to REACTORY_CREDENTIAL_KEY as the key "default"', async () => {
      process.env[CREDENTIAL_KEY_ENV] = CREDENTIAL_KEY;
      process.env.SECRET_SAUCE = SAUCE;

      const keyring = loadSecretKeyring();
      expect(keyring.activeKid).toBe(FALLBACK_KEY_ID);
      expect(keyring.kids).toEqual([FALLBACK_KEY_ID]);
      expect(keyring.source).toBe(CREDENTIAL_KEY_ENV);

      const record = await encryptSecret('v', AAD);
      expect(record.kid).toBe(FALLBACK_KEY_ID);
      await expect(decryptSecret(record, AAD)).resolves.toBe('v');
      // Written with the credential key, not SECRET_SAUCE.
      await expectCode(decryptSecret(record, AAD, parseSecretKeys(`default:${SAUCE}`)), 'DECRYPT_FAILED');
    });

    it('prefers REACTORY_SECRET_KEYS over REACTORY_CREDENTIAL_KEY', () => {
      const keyring = loadSecretKeyring({
        [SECRET_KEYS_ENV]: `k1:${NEW_KEY}`,
        [CREDENTIAL_KEY_ENV]: CREDENTIAL_KEY,
      });
      expect(keyring.kids).toEqual(['k1']);
      expect(keyring.has(FALLBACK_KEY_ID)).toBe(false);
      expect(keyring.source).toBe(SECRET_KEYS_ENV);
    });

    it('takes the first entry as active and splits each entry on its first colon', () => {
      const keyring = parseSecretKeys(` k2:${NEW_KEY}:with:colons , k1:${OLD_KEY},`);
      expect(keyring.activeKid).toBe('k2');
      expect(keyring.kids).toEqual(['k2', 'k1']);
      expect(keyring.keyFor('k2')).toBe(`${NEW_KEY}:with:colons`);
    });

    it.each([
      ['an entry without a key id', `${OLD_KEY}`],
      ['an empty key id', `:${OLD_KEY}`],
      ['an invalid key id', `bad id:${OLD_KEY}`],
      ['a duplicate key id', `k1:${OLD_KEY},k1:${NEW_KEY}`],
      ['a short key', 'k1:short'],
      ['only commas', ',,'],
    ])('rejects a keyring with %s', (_label, value) => {
      expectThrowsCode(() => loadSecretKeyring({ [SECRET_KEYS_ENV]: value }), 'KEYRING_INVALID');
    });

    it('rejects a short REACTORY_CREDENTIAL_KEY', () => {
      expectThrowsCode(() => loadSecretKeyring({ [CREDENTIAL_KEY_ENV]: 'short' }), 'KEYRING_INVALID');
    });

    it('does not echo key material in configuration errors', () => {
      const error = (() => {
        try {
          parseSecretKeys(`${OLD_KEY}+/=:${NEW_KEY}`);
        } catch (e) {
          return e as Error;
        }
        return null;
      })();
      expect(error).toBeInstanceOf(SecretCryptoError);
      expect(error!.message).not.toContain(OLD_KEY);
      expect(error!.message).not.toContain(NEW_KEY);
    });

    it('keeps key material out of JSON and inspect output', () => {
      const keyring = parseSecretKeys(`k2:${NEW_KEY},k1:${OLD_KEY}`);
      const shown = `${JSON.stringify(keyring)} ${inspect(keyring)} ${inspect({ keyring }, { depth: 5 })}`;
      expect(shown).toContain('k2');
      expect(shown).not.toContain(NEW_KEY);
      expect(shown).not.toContain(OLD_KEY);
    });
  });
});
