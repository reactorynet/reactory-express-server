/**
 * Which git transports this deployment may use, and what a remote's own address
 * says its transport is.
 *
 * The answer depends on **where the server runs**, and it is the one place that
 * decides it:
 *
 * - **hosted (the default)** — the server is a shared deployment and holds no
 *   ssh key, by decision D2 (a key stored in a profile folder would be served
 *   publicly by the CDN). `ssh` is not an allowed transport, and `GIT_SSH_COMMAND`
 *   pins ssh non-interactive and blind to `~/.ssh/config` — a config this server
 *   never had any business reading, whose `ProxyCommand` is arbitrary command
 *   execution.
 * - **desktop (`IS_DESKTOP_INSTALL=true`)** — the server runs on the user's own
 *   machine, as the user. ssh is the user's own credential, exactly as it is for
 *   `git push` in a terminal, so `ssh` is allowed and no `GIT_SSH_COMMAND` is
 *   set: git and ssh read the user's own `~/.ssh/config` and ssh-agent. Pinning
 *   `-F /dev/null` here would discard the identity (`Host github.com` →
 *   `IdentityFile …`) and fail with `Permission denied (publickey)`.
 *
 * `isDesktop()` from `../pathScope` is the predicate the rest of the service
 * already uses for the path roots, so the deployment is asked once, in one way.
 * (`reactory-reactor/ai/tool-environment.ts` has an equivalent `isLocalMode()`
 * for its own purposes; core asks `pathScope`.)
 */
import { isDesktop } from '../pathScope';

/**
 * The transports a git child may use on a **hosted** server. `GIT_ALLOW_PROTOCOL`
 * makes git refuse any other — `ssh`, `git://`, and above all an `ext::` style
 * remote helper, which is a command line. `file` covers a repository on this
 * host's disk.
 */
export const GIT_ALLOWED_PROTOCOLS = 'file:https:http';

/**
 * The same on a desktop install, where the user's own ssh identity is a
 * credential the server is running as. `ssh` covers both spellings: git parses
 * `ssh://git@host/path` and scp-like `git@host:path` as the `ssh` protocol, so
 * `git+ssh` does not need naming here (measured with git 2.4x: an scp-like
 * remote is refused as `transport 'ssh' not allowed` when `ssh` is absent from
 * this list, and accepted when it is present).
 */
export const GIT_ALLOWED_PROTOCOLS_DESKTOP = `${GIT_ALLOWED_PROTOCOLS}:ssh`;

/**
 * Pinned so ssh can never be interactive, never read `~/.ssh/config` (whose
 * `ProxyCommand` is arbitrary command execution) and never offer a key: a hosted
 * server holds no SSH key by decision D2.
 *
 * This is the second lock. The first is `GIT_ALLOW_PROTOCOL` above: git refuses
 * an `ssh` (or `git://`, or `ext::`) transport itself, before it would start
 * ssh — `fatal: transport 'ssh' not allowed` — and `write.ts` reports that as
 * `REMOTE_TRANSPORT_UNSUPPORTED`.
 *
 * Never set on a desktop install: see the file comment.
 */
export const GIT_SSH_COMMAND =
  'ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o PasswordAuthentication=no -o StrictHostKeyChecking=yes';

/** What a remote that needs ssh is told on a hosted server (decision D2, WP-11). */
export const SSH_NOT_SUPPORTED_MESSAGE =
  'This server supports https token remotes only — a remote that needs ssh cannot be used';

/** The same, for any other transport the runner does not allow (`git://`, `ext::`). */
export const TRANSPORT_NOT_ALLOWED_MESSAGE =
  'The remote uses a transport this server does not allow (https, http and local paths only)';

/** The transports a git child is given, and whether ssh is usable here. */
export interface IGitTransportPolicy {
  /** The value for the child's `GIT_ALLOW_PROTOCOL`. */
  allowProtocol: string;
  /**
   * The value for the child's `GIT_SSH_COMMAND`, or null when the child must be
   * given none — so that ssh uses the user's own config and agent.
   */
  sshCommand: string | null;
  /** True when an ssh remote may be used in this deployment. */
  sshAllowed: boolean;
}

/**
 * The policy for one deployment. `desktop` defaults to this process's own
 * environment; it is a parameter so the two branches can be tested side by
 * side, in a process that can only be one of them.
 */
export function gitTransportPolicy(desktop: boolean = isDesktop()): IGitTransportPolicy {
  if (desktop) {
    // The desktop server runs on the user's own machine as the user: ssh is
    // their own credential and their own ssh config supplies the identity. No
    // `GIT_SSH_COMMAND` at all — not a laxer one — so nothing this server
    // invented stands between git and the user's ssh.
    return { allowProtocol: GIT_ALLOWED_PROTOCOLS_DESKTOP, sshCommand: null, sshAllowed: true };
  }
  return { allowProtocol: GIT_ALLOWED_PROTOCOLS, sshCommand: GIT_SSH_COMMAND, sshAllowed: false };
}

/** True when this deployment may use an ssh remote — read by the client as `sshAllowed`. */
export const sshAllowed = (): boolean => gitTransportPolicy().sshAllowed;

/* --------------------------------------------------------- remote protocol */

/**
 * The transport a remote's address names. `other` for an address in no shape
 * this module knows — a remote helper (`ext::…`) is the case that matters: it
 * is not a transport, it is a command line.
 */
export type GitRemoteProtocol = 'https' | 'http' | 'ssh' | 'git' | 'file' | 'other';

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
/**
 * A remote helper — `ext::sh -c …` — is a scheme followed by `::`. It is not a
 * transport but a command line, so it must be recognised before the scp-like
 * shape below reads `ext:` as a host.
 */
const REMOTE_HELPER = /^[A-Za-z][A-Za-z0-9+.-]*::/;
/** `[user@]host:path` — an scp-like remote: no scheme, a colon before any slash. */
const SCP_LIKE = /^[^:/\s]+:/;
/** A Windows drive path is a local path, not `host:path`. */
const WINDOWS_PATH = /^[A-Za-z]:[\\/]/;

/**
 * Read the transport out of a remote address, without interpreting the address
 * any further: nothing here resolves a host or opens a socket.
 *
 * Both shapes ssh has are recognised — `ssh://git@host/path` by its scheme, and
 * the scp-like `git@host:path` (or `host:path`) by its colon — because the
 * scp-like form has no scheme at all and a client that only looked at schemes
 * would read it as a local path.
 */
export function remoteProtocol(remote: string): GitRemoteProtocol {
  const raw = typeof remote === 'string' ? remote.trim() : '';
  if (raw.length === 0) return 'other';

  const scheme = SCHEME.exec(raw);
  if (scheme) {
    switch (scheme[1].toLowerCase()) {
      case 'https':
        return 'https';
      case 'http':
        return 'http';
      case 'ssh':
      case 'git+ssh':
      case 'ssh+git':
        return 'ssh';
      case 'git':
        return 'git';
      case 'file':
        return 'file';
      default:
        // `ext::`, a remote helper or any scheme git would have to look up.
        return 'other';
    }
  }

  if (REMOTE_HELPER.test(raw)) return 'other';
  if (WINDOWS_PATH.test(raw)) return 'file';
  if (raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../') || raw.startsWith('~')) {
    return 'file';
  }
  if (SCP_LIKE.test(raw)) return 'ssh';
  // Nothing but a relative path is left.
  return 'file';
}
