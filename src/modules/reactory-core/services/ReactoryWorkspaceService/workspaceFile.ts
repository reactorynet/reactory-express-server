import fs from 'fs';
import path from 'path';

/**
 * The `.code-workspace` file, read and written without rewriting it.
 *
 * A workspace file belongs to the user and is usually committed to git, so a
 * parse/serialise round trip is not acceptable: it would drop comments, reorder
 * keys and reformat `settings`/`extensions`, turning a one-folder edit into a
 * file-sized diff (decision D3). Only the byte range of the `folders` array
 * value is ever replaced; everything else — comments, key order, indentation,
 * line endings, BOM, trailing newline — stays exactly as it was.
 *
 * When that range cannot be located with confidence, or the edited text does
 * not re-parse to the object we expected, the edit is refused with
 * `WORKSPACE_INVALID` and the file is left untouched.
 */

/* ------------------------------------------------------------------ errors */

/**
 * Every refusal this feature makes carries a code the client can act on, so
 * the UI never has to read a message string.
 */
export type WorkspaceErrorCode =
  | 'WORKSPACE_NOT_FOUND'
  | 'WORKSPACE_INVALID'
  | 'INVALID_PATH'
  | 'PATH_OUTSIDE_WORKSPACE'
  | 'FOLDER_MISSING'
  | 'FOLDER_EXISTS'
  | 'FOLDER_DUPLICATE'
  | 'NOT_A_GIT_REPO'
  | 'GIT_UNAVAILABLE'
  // WP-03 — item CRUD inside a workspace folder (decision D5).
  | 'ITEM_EXISTS'
  | 'ITEM_NOT_FOUND'
  | 'DIRECTORY_NOT_EMPTY'
  | 'INVALID_NAME'
  /* the git mutations (WP-07) */
  | 'DIRTY_WORKING_TREE'
  | 'BRANCH_EXISTS'
  | 'BRANCH_NOT_FOUND'
  | 'INVALID_BRANCH_NAME'
  | 'NON_FAST_FORWARD'
  | 'CONFLICT'
  | 'OPERATION_IN_PROGRESS'
  | 'AUTH_FAILED'
  // The remote uses a transport this deployment does not allow — ssh on a
  // hosted server, `git://`, `ext::`. Nothing was connected to: git refused
  // before a socket was opened.
  | 'REMOTE_TRANSPORT_UNSUPPORTED'
  | 'REMOTE_UNREACHABLE'
  | 'RATE_LIMITED'
  | 'BRANCH_CHECKED_OUT'
  | 'BRANCH_NOT_MERGED'
  | 'NO_UPSTREAM'
  // WP-11 — the whole feature is behind the core.WorkspaceGit@1.0.0 flag.
  | 'FEATURE_DISABLED';

export const WORKSPACE_ERROR_CODES: readonly WorkspaceErrorCode[] = [
  'WORKSPACE_NOT_FOUND',
  'WORKSPACE_INVALID',
  'INVALID_PATH',
  'PATH_OUTSIDE_WORKSPACE',
  'FOLDER_MISSING',
  'FOLDER_EXISTS',
  'FOLDER_DUPLICATE',
  'NOT_A_GIT_REPO',
  'GIT_UNAVAILABLE',
  'ITEM_EXISTS',
  'ITEM_NOT_FOUND',
  'DIRECTORY_NOT_EMPTY',
  'INVALID_NAME',
  'DIRTY_WORKING_TREE',
  'BRANCH_EXISTS',
  'BRANCH_NOT_FOUND',
  'INVALID_BRANCH_NAME',
  'NON_FAST_FORWARD',
  'CONFLICT',
  'OPERATION_IN_PROGRESS',
  'AUTH_FAILED',
  'REMOTE_TRANSPORT_UNSUPPORTED',
  'REMOTE_UNREACHABLE',
  'RATE_LIMITED',
  'BRANCH_CHECKED_OUT',
  'BRANCH_NOT_MERGED',
  'NO_UPSTREAM',
  'FEATURE_DISABLED',
];

/** The one error type this feature throws. `code` is the contract. */
export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;
  readonly details?: string;

  constructor(code: WorkspaceErrorCode, message: string, details?: string) {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
    this.details = details;
    // Keeps `instanceof` working when the class is down-levelled.
    Object.setPrototypeOf(this, WorkspaceError.prototype);
  }
}

/** Refuse, always with the same code: the file cannot be read or edited safely. */
const invalid = (message: string, details?: string): never => {
  throw new WorkspaceError('WORKSPACE_INVALID', message, details);
};

/* ----------------------------------------------------------- jsonc scanning */

const isJsonSpace = (char: string): boolean =>
  char === ' ' || char === '\t' || char === '\n' || char === '\r';

const hasBom = (text: string): boolean => text.charCodeAt(0) === 0xfeff;

/**
 * Offset just past the string that starts at `start` (which must be the opening
 * quote). Escaped quotes do not end the string, and a raw newline inside one
 * means the string is unterminated — JSON forbids it.
 */
const stringEnd = (text: string, start: number): number => {
  let i = start + 1;
  while (i < text.length) {
    const char = text[i];
    if (char === '\\') {
      i += 2;
      continue;
    }
    if (char === '"') return i + 1;
    if (char === '\n') break;
    i += 1;
  }
  return invalid('Unterminated string in the workspace file', `offset ${start}`);
};

/** Offset of the first character that is neither whitespace nor a comment. */
const skipSpaceAndComments = (text: string, from: number): number => {
  let i = from;
  while (i < text.length) {
    const char = text[i];
    if (isJsonSpace(char)) {
      i += 1;
      continue;
    }
    if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) return invalid('Unterminated block comment in the workspace file', `offset ${i}`);
      i = end + 2;
      continue;
    }
    break;
  }
  return i;
};

/**
 * Offset just past a value (string, object, array or literal) starting at `at`.
 *
 * Only the shape matters here — `parseJsonc` is what validates the content — so
 * objects and arrays are matched by bracket counting over strings and comments.
 */
const valueEnd = (text: string, at: number): number => {
  const char = text[at];
  if (char === '"') return stringEnd(text, at);
  if (char === '{' || char === '[') {
    const stack: string[] = [char === '{' ? '}' : ']'];
    let i = at + 1;
    while (i < text.length) {
      i = skipSpaceAndComments(text, i);
      if (i >= text.length) break;
      const inner = text[i];
      if (inner === '"') {
        i = stringEnd(text, i);
        continue;
      }
      if (inner === '{' || inner === '[') {
        stack.push(inner === '{' ? '}' : ']');
        i += 1;
        continue;
      }
      if (inner === '}' || inner === ']') {
        if (stack.pop() !== inner) {
          return invalid('Mismatched brackets in the workspace file', `offset ${i}`);
        }
        i += 1;
        if (stack.length === 0) return i;
        continue;
      }
      i += 1;
    }
    return invalid('Unterminated array or object in the workspace file', `offset ${at}`);
  }
  // A literal: number, true, false or null. Ends at a delimiter or a comment.
  let i = at;
  while (i < text.length && !isJsonSpace(text[i]) && !',]}:'.includes(text[i]) && text[i] !== '/') i += 1;
  if (i === at) return invalid('Unexpected character in the workspace file', `offset ${at}`);
  return i;
};

/** The text with every comment replaced by blanks: newlines are kept so JSON.parse still reports the right line. */
const blankComments = (text: string): string => {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === '"') {
      const end = stringEnd(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      out += ' ';
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) return invalid('Unterminated block comment in the workspace file', `offset ${i}`);
      out += text.slice(i, end + 2).replace(/[^\r\n]/g, ' ');
      i = end + 2;
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
};

/** Remove the commas that sit before a closing bracket (JSONC allows them, JSON does not). */
const stripTrailingCommas = (text: string): string => {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === '"') {
      const end = stringEnd(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (char === ',') {
      let j = i + 1;
      while (j < text.length && isJsonSpace(text[j])) j += 1;
      if (text[j] === ']' || text[j] === '}') {
        out += ' ';
        i += 1;
        continue;
      }
    }
    out += char;
    i += 1;
  }
  return out;
};

/**
 * Parse JSON with comments and trailing commas (the dialect VS Code writes).
 * A leading BOM is ignored. Anything unparseable is `WORKSPACE_INVALID`.
 */
export function parseJsonc(text: string): unknown {
  const source = hasBom(text) ? text.slice(1) : text;
  const cleaned = stripTrailingCommas(blankComments(source));
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    return invalid('The workspace file is not valid JSONC', err instanceof Error ? err.message : String(err));
  }
}

/* ------------------------------------------------------------- the model */

const FOLDER_KEYS = ['name', 'path'];

/**
 * One entry of `folders[]`. Keys Reactory does not know about are kept, and
 * written back, so a folder object a user or another tool enriched survives an
 * edit made here.
 */
export interface IWorkspaceFolderEntry {
  path: string;
  name?: string;
  [key: string]: unknown;
}

export interface IWorkspaceFile {
  /** The parsed file. `folders` here is still the raw array as parsed. */
  data: Record<string, unknown>;
  /** The folder entries, in file order. Each is a fresh object. */
  entries: IWorkspaceFolderEntry[];
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Read a `.code-workspace` document.
 *
 * `folders` must be an array when present (`WORKSPACE_INVALID` otherwise).
 * Entries that are not objects, or that have no string `path`, are skipped —
 * the same leniency `ReactoryFileService.getUserFiles` has always had, so a
 * file the explorer lists today does not become unreadable here.
 */
export function parseWorkspaceFile(text: string): IWorkspaceFile {
  const parsed = parseJsonc(text);
  if (!isPlainObject(parsed)) {
    return invalid('A .code-workspace file must hold a JSON object at the top level');
  }
  const raw = parsed.folders;
  if (raw !== undefined && !Array.isArray(raw)) {
    return invalid('"folders" in a .code-workspace file must be an array');
  }
  const entries: IWorkspaceFolderEntry[] = [];
  (Array.isArray(raw) ? raw : []).forEach((entry) => {
    if (!isPlainObject(entry) || typeof entry.path !== 'string') return;
    // `{ ...entry, path }` keeps every key the file has, in file order.
    entries.push({ ...entry, path: entry.path } as IWorkspaceFolderEntry);
  });
  return { data: parsed, entries };
}

/* ------------------------------------------------------------- path helpers */

/** A folder entry's path: relative ones resolve against the workspace file's own folder. */
export function resolveFolderPath(workspaceDir: string, folderPath: string): string {
  return path.isAbsolute(folderPath) ? path.normalize(folderPath) : path.resolve(workspaceDir, folderPath);
}

/** Forward-slashed path of a folder relative to the workspace file's folder. */
export function relativeFolderPath(workspaceDir: string, absolutePath: string): string {
  const relative = path.relative(workspaceDir, absolutePath);
  return relative === '' ? '.' : relative.split(path.sep).join('/');
}

/**
 * The string to store in the file for a folder: relative (as `./x`) when the
 * folder sits inside the workspace file's folder — which is what makes the
 * workspace portable — and absolute when it does not.
 */
export function toWorkspaceFolderPath(workspaceDir: string, absolutePath: string): string {
  const relative = path.relative(workspaceDir, absolutePath);
  if (relative === '') return '.';
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return absolutePath;
  return `./${relative.split(path.sep).join('/')}`;
}

/** The workspace name: the file name without `.code-workspace`. */
export function deriveWorkspaceName(workspaceFilePath: string): string {
  const base = path.basename(workspaceFilePath);
  const stripped = base.replace(/\.code-workspace$/i, '');
  return stripped.length > 0 ? stripped : base;
}

/** Resolved paths that the file lists more than once. */
export function duplicateFolderPaths(entries: IWorkspaceFolderEntry[], workspaceDir: string): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  entries.forEach((entry) => {
    const resolved = resolveFolderPath(workspaceDir, entry.path);
    if (seen.has(resolved)) duplicates.add(resolved);
    else seen.add(resolved);
  });
  return [...duplicates];
}

/**
 * Index of the entry a caller's `folderPath` points at, or -1.
 *
 * Matched by resolved path first so a caller can pass either the absolute path
 * from the read model or the string the file itself stores; `resolver` lets the
 * caller canonicalise both sides (symlinked home, `/var` -> `/private/var`).
 */
export function findFolderIndex(
  entries: IWorkspaceFolderEntry[],
  workspaceDir: string,
  folderPath: string,
  resolver: (candidate: string) => string = (candidate) => candidate,
): number {
  const target = resolver(resolveFolderPath(workspaceDir, folderPath));
  const byPath = entries.findIndex(
    (entry) => resolver(resolveFolderPath(workspaceDir, entry.path)) === target,
  );
  if (byPath !== -1) return byPath;
  return entries.findIndex((entry) => entry.path === folderPath);
}

/* ----------------------------------------------------- locating the range */

export interface FoldersSpan {
  /** Offset of the `[` that opens the folders array. */
  start: number;
  /** Offset just past the `]` that closes it. */
  end: number;
  /** Indentation of the line the `"folders"` key sits on. */
  keyIndent: string;
  /** True when the key is not the first thing on its line (`{ "folders": [`). */
  inline: boolean;
}

export interface WorkspaceScan {
  /** The range of the `folders` array value, or null when the file has no `folders` key. */
  folders: FoldersSpan | null;
  /** Offset just past the top-level `{`. */
  rootStart: number;
  /** Offset of the top-level `}`. */
  rootEnd: number;
  /** Offset just past the value of the last member, or null for an empty object. */
  lastMemberEnd: number | null;
  /** Indentation of the line the top-level `{` sits on. */
  rootIndent: string;
  eol: string;
  indentUnit: string;
}

/** The whitespace the line containing `offset` starts with, and whether `offset` is the first thing on it. */
const lineIndentAt = (text: string, offset: number): { indent: string; inline: boolean } => {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const prefix = text.slice(lineStart, offset);
  const match = /^[ \t]*/.exec(prefix);
  const indent = match ? match[0] : '';
  return { indent, inline: indent.length !== prefix.length };
};

const detectEol = (text: string): string => (text.includes('\r\n') ? '\r\n' : '\n');

/**
 * The unit one level of indentation is made of: the shortest indentation any
 * line in the file uses. A file with no indentation at all gets two spaces.
 */
const inferIndentUnit = (text: string): string => {
  let unit = '';
  text.split(/\r?\n/).forEach((line) => {
    if (line.trim().length === 0) return;
    const match = /^[ \t]*/.exec(line);
    const indent = match ? match[0] : '';
    if (indent.length === 0) return;
    if (unit === '' || indent.length < unit.length) unit = indent;
  });
  if (unit.length === 0) return '  ';
  if (/^ +$/.test(unit)) return unit;
  if (/^\t+$/.test(unit)) return '\t';
  return '  ';
};

/**
 * Walk the top-level object of a workspace file and report where the `folders`
 * array is, without interpreting anything else.
 *
 * Everything here is string-, escape- and comment-aware: a `"folders"` inside a
 * comment or a string is not a member key, and a `[` inside one is not a value.
 * Two `folders` keys — which JSONC permits and which would make the intended
 * edit ambiguous — are refused.
 */
export function scanWorkspace(text: string): WorkspaceScan {
  const start = hasBom(text) ? 1 : 0;
  const open = skipSpaceAndComments(text, start);
  if (text[open] !== '{') {
    return invalid('A .code-workspace file must hold a JSON object at the top level');
  }

  const rootIndent = lineIndentAt(text, open).indent;
  let folders: FoldersSpan | null = null;
  let lastMemberEnd: number | null = null;

  let i = open + 1;
  for (;;) {
    i = skipSpaceAndComments(text, i);
    if (i >= text.length) return invalid('The workspace file ends before its closing brace');
    if (text[i] === '}') {
      return {
        folders,
        rootStart: open + 1,
        rootEnd: i,
        lastMemberEnd,
        rootIndent,
        eol: detectEol(text),
        indentUnit: inferIndentUnit(text),
      };
    }
    if (text[i] !== '"') return invalid('Expected a property name in the workspace file', `offset ${i}`);

    const keyStart = i;
    const keyEnd = stringEnd(text, keyStart);
    const key = parseKey(text.slice(keyStart, keyEnd));

    const colon = skipSpaceAndComments(text, keyEnd);
    if (text[colon] !== ':') return invalid('Expected ":" after a property name', `offset ${colon}`);

    const valueStart = skipSpaceAndComments(text, colon + 1);
    const end = valueEnd(text, valueStart);
    lastMemberEnd = end;

    if (key === 'folders') {
      if (text[valueStart] !== '[') {
        return invalid('"folders" in a .code-workspace file must be an array');
      }
      if (folders) return invalid('"folders" appears more than once in the workspace file');
      const { indent, inline } = lineIndentAt(text, keyStart);
      folders = { start: valueStart, end, keyIndent: indent, inline };
    }

    i = skipSpaceAndComments(text, end);
    if (text[i] === ',') {
      i += 1;
      continue;
    }
    if (text[i] === '}') continue;
    return invalid('Expected "," or "}" after a property value', `offset ${i}`);
  }
}

/** The text of a quoted key, unescaped. */
const parseKey = (quoted: string): string => {
  try {
    return JSON.parse(quoted) as string;
  } catch {
    return invalid('A property name in the workspace file is not a valid string');
  }
};

/* ------------------------------------------------------------- rendering */

export interface RenderStyle {
  eol: string;
  indentUnit: string;
  /** Indentation of the line the `"folders"` key sits on (and the array's closing `]`). */
  keyIndent: string;
  /** Render on one line, for a file whose `"folders"` key shares its line with `{`. */
  inline?: boolean;
}

/** Keys in the order they are written: `name` then `path`, then anything else the entry carries. */
const orderedKeys = (entry: IWorkspaceFolderEntry): string[] => {
  const keys = Object.keys(entry).filter((key) => entry[key] !== undefined);
  const known = FOLDER_KEYS.filter((key) => keys.includes(key));
  return [...known, ...keys.filter((key) => !known.includes(key))];
};

const renderEntryInline = (entry: IWorkspaceFolderEntry): string =>
  `{ ${orderedKeys(entry)
    .map((key) => `${JSON.stringify(key)}: ${JSON.stringify(entry[key])}`)
    .join(', ')} }`;

/** The `folders` array value, laid out in the indentation the file already uses. */
export function renderFoldersArray(entries: IWorkspaceFolderEntry[], style: RenderStyle): string {
  if (style.inline === true) {
    return `[${entries.map(renderEntryInline).join(', ')}]`;
  }
  if (entries.length === 0) return '[]';
  const entryIndent = style.keyIndent + style.indentUnit;
  const propIndent = entryIndent + style.indentUnit;
  const rendered = entries
    .map((entry) => {
      const props = orderedKeys(entry)
        .map((key) => `${propIndent}${JSON.stringify(key)}: ${JSON.stringify(entry[key])}`)
        .join(`,${style.eol}`);
      return `${entryIndent}{${style.eol}${props}${style.eol}${entryIndent}}`;
    })
    .join(`,${style.eol}`);
  return `[${style.eol}${rendered}${style.eol}${style.keyIndent}]`;
}

/** JSON with object keys sorted, so two parses of the same object compare equal whatever their key order. */
const stableStringify = (value: unknown): string => {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
};

/* ---------------------------------------------------------------- editing */

/**
 * The document with its `folders` array replaced by `entries`, and nothing else
 * touched. Throws `WORKSPACE_INVALID` when the array cannot be located or the
 * result does not re-parse to the object that was intended.
 */
export function updateWorkspaceFolders(text: string, entries: IWorkspaceFolderEntry[]): string {
  const { data } = parseWorkspaceFile(text);
  const scan = scanWorkspace(text);

  const next = scan.folders
    ? replaceFoldersArray(text, scan, entries)
    : insertFoldersMember(text, scan, entries);

  verifyWorkspaceEdit(next, { ...data, folders: entries });
  return next;
}

const replaceFoldersArray = (text: string, scan: WorkspaceScan, entries: IWorkspaceFolderEntry[]): string => {
  const span = scan.folders as FoldersSpan;
  const rendered = renderFoldersArray(entries, {
    eol: scan.eol,
    indentUnit: scan.indentUnit,
    keyIndent: span.keyIndent,
    inline: span.inline,
  });
  return text.slice(0, span.start) + rendered + text.slice(span.end);
};

/**
 * Add a `folders` member to an object that has none, right after the last
 * member's value (or right after `{` when the object is empty). A comma that
 * was already there — a trailing comma before `}` — simply ends up after the
 * new member, so the result is still valid JSONC.
 */
const insertFoldersMember = (text: string, scan: WorkspaceScan, entries: IWorkspaceFolderEntry[]): string => {
  const memberIndent = scan.rootIndent + scan.indentUnit;
  const rendered = renderFoldersArray(entries, {
    eol: scan.eol,
    indentUnit: scan.indentUnit,
    keyIndent: memberIndent,
  });
  const member = `"folders": ${rendered}`;
  const prefix = scan.lastMemberEnd === null ? scan.eol : `,${scan.eol}`;
  const at = scan.lastMemberEnd === null ? scan.rootStart : scan.lastMemberEnd;
  return text.slice(0, at) + prefix + memberIndent + member + text.slice(at);
};

/**
 * Refuse the edit unless the new text parses to exactly the object we meant to
 * write. Cheap insurance against a scanner mistake reaching the user's file.
 */
export const verifyWorkspaceEdit = (next: string, expected: Record<string, unknown>): void => {
  let reparsed: unknown;
  try {
    reparsed = parseJsonc(next);
  } catch (err) {
    return invalid(
      'The edited workspace file could not be verified and was not written',
      err instanceof Error ? err.message : String(err),
    );
  }
  if (stableStringify(reparsed) !== stableStringify(expected)) {
    invalid('The edited workspace file did not re-parse to the expected content and was not written');
  }
};

/* ----------------------------------------------------------- creating files */

/** The document a brand new workspace file starts as: folders only, 2-space indent, trailing newline. */
export function renderWorkspaceFile(
  entries: IWorkspaceFolderEntry[],
  style: { eol?: string; indentUnit?: string } = {},
): string {
  const eol = style.eol ?? '\n';
  const indentUnit = style.indentUnit ?? '  ';
  const folders = renderFoldersArray(entries, { eol, indentUnit, keyIndent: indentUnit });
  return `{${eol}${indentUnit}"folders": ${folders}${eol}}${eol}`;
}

/**
 * Write a workspace file atomically: a temp file in the same folder, then a
 * rename, then the original mode reapplied. A reader therefore always sees a
 * whole file, never a half-written one, and an editor that had it open keeps
 * the permissions it had.
 */
export function writeWorkspaceFile(filePath: string, content: string): void {
  const directory = path.dirname(filePath);
  const mode = fs.existsSync(filePath) ? fs.statSync(filePath).mode & 0o777 : 0o644;
  const temp = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temp, content, { encoding: 'utf8', mode });
    fs.renameSync(temp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    } catch {
      // The temp file is already gone; the write error is the one worth raising.
    }
    throw err;
  }
  fs.chmodSync(filePath, mode);
}
