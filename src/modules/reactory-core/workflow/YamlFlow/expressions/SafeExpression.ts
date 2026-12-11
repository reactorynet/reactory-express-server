/**
 * Safe expressions for restricted workflow definitions.
 *
 * A trusted definition evaluates its `condition`, `while` and `for_each`
 * expressions with `new Function`, which runs author text as server code. A
 * restricted definition (one an ordinary user wrote) uses this evaluator
 * instead: the expression is parsed with acorn and the tree is interpreted
 * here. Nothing is ever executed, and only the constructs below are accepted.
 *
 * Allowed:
 *   - literals: strings, numbers, booleans, `null`, the name `undefined`, and
 *     array literals of allowed expressions;
 *   - the names `input`, `inputs`, `variables`, `env`, `steps`, `step`,
 *     `stepResults` and `workflow`, bound by the caller (each call site binds
 *     them as its trusted evaluator does; a name the site does not bind behaves
 *     as an undeclared name did, see "Missing values" below);
 *   - property access (`a.b`, `a[expr]`, `a?.b`) on plain objects and arrays,
 *     own data properties only, plus `length` and indices of strings and arrays;
 *   - unary `!`, `-`, `+`, `typeof`, `void`;
 *   - comparison `==`, `!=`, `===`, `!==`, `<`, `<=`, `>`, `>=`;
 *   - arithmetic `+`, `-`, `*`, `/`, `%`, `**`;
 *   - logical `&&`, `||`, `??` and the conditional `a ? b : c`;
 *   - calls to `Number(x)`, `String(x)`, `Boolean(x)`;
 *   - the methods `includes`, `startsWith`, `endsWith`, `indexOf`,
 *     `toLowerCase`, `toUpperCase`, `trim` on strings, and `includes`, `indexOf`
 *     on arrays.
 *
 * Refused (an error, never a quiet `false`): every other call, including any
 * call through a computed property; function and arrow expressions; assignment
 * and update; `new`; `this`; template literals, tagged or not; object literals;
 * regular expression and BigInt literals; sequences; `in`, `instanceof`,
 * `delete` and the bitwise operators; comments; any other name (`process`,
 * `require`, `globalThis`, `JSON`, ...); and the property names `__proto__`,
 * `constructor` and `prototype`, however they are written or computed.
 * Reading a property that holds a function or an accessor, or reading from an
 * object that is not plain data, is refused too.
 *
 * `${...}` fragments: `"${step.check.ok} !== true"` is accepted. Each fragment
 * is parsed as an expression of its own and stands in the outer expression as
 * one value, so the value it yields can never change what the expression
 * means. No value is ever pasted into expression text.
 *
 * Missing values: as with `new Function`, reading a property of `undefined` or
 * `null`, using a name the call site does not bind, or a type error in an
 * operator makes the whole expression `undefined`. A missing path is not a
 * refusal.
 */

import { Node, parse, parseExpressionAt } from 'acorn';

/** Names an expression may refer to. */
export const SAFE_EXPRESSION_NAMES: readonly string[] = [
  'input',
  'inputs',
  'variables',
  'env',
  'steps',
  'step',
  'stepResults',
  'workflow',
];

/** Functions an expression may call. */
export const SAFE_EXPRESSION_FUNCTIONS: readonly string[] = ['Number', 'String', 'Boolean'];

/** Methods an expression may call on a string, with the most arguments each takes. */
export const SAFE_STRING_METHODS: Readonly<Record<string, number>> = {
  includes: 2,
  startsWith: 2,
  endsWith: 2,
  indexOf: 2,
  toLowerCase: 0,
  toUpperCase: 0,
  trim: 0,
};

/** Methods an expression may call on an array, with the most arguments each takes. */
export const SAFE_ARRAY_METHODS: Readonly<Record<string, number>> = {
  includes: 2,
  indexOf: 2,
};

/** Property names that are refused wherever they appear. */
export const FORBIDDEN_PROPERTY_NAMES: readonly string[] = ['__proto__', 'constructor', 'prototype'];

export interface SafeExpressionLimits {
  /** Most characters in the expression text. */
  maxLength: number;
  /** Most syntax nodes, counting every `${...}` fragment. */
  maxNodes: number;
  /** Deepest nesting of syntax nodes. */
  maxDepth: number;
}

export const DEFAULT_SAFE_EXPRESSION_LIMITS: Readonly<SafeExpressionLimits> = {
  maxLength: 1000,
  maxNodes: 200,
  maxDepth: 32,
};

export type SafeExpressionRefusalReason =
  | 'syntax'
  | 'too_long'
  | 'too_complex'
  | 'too_deep'
  | 'construct'
  | 'name'
  | 'property'
  | 'call'
  | 'value';

export const EXPRESSION_NOT_ALLOWED_CODE = 'EXPRESSION_NOT_ALLOWED';

/** A construct the evaluator does not accept. Always fails the step; never read as `false`. */
export class SafeExpressionError extends Error {
  public readonly code = EXPRESSION_NOT_ALLOWED_CODE;

  constructor(
    public readonly reason: SafeExpressionRefusalReason,
    public readonly detail: string,
  ) {
    super(`Expression refused: ${detail}`);
    this.name = 'SafeExpressionError';
  }
}

/** A parsed, checked expression, ready to evaluate any number of times. */
export interface CompiledSafeExpression {
  readonly source: string;
  /** Root of the checked tree. Fragments are already spliced in. */
  readonly root: Node;
}

/** Bindings for one evaluation. A name in SAFE_EXPRESSION_NAMES that is absent is unbound. */
export type SafeExpressionScope = Partial<Record<string, unknown>>;

// ── Internal signals ─────────────────────────────────────────────────────────

/** The expression reads a missing path or hits a type error: its value is undefined. */
class Miss {}
const MISS = new Miss();

/** An optional chain met null or undefined: the chain's value is undefined. */
class ShortCircuit {}
const SHORT_CIRCUIT = new ShortCircuit();

const NAMES = new Set(SAFE_EXPRESSION_NAMES);
const FUNCTIONS = new Set(SAFE_EXPRESSION_FUNCTIONS);
const FORBIDDEN = new Set(FORBIDDEN_PROPERTY_NAMES);
const METHOD_ARITY: Record<string, number> = { ...SAFE_ARRAY_METHODS, ...SAFE_STRING_METHODS };
const UNARY = new Set(['!', '-', '+', 'typeof', 'void']);
const BINARY = new Set(['==', '!=', '===', '!==', '<', '<=', '>', '>=', '+', '-', '*', '/', '%', '**']);
const LOGICAL = new Set(['&&', '||', '??']);

const FRAGMENT_PREFIX = '__reactoryExpressionFragment';
// preserveParens: a parenthesised fragment's node must span its parentheses, so
// the closing "}" is found where it really is.
const ACORN_OPTIONS = { ecmaVersion: 2022 as const, sourceType: 'script' as const, preserveParens: true };

/** How a refused construct is described. */
const CONSTRUCT_REFUSALS: Record<string, string> = {
  ThisExpression: '`this` is not allowed',
  FunctionExpression: 'function expressions are not allowed',
  ArrowFunctionExpression: 'arrow functions are not allowed',
  AssignmentExpression: 'assignment is not allowed',
  UpdateExpression: '`++` and `--` are not allowed',
  NewExpression: '`new` is not allowed',
  TaggedTemplateExpression: 'tagged templates are not allowed',
  TemplateLiteral: 'template literals are not allowed',
  ObjectExpression: 'object literals are not allowed',
  SequenceExpression: 'the comma operator is not allowed',
  SpreadElement: 'spread (`...`) is not allowed',
  ClassExpression: 'classes are not allowed',
  AwaitExpression: '`await` is not allowed',
  YieldExpression: '`yield` is not allowed',
  ImportExpression: '`import()` is not allowed',
  MetaProperty: '`new.target` and `import.meta` are not allowed',
  Super: '`super` is not allowed',
};

function refuse(reason: SafeExpressionRefusalReason, detail: string): never {
  throw new SafeExpressionError(reason, detail);
}

function checkPropertyName(name: string): void {
  if (FORBIDDEN.has(name)) {
    refuse('property', `the property name "${name}" is not allowed`);
  }
}

// ── Compilation ──────────────────────────────────────────────────────────────

/** Length of a quoted string starting at `start`, or the rest of the text when unterminated. */
function skipString(source: string, start: number): number {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return source.length;
}

/**
 * Replace every `${...}` fragment outside a string literal with a placeholder
 * name, and parse each fragment on its own. Returns the outer text and the
 * fragment trees keyed by placeholder.
 */
function extractFragments(source: string): { text: string; fragments: Map<string, Node> } {
  const fragments = new Map<string, Node>();
  let text = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      const end = skipString(source, i);
      text += source.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
      refuse('construct', 'comments are not allowed');
    }
    if (ch === '$' && source[i + 1] === '{') {
      let inner: Node;
      try {
        inner = parseExpressionAt(source, i + 2, ACORN_OPTIONS) as Node;
      } catch (err) {
        refuse('syntax', `the \${...} fragment at position ${i} could not be parsed: ${(err as Error).message}`);
      }
      let close = inner.end;
      while (close < source.length && /\s/.test(source[close])) close += 1;
      if (source[close] !== '}') {
        refuse('syntax', `the \${...} fragment at position ${i} is not closed by "}"`);
      }
      const placeholder = `${FRAGMENT_PREFIX}${fragments.size}`;
      fragments.set(placeholder, inner);
      // Padded so a fragment can never join a neighbouring name or become call arguments.
      text += ` ${placeholder} `;
      i = close + 1;
      continue;
    }
    text += ch;
    i += 1;
  }
  return { text, fragments };
}

/**
 * Parse and check an expression. Throws SafeExpressionError for anything the
 * evaluator does not accept; never evaluates anything.
 */
export function compileSafeExpression(
  source: string,
  limits: SafeExpressionLimits = DEFAULT_SAFE_EXPRESSION_LIMITS,
): CompiledSafeExpression {
  if (typeof source !== 'string') {
    refuse('syntax', 'an expression must be a string');
  }
  if (source.length > limits.maxLength) {
    refuse('too_long', `the expression is ${source.length} characters long; the limit is ${limits.maxLength}`);
  }
  if (source.includes(FRAGMENT_PREFIX)) {
    refuse('name', `names starting with "${FRAGMENT_PREFIX}" are reserved`);
  }
  if (source.trim().length === 0) {
    refuse('syntax', 'the expression is empty');
  }

  const { text, fragments } = extractFragments(source);

  let program: any;
  try {
    program = parse(text, ACORN_OPTIONS);
  } catch (err) {
    refuse('syntax', `the expression could not be parsed: ${(err as Error).message}`);
  }
  if (program.body.length !== 1 || program.body[0].type !== 'ExpressionStatement') {
    refuse('syntax', 'only a single expression is allowed, not statements');
  }

  let nodes = 0;
  const used = new Set<string>();

  const check = (node: any, depth: number): any => {
    nodes += 1;
    if (nodes > limits.maxNodes) {
      refuse('too_complex', `the expression has more than ${limits.maxNodes} parts`);
    }
    if (depth > limits.maxDepth) {
      refuse('too_deep', `the expression is nested more than ${limits.maxDepth} levels deep`);
    }
    const next = depth + 1;

    switch (node.type) {
      case 'Literal': {
        if (node.regex) refuse('construct', 'regular expression literals are not allowed');
        if (node.bigint !== undefined) refuse('construct', 'BigInt literals are not allowed');
        return node;
      }

      case 'Identifier': {
        const fragment = fragments.get(node.name);
        if (fragment) {
          if (used.has(node.name)) refuse('syntax', 'a ${...} fragment was used twice');
          used.add(node.name);
          return check(fragment, depth);
        }
        if (node.name === 'undefined' || NAMES.has(node.name)) return node;
        if (FUNCTIONS.has(node.name)) {
          refuse('call', `${node.name} may only be called, as ${node.name}(value)`);
        }
        refuse(
          'name',
          `the name "${node.name}" is not available; expressions may use ${SAFE_EXPRESSION_NAMES.join(', ')}`,
        );
      }

      case 'ArrayExpression': {
        node.elements = node.elements.map((element: any) => {
          if (element === null) refuse('construct', 'array holes are not allowed');
          if (element.type === 'SpreadElement') refuse('construct', 'spread (`...`) is not allowed');
          return check(element, next);
        });
        return node;
      }

      case 'UnaryExpression': {
        if (!UNARY.has(node.operator)) {
          refuse('construct', `the operator "${node.operator}" is not allowed`);
        }
        node.argument = check(node.argument, next);
        return node;
      }

      case 'BinaryExpression': {
        if (!BINARY.has(node.operator)) {
          refuse('construct', `the operator "${node.operator}" is not allowed`);
        }
        node.left = check(node.left, next);
        node.right = check(node.right, next);
        return node;
      }

      case 'LogicalExpression': {
        if (!LOGICAL.has(node.operator)) {
          refuse('construct', `the operator "${node.operator}" is not allowed`);
        }
        node.left = check(node.left, next);
        node.right = check(node.right, next);
        return node;
      }

      case 'ConditionalExpression': {
        node.test = check(node.test, next);
        node.consequent = check(node.consequent, next);
        node.alternate = check(node.alternate, next);
        return node;
      }

      case 'ChainExpression': {
        node.expression = check(node.expression, next);
        return node;
      }

      case 'ParenthesizedExpression':
        // Grouping only: the checked tree holds what is inside.
        return check(node.expression, next);

      case 'MemberExpression': {
        if (node.object.type === 'Super') refuse('construct', '`super` is not allowed');
        node.object = check(node.object, next);
        if (node.computed) {
          if (node.property.type === 'Literal' && typeof node.property.value === 'string') {
            checkPropertyName(node.property.value);
          }
          node.property = check(node.property, next);
        } else {
          if (node.property.type !== 'Identifier') {
            refuse('construct', 'private names are not allowed');
          }
          checkPropertyName(node.property.name);
        }
        return node;
      }

      case 'CallExpression': {
        if (node.optional) refuse('call', 'optional calls (`?.()`) are not allowed');
        const callee = node.callee;
        let maxArgs: number;
        if (callee.type === 'Identifier' && FUNCTIONS.has(callee.name)) {
          maxArgs = 1;
        } else if (callee.type === 'MemberExpression') {
          if (callee.computed) {
            refuse('call', 'calls through a computed property (`a[b]()`) are not allowed');
          }
          if (callee.property.type !== 'Identifier') refuse('construct', 'private names are not allowed');
          const method = callee.property.name;
          checkPropertyName(method);
          if (!Object.prototype.hasOwnProperty.call(METHOD_ARITY, method)) {
            refuse('call', `the method "${method}" may not be called; ${allowedCallsText()}`);
          }
          maxArgs = METHOD_ARITY[method];
          if (callee.object.type === 'Super') refuse('construct', '`super` is not allowed');
          callee.object = check(callee.object, next + 1);
          nodes += 1;
        } else {
          refuse('call', `only these calls are allowed: ${allowedCallsText()}`);
        }
        if (node.arguments.length > maxArgs) {
          refuse('call', `too many arguments: at most ${maxArgs} allowed here`);
        }
        node.arguments = node.arguments.map((arg: any) => {
          if (arg.type === 'SpreadElement') refuse('construct', 'spread (`...`) is not allowed');
          return check(arg, next);
        });
        return node;
      }

      default:
        refuse('construct', CONSTRUCT_REFUSALS[node.type] || `"${node.type}" is not allowed`);
    }
  };

  const root = check(program.body[0].expression, 1);
  if (used.size !== fragments.size) {
    refuse('syntax', 'a ${...} fragment is not part of the expression');
  }
  return { source, root };
}

function allowedCallsText(): string {
  return (
    `Number(), String(), Boolean(), string ${Object.keys(SAFE_STRING_METHODS).join(', ')} ` +
    `and array ${Object.keys(SAFE_ARRAY_METHODS).join(', ')}`
  );
}

/**
 * Why an expression would be refused, or null when it is accepted. Pure; used
 * by the save-time check.
 */
export function explainSafeExpressionRefusal(
  source: string,
  limits: SafeExpressionLimits = DEFAULT_SAFE_EXPRESSION_LIMITS,
): SafeExpressionError | null {
  try {
    compileSafeExpression(source, limits);
    return null;
  } catch (err) {
    if (err instanceof SafeExpressionError) return err;
    throw err;
  }
}

// ── Values ───────────────────────────────────────────────────────────────────

function isPrimitive(value: unknown): boolean {
  return value === null || (typeof value !== 'object' && typeof value !== 'function');
}

/** A plain object: its prototype is null or a root `Object.prototype` (of any realm). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/**
 * The primitive JavaScript would convert a value to, computed here so that no
 * method of the value is ever invoked. Only plain data converts; anything else
 * is refused.
 */
/** Deepest array nesting converted to a string; deeper data is refused. */
const MAX_CONVERSION_DEPTH = 64;

function toPrimitive(value: unknown, seen: Set<unknown> = new Set()): unknown {
  if (isPrimitive(value)) return value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return '';
    if (seen.size >= MAX_CONVERSION_DEPTH) refuse('value', 'the array is nested too deeply to convert');
    seen.add(value);
    const parts: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const element = readProperty(value, String(index));
      parts.push(element === null || element === undefined ? '' : String(toPrimitive(element, seen)));
    }
    seen.delete(value);
    return parts.join(',');
  }
  if (isPlainObject(value)) return '[object Object]';
  refuse('value', 'only plain data (strings, numbers, booleans, plain objects and arrays) can be compared or converted');
}

/** Read an own data property, as the evaluator allows it. */
function readProperty(target: unknown, key: string): unknown {
  checkPropertyName(key);
  if (target === null || target === undefined) throw MISS;

  if (typeof target === 'string') {
    if (key === 'length') return target.length;
    if (/^(0|[1-9]\d*)$/.test(key)) return target[Number(key)];
    return undefined;
  }
  if (typeof target !== 'object') {
    // Numbers, booleans and other primitives have no own properties.
    if (typeof target === 'function') refuse('value', 'functions are not data');
    return undefined;
  }
  if (!Array.isArray(target) && !isPlainObject(target)) {
    refuse('value', 'properties can be read from plain objects and arrays only');
  }
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (!descriptor) return undefined;
  if (descriptor.get || descriptor.set) refuse('value', `the property "${key}" is an accessor, not data`);
  if (typeof descriptor.value === 'function') refuse('value', `the property "${key}" is a function, not data`);
  return descriptor.value;
}

function propertyKey(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) {
    return String(value);
  }
  refuse('property', 'a computed property name must be a string or a number');
}

/** Run a native operator on primitives; a type error makes the expression undefined, as in JavaScript. */
function native<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof SafeExpressionError) throw err;
    throw MISS;
  }
}

function binary(operator: string, left: unknown, right: unknown): unknown {
  switch (operator) {
    case '===':
      return left === right;
    case '!==':
      return left !== right;
    case '==':
    case '!=': {
      let equal: boolean;
      if (isPrimitive(left) && isPrimitive(right)) {
        // eslint-disable-next-line eqeqeq
        equal = native(() => left == right);
      } else if (!isPrimitive(left) && !isPrimitive(right)) {
        equal = left === right;
      } else {
        const l = toPrimitive(left);
        const r = toPrimitive(right);
        // eslint-disable-next-line eqeqeq
        equal = native(() => l == r);
      }
      return operator === '==' ? equal : !equal;
    }
    default: {
      const l: any = toPrimitive(left);
      const r: any = toPrimitive(right);
      return native(() => {
        switch (operator) {
          case '<': return l < r;
          case '<=': return l <= r;
          case '>': return l > r;
          case '>=': return l >= r;
          case '+': return l + r;
          case '-': return l - r;
          case '*': return l * r;
          case '/': return l / r;
          case '%': return l % r;
          case '**': return l ** r;
          default: return refuse('construct', `the operator "${operator}" is not allowed`);
        }
      });
    }
  }
}

function callMethod(receiver: unknown, method: string, args: unknown[]): unknown {
  if (receiver === null || receiver === undefined) throw MISS;
  if (typeof receiver === 'string' && Object.prototype.hasOwnProperty.call(SAFE_STRING_METHODS, method)) {
    const converted = args.map((arg, index) =>
      index === 0 ? native(() => String(toPrimitive(arg))) : native(() => Number(toPrimitive(arg))),
    );
    switch (method) {
      case 'includes': return String.prototype.includes.call(receiver, converted[0], converted[1]);
      case 'startsWith': return String.prototype.startsWith.call(receiver, converted[0], converted[1]);
      case 'endsWith': return String.prototype.endsWith.call(receiver, converted[0], converted[1]);
      case 'indexOf': return String.prototype.indexOf.call(receiver, converted[0], converted[1]);
      case 'toLowerCase': return String.prototype.toLowerCase.call(receiver);
      case 'toUpperCase': return String.prototype.toUpperCase.call(receiver);
      case 'trim': return String.prototype.trim.call(receiver);
      default: break;
    }
  }
  if (Array.isArray(receiver) && Object.prototype.hasOwnProperty.call(SAFE_ARRAY_METHODS, method)) {
    const from = args.length > 1 ? native(() => Number(toPrimitive(args[1]))) : undefined;
    // Element comparison is strict or SameValueZero: no element is converted or called.
    switch (method) {
      case 'includes': return Array.prototype.includes.call(receiver, args[0], from);
      case 'indexOf': return Array.prototype.indexOf.call(receiver, args[0], from);
      default: break;
    }
  }
  // As in JavaScript, where the method would not exist on this value: a type error.
  throw MISS;
}

// ── Evaluation ───────────────────────────────────────────────────────────────

function evaluateNode(node: any, scope: SafeExpressionScope): unknown {
  switch (node.type) {
    case 'Literal':
      return node.value;

    case 'Identifier': {
      if (node.name === 'undefined') return undefined;
      if (!NAMES.has(node.name)) refuse('name', `the name "${node.name}" is not available`);
      // A name the call site does not bind fails as an undeclared name would.
      if (!Object.prototype.hasOwnProperty.call(scope, node.name)) throw MISS;
      return scope[node.name];
    }

    case 'ArrayExpression':
      return node.elements.map((element: any) => evaluateNode(element, scope));

    case 'UnaryExpression': {
      if (node.operator === 'typeof') {
        if (node.argument.type === 'Identifier' && !Object.prototype.hasOwnProperty.call(scope, node.argument.name)) {
          if (node.argument.name !== 'undefined' && !NAMES.has(node.argument.name)) {
            refuse('name', `the name "${node.argument.name}" is not available`);
          }
          return 'undefined';
        }
        const value = evaluateNode(node.argument, scope);
        if (typeof value === 'function') refuse('value', 'functions are not data');
        return typeof value;
      }
      const value = evaluateNode(node.argument, scope);
      switch (node.operator) {
        case '!': return !value;
        case 'void': return undefined;
        case '-': {
          const p: any = toPrimitive(value);
          return native(() => -p);
        }
        case '+': {
          const p: any = toPrimitive(value);
          return native(() => +p);
        }
        default: return refuse('construct', `the operator "${node.operator}" is not allowed`);
      }
    }

    case 'BinaryExpression':
      return binary(node.operator, evaluateNode(node.left, scope), evaluateNode(node.right, scope));

    case 'LogicalExpression': {
      const left = evaluateNode(node.left, scope);
      switch (node.operator) {
        case '&&': return left ? evaluateNode(node.right, scope) : left;
        case '||': return left ? left : evaluateNode(node.right, scope);
        case '??': return left === null || left === undefined ? evaluateNode(node.right, scope) : left;
        default: return refuse('construct', `the operator "${node.operator}" is not allowed`);
      }
    }

    case 'ConditionalExpression':
      return evaluateNode(node.test, scope)
        ? evaluateNode(node.consequent, scope)
        : evaluateNode(node.alternate, scope);

    case 'ChainExpression':
      try {
        return evaluateNode(node.expression, scope);
      } catch (signal) {
        if (signal === SHORT_CIRCUIT) return undefined;
        throw signal;
      }

    case 'MemberExpression': {
      const target = evaluateNode(node.object, scope);
      if (node.optional && (target === null || target === undefined)) throw SHORT_CIRCUIT;
      const key = node.computed ? propertyKey(evaluateNode(node.property, scope)) : node.property.name;
      return readProperty(target, key);
    }

    case 'CallExpression': {
      const callee = node.callee;
      if (callee.type === 'Identifier') {
        const arg = node.arguments.length > 0 ? evaluateNode(node.arguments[0], scope) : undefined;
        const none = node.arguments.length === 0;
        switch (callee.name) {
          case 'Number': return none ? 0 : native(() => Number(toPrimitive(arg)));
          case 'String': return none ? '' : native(() => String(toPrimitive(arg)));
          case 'Boolean': return Boolean(arg);
          default: return refuse('call', `${callee.name}() may not be called`);
        }
      }
      // Checked at compile time: a non-computed member naming an allowed method.
      const receiver = evaluateNode(callee.object, scope);
      if (callee.optional && (receiver === null || receiver === undefined)) throw SHORT_CIRCUIT;
      checkPropertyName(callee.property.name);
      const args = node.arguments.map((arg: any) => evaluateNode(arg, scope));
      return callMethod(receiver, callee.property.name, args);
    }

    default:
      // Unreachable for a compiled tree; fail closed if it ever is not.
      return refuse('construct', `"${node.type}" is not allowed`);
  }
}

const COMPILE_CACHE_LIMIT = 500;
const compileCache = new Map<string, CompiledSafeExpression | SafeExpressionError>();

function compileCached(source: string): CompiledSafeExpression {
  let entry = compileCache.get(source);
  if (!entry) {
    try {
      entry = compileSafeExpression(source);
    } catch (err) {
      if (!(err instanceof SafeExpressionError)) throw err;
      entry = err;
    }
    if (compileCache.size >= COMPILE_CACHE_LIMIT) compileCache.delete(compileCache.keys().next().value as string);
    compileCache.set(source, entry);
  }
  if (entry instanceof SafeExpressionError) throw new SafeExpressionError(entry.reason, entry.detail);
  return entry;
}

/**
 * Evaluate an expression against the given bindings. Returns its value, or
 * undefined when it reads a missing path. Throws SafeExpressionError for any
 * refused construct, at compile time or (for a computed property name, a
 * function or accessor value, or non-plain data) while evaluating.
 */
export function evaluateSafeExpression(
  expression: string | CompiledSafeExpression,
  scope: SafeExpressionScope,
): unknown {
  const compiled = typeof expression === 'string' ? compileCached(expression) : expression;
  try {
    return evaluateNode(compiled.root, scope);
  } catch (signal) {
    if (signal === MISS || signal === SHORT_CIRCUIT) return undefined;
    throw signal;
  }
}

/**
 * Bindings for an expression evaluated by a step (ConditionStep, WhileStep),
 * exactly as their trusted evaluator binds names: `input`, `variables`, `env`
 * (the instance env), `step` (the step results) and `workflow`.
 */
export function stepExpressionScope(context: {
  workflowInputs?: unknown;
  variables?: unknown;
  env?: unknown;
  stepResults?: unknown;
  workflow?: unknown;
}): SafeExpressionScope {
  return {
    input: context.workflowInputs,
    variables: context.variables,
    env: context.env,
    step: context.stepResults,
    workflow: context.workflow,
  };
}
