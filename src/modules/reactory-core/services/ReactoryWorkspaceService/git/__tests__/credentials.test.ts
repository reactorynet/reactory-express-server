import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { WorkspaceError } from '../../workspaceFile';
import {
  GIT_ASKPASS_SCRIPT,
  GIT_TOKEN_ENV,
  createGitAskPass,
  resolveGitToken,
  scrubToken,
  truncateGitOutput,
  withGitAskPass,
} from '../credentials';

jest.setTimeout(30_000);

const TOKEN = 'ghp_supersecrettoken0123456789';

/** `fs.rmSync` post-dates this repository's `@types/node`. */
const removeTree = (directory: string): void => {
  if (!fs.existsSync(directory)) return;
  fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) removeTree(entryPath);
    else fs.unlinkSync(entryPath);
  });
  fs.rmdirSync(directory);
};

/** Run the shim the way git does: `shim '<prompt>'`, and print what it answered. */
const askTheShim = (shim: string, token: string, prompt: string): string =>
  String(
    execFileSync(shim, [prompt], {
      stdio: 'pipe',
      env: { ...process.env, [GIT_TOKEN_ENV]: token },
    }),
  ).trim();

describe('createGitAskPass — the shim (WP-07 security model §6.6)', () => {
  it('writes one owner-only executable file in a server-owned temp folder', () => {
    const askpass = createGitAskPass(TOKEN);
    try {
      expect(path.isAbsolute(askpass.shim)).toBe(true);
      expect(path.dirname(askpass.shim)).toBe(askpass.directory);
      expect(fs.readdirSync(askpass.directory)).toEqual(['askpass.sh']);

      // git has to execute the file, so the owner needs x; nobody else gets rwx.
      const mode = fs.statSync(askpass.shim).mode & 0o777;
      expect(mode & 0o077).toBe(0); // no group, no other
      expect(mode & 0o500).toBe(0o500); // owner read + execute
      expect(fs.statSync(askpass.directory).mode & 0o077).toBe(0);
    } finally {
      askpass.dispose();
    }
  });

  it('keeps the token out of the file and out of the environment the shim needs to see it', () => {
    const askpass = createGitAskPass(TOKEN);
    try {
      const written = fs.readFileSync(askpass.shim, 'utf8');
      expect(written).toBe(GIT_ASKPASS_SCRIPT);
      expect(written).not.toContain(TOKEN);

      // The shim's path, and the token in the child's env — and nothing else.
      expect(askpass.env.GIT_ASKPASS).toBe(askpass.shim);
      expect(askpass.env[GIT_TOKEN_ENV]).toBe(TOKEN);
      expect(Object.keys(askpass.env).sort()).toEqual(['GIT_ASKPASS', GIT_TOKEN_ENV]);
    } finally {
      askpass.dispose();
    }
  });

  it('answers git: the token for a password prompt, a username for the username prompt', () => {
    const askpass = createGitAskPass(TOKEN);
    try {
      expect(askTheShim(askpass.shim, TOKEN, "Username for 'https://github.com': ")).toBe('x-access-token');
      expect(askTheShim(askpass.shim, TOKEN, "Password for 'https://x-access-token@github.com': ")).toBe(TOKEN);
    } finally {
      askpass.dispose();
    }
  });

  it('is deleted by dispose, twice over, and holds nothing afterwards', () => {
    const askpass = createGitAskPass(TOKEN);
    const { shim, directory } = askpass;
    askpass.dispose();
    askpass.dispose(); // idempotent
    expect(fs.existsSync(shim)).toBe(false);
    expect(fs.existsSync(directory)).toBe(false);
  });

  it('refuses to write a shim for an empty token', () => {
    expect(() => createGitAskPass('')).toThrow();
  });
});

describe('withGitAskPass — one child, one shim, no leftovers', () => {
  it('gives the child an askpass env and removes the shim when the work throws', async () => {
    let shimPath = '';
    let seen: Record<string, string> = {};

    const failure = await withGitAskPass(TOKEN, async (env) => {
      seen = { ...env };
      shimPath = env.GIT_ASKPASS;
      expect(fs.existsSync(shimPath)).toBe(true);
      throw new Error('git failed');
    }).catch((error) => error);

    expect((failure as Error).message).toBe('git failed');
    expect(seen[GIT_TOKEN_ENV]).toBe(TOKEN);
    expect(shimPath).not.toBe('');
    // The promise rejected, and the shim is still gone: `finally` is the rule.
    expect(fs.existsSync(shimPath)).toBe(false);
    expect(fs.existsSync(path.dirname(shimPath))).toBe(false);
  });

  it('runs the work with no askpass at all when there is no token', async () => {
    let seen: Record<string, string> | null = null;
    await withGitAskPass(null, async (env) => {
      seen = env;
      return 'ok';
    });
    expect(seen).toEqual({});
  });

  it('leaves no shim behind on success either', async () => {
    let shimPath = '';
    await withGitAskPass(TOKEN, async (env) => {
      shimPath = env.GIT_ASKPASS;
      return 'ok';
    });
    expect(shimPath).not.toBe('');
    expect(fs.existsSync(shimPath)).toBe(false);
  });
});

describe('scrubToken', () => {
  it('removes the plain value, its URL-encoded form and a Basic header', () => {
    const plain = `fatal: Authentication failed for 'https://${TOKEN}@github.com/org/repo.git'`;
    expect(scrubToken(plain, TOKEN)).toBe("fatal: Authentication failed for 'https://***@github.com/org/repo.git'");
    expect(scrubToken(`token=${TOKEN}`, TOKEN)).not.toContain(TOKEN);

    const encoded = encodeURIComponent('ghp_secret/with+chars==');
    expect(scrubToken(`url?x=${encoded}`, 'ghp_secret/with+chars==')).toBe('url?x=***');

    const basic = Buffer.from(`x-access-token:${TOKEN}`, 'utf8').toString('base64');
    expect(scrubToken(`Authorization: Basic ${basic}`, TOKEN)).toBe('Authorization: Basic ***');
  });

  it('leaves text alone when there is no token, or the token is too short to scrub safely', () => {
    expect(scrubToken('fatal: nothing here', null)).toBe('fatal: nothing here');
    expect(scrubToken('a b c', 'a')).toBe('a b c');
  });

  it('truncateGitOutput caps a long message and says so', () => {
    const long = 'x'.repeat(3000);
    const truncated = truncateGitOutput(long, 100);
    expect(truncated.length).toBeLessThan(200);
    expect(truncated).toContain('[output truncated]');
    expect(truncateGitOutput('  short  ')).toBe('short');
  });
});

describe('resolveGitToken — the wallet is the only source of a credential', () => {
  const USER = 'user-1';

  it('returns null without touching the wallet when no credentialRef was given', async () => {
    const resolveForUse = jest.fn();
    await expect(resolveGitToken(USER, null, { resolveForUse })).resolves.toBeNull();
    await expect(resolveGitToken(USER, '   ', { resolveForUse })).resolves.toBeNull();
    expect(resolveForUse).not.toHaveBeenCalled();
  });

  it('resolves the key against the caller and returns the token', async () => {
    const resolveForUse = jest.fn(async () => TOKEN);
    await expect(resolveGitToken(USER, 'github-pat', { resolveForUse })).resolves.toBe(TOKEN);
    expect(resolveForUse).toHaveBeenCalledWith(USER, 'github-pat');
  });

  it('turns every wallet refusal into AUTH_FAILED, and never into a token', async () => {
    const missing = Object.assign(new Error('No secret named "gh" for this user.'), { code: 'NOT_FOUND' });
    const error = await resolveGitToken(USER, 'gh', { resolveForUse: jest.fn(async () => { throw missing; }) }).catch(
      (err) => err,
    );
    expect(error).toBeInstanceOf(WorkspaceError);
    expect((error as WorkspaceError).code).toBe('AUTH_FAILED');
    expect((error as WorkspaceError).message).toContain('no such entry');
    expect((error as WorkspaceError).details).toContain('No secret named');

    const revoked = Object.assign(new Error('revoked'), { code: 'REVOKED' });
    const revokedError = await resolveGitToken(USER, 'gh', {
      resolveForUse: jest.fn(async () => { throw revoked; }),
    }).catch((err) => err);
    expect((revokedError as WorkspaceError).code).toBe('AUTH_FAILED');
    expect((revokedError as WorkspaceError).message).toContain('revoked');
  });

  it('refuses when the wallet service is not registered, and when an entry has no value', async () => {
    const noWallet = await resolveGitToken(USER, 'gh', null).catch((err) => err);
    expect((noWallet as WorkspaceError).code).toBe('AUTH_FAILED');

    const empty = await resolveGitToken(USER, 'gh', { resolveForUse: jest.fn(async () => '') }).catch((err) => err);
    expect((empty as WorkspaceError).code).toBe('AUTH_FAILED');
    expect((empty as WorkspaceError).message).toContain('has no value');
  });

  it('never echoes the token in a refusal', async () => {
    const error = await resolveGitToken(USER, 'gh', {
      resolveForUse: jest.fn(async () => {
        throw Object.assign(new Error(`could not decrypt ${TOKEN}`), { code: 'ENCRYPTION_NOT_CONFIGURED' });
      }),
    }).catch((err) => err);
    // The wallet's own message is already secret-free (it carries a key, never a
    // value); what this guards is that nothing here re-words it with a token.
    expect(JSON.stringify({ message: (error as WorkspaceError).message })).not.toContain(TOKEN);
    expect((error as WorkspaceError).code).toBe('AUTH_FAILED');
  });
});
