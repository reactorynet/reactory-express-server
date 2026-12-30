/**
 * Rules for `${...}` templates in pages and forms that agents write.
 *
 * Forms evaluate templates with lodash, which runs whatever is between the
 * braces as JavaScript, in the reader's browser and, for a form title, on the
 * server. Text written by an agent may therefore only name a value.
 */

const EXPRESSION = /\$\{([^}]*)\}/g;
const PATH_EXPRESSION = /^\s*[A-Za-z_$][\w$]*(?:\.[\w$-]+|\[\d+\])*\s*$/;
const FORBIDDEN_SEGMENT = /(?:^|\.)(?:constructor|prototype|__proto__)(?:\.|\[|$)/;

/** True for a plain dotted path such as `data.orders[0].total`. */
export const isDataPath = (path: unknown): path is string =>
  typeof path === 'string' && PATH_EXPRESSION.test(path) && !FORBIDDEN_SEGMENT.test(path.trim());

/** Explains what is wrong with the templates in a string, or returns null. */
export const templateProblem = (text: string): string | null => {
  if (text.includes('<%')) return 'uses "<%", which runs as code. Use ${path.to.value} instead.';
  const closed = text.match(EXPRESSION) || [];
  if ((text.match(/\$\{/g) || []).length !== closed.length) return 'has a "${" without a closing "}".';
  for (const match of closed) {
    const expression = match.slice(2, -1);
    if (!isDataPath(expression)) {
      return `uses "${match}". Only a path such as \${data.total} is allowed, not an expression.`;
    }
  }
  return null;
};

/** What tool results hold in place of something that was taken out. */
const REMOVED = /\[(?:DEPTH-LIMIT|REDACTED|Circular)\]/;

/** Explains that a text is what is left of something, or returns null. */
export const removedProblem = (text: string): string | null =>
  (REMOVED.test(text) ? `holds ${REMOVED.exec(text)[0]}, which marks a part that was left out when it was read. Read it again and keep that part.` : null);

/** The paths a string refers to. */
export const templatePaths = (text: string): string[] =>
  (text.match(EXPRESSION) || []).map((match) => match.slice(2, -1).trim());

/** Calls `visit` for every string in a JSON value, with its location. */
export const walkStrings = (
  value: unknown,
  visit: (text: string, path: string, key: string) => void,
  path = '',
  key = '',
): void => {
  if (typeof value === 'string') {
    visit(value, path, key);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => walkStrings(item, visit, `${path}[${index}]`, key));
  } else if (value && typeof value === 'object') {
    Object.keys(value).forEach((name) =>
      walkStrings((value as Record<string, unknown>)[name], visit, path ? `${path}.${name}` : name, name));
  }
};

/** Calls `visit` for every key in a JSON value, with its location. */
export const walkKeys = (
  value: unknown,
  visit: (key: string, path: string) => void,
  path = '',
): void => {
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkKeys(item, visit, `${path}[${index}]`));
  } else if (value && typeof value === 'object') {
    Object.keys(value).forEach((name) => {
      const at = path ? `${path}.${name}` : name;
      visit(name, at);
      walkKeys((value as Record<string, unknown>)[name], visit, at);
    });
  }
};
