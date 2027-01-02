import {
  GIT_ALLOWED_PROTOCOLS,
  GIT_ALLOWED_PROTOCOLS_DESKTOP,
  GIT_SSH_COMMAND,
  gitTransportPolicy,
  remoteProtocol,
  sshAllowed,
} from '../transport';

/**
 * The transport policy is the one thing about the git runner that differs by
 * deployment (REACTORY-302016408/20270101/2877480512).
 *
 * Hosted stays exactly as it was: three transports, ssh pinned non-interactive
 * and blind to `~/.ssh/config` (decision D2 — a hosted server holds no ssh key).
 * A desktop install (`IS_DESKTOP_INSTALL=true`) runs on the user's own machine
 * as the user, so ssh is their own credential: the protocol is allowed and no
 * `GIT_SSH_COMMAND` is set, so `~/.ssh/config` and the ssh-agent supply the
 * identity. `-F /dev/null` there fails with `Permission denied (publickey)`.
 */
describe('gitTransportPolicy — hosted (the default)', () => {
  it('allows file, https and http only, and pins ssh non-interactive', () => {
    const policy = gitTransportPolicy(false);

    expect(policy.allowProtocol).toBe(GIT_ALLOWED_PROTOCOLS);
    expect(policy.allowProtocol).toBe('file:https:http');
    expect(policy.allowProtocol).not.toContain('ssh');

    expect(policy.sshCommand).toBe(GIT_SSH_COMMAND);
    expect(policy.sshCommand).toContain('-F /dev/null');
    expect(policy.sshCommand).toContain('BatchMode=yes');
    expect(policy.sshCommand).toContain('IdentitiesOnly=yes');
    expect(policy.sshCommand).toContain('StrictHostKeyChecking=yes');

    expect(policy.sshAllowed).toBe(false);
  });
});

describe('gitTransportPolicy — desktop (IS_DESKTOP_INSTALL=true)', () => {
  it('allows ssh and sets no ssh command at all', () => {
    const policy = gitTransportPolicy(true);

    expect(policy.allowProtocol).toBe(GIT_ALLOWED_PROTOCOLS_DESKTOP);
    expect(policy.allowProtocol).toBe('file:https:http:ssh');
    // The hosted transports are all still there: desktop adds ssh, it does not
    // exchange one allow-list for another.
    expect(policy.allowProtocol.split(':')).toEqual(
      expect.arrayContaining(['file', 'https', 'http', 'ssh']),
    );

    // Not a laxer command — no command: the user's own ssh config and agent.
    expect(policy.sshCommand).toBeNull();

    expect(policy.sshAllowed).toBe(true);
  });

  it('never discards the user ssh config', () => {
    expect(gitTransportPolicy(true).sshCommand ?? '').not.toContain('-F /dev/null');
    expect(gitTransportPolicy(true).sshCommand ?? '').not.toContain('IdentitiesOnly');
  });
});

describe('the policy reads this process environment', () => {
  const saved = process.env.IS_DESKTOP_INSTALL;

  afterEach(() => {
    if (saved === undefined) delete process.env.IS_DESKTOP_INSTALL;
    else process.env.IS_DESKTOP_INSTALL = saved;
  });

  it('is desktop only for the exact value "true"', () => {
    process.env.IS_DESKTOP_INSTALL = 'true';
    expect(sshAllowed()).toBe(true);
    expect(gitTransportPolicy().allowProtocol).toContain('ssh');
    expect(gitTransportPolicy().sshCommand).toBeNull();

    ['false', 'TRUE', '1', 'yes', ''].forEach((value) => {
      process.env.IS_DESKTOP_INSTALL = value;
      expect(sshAllowed()).toBe(false);
      expect(gitTransportPolicy().allowProtocol).toBe('file:https:http');
      expect(gitTransportPolicy().sshCommand).toBe(GIT_SSH_COMMAND);
    });

    // Unset is the hosted default.
    delete process.env.IS_DESKTOP_INSTALL;
    expect(sshAllowed()).toBe(false);
    expect(gitTransportPolicy().sshCommand).toBe(GIT_SSH_COMMAND);
  });
});

describe('remoteProtocol — the transport a remote address names', () => {
  it('reads both spellings of ssh, the scp-like one having no scheme', () => {
    expect(remoteProtocol('git@github.com:reactorynet/reactory-express-server.git')).toBe('ssh');
    expect(remoteProtocol('git@github.com:reactorynet/repo')).toBe('ssh');
    expect(remoteProtocol('github.com:reactorynet/repo.git')).toBe('ssh');
    expect(remoteProtocol('ssh://git@github.com/reactorynet/repo.git')).toBe('ssh');
    expect(remoteProtocol('ssh://github.com/repo.git')).toBe('ssh');
    expect(remoteProtocol('git+ssh://git@github.com/repo.git')).toBe('ssh');
  });

  it('reads https, http and git by their scheme', () => {
    expect(remoteProtocol('https://github.com/reactorynet/repo.git')).toBe('https');
    expect(remoteProtocol('https://ghp_token@github.com/reactorynet/repo.git')).toBe('https');
    expect(remoteProtocol('http://git.internal/repo.git')).toBe('http');
    expect(remoteProtocol('git://example.invalid/nope.git')).toBe('git');
  });

  it('reads a local path as file', () => {
    expect(remoteProtocol('/srv/git/private.git')).toBe('file');
    expect(remoteProtocol('./remote.git')).toBe('file');
    expect(remoteProtocol('../remote.git')).toBe('file');
    expect(remoteProtocol('~/repos/remote.git')).toBe('file');
    expect(remoteProtocol('file:///srv/git/private.git')).toBe('file');
    // A Windows drive letter is a path, not `host:path`.
    expect(remoteProtocol('C:\\repos\\remote.git')).toBe('file');
    expect(remoteProtocol('D:/repos/remote.git')).toBe('file');
  });

  it('reads a remote helper — a command line, not a transport — as other', () => {
    expect(remoteProtocol('ext::sh -c touch% /tmp/pwned')).toBe('other');
    expect(remoteProtocol('')).toBe('other');
  });
});
