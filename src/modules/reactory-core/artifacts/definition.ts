import { parse, Kind } from 'graphql';
import type {
  ArtifactBlock,
  ArtifactBlockType,
  ArtifactDefinition,
  ArtifactIssue,
  ArtifactPanel,
  ArtifactValidation,
} from '../types/Artifact';
import { isDataPath, removedProblem, templatePaths, templateProblem, walkKeys, walkStrings } from './templates';
import { componentProblem, findComponent } from './catalogue';

export const ARTIFACT_LIMITS = {
  blocks: 150,
  depth: 5,
  dataSources: 20,
  bytes: 512 * 1024,
  minRefreshSeconds: 10,
};

const BLOCK_TYPES: ArtifactBlockType[] = ['content', 'form', 'component', 'section', 'tabs', 'accordion'];
const SURFACES = ['none', 'paper', 'outlined', 'card'];
const MAX_WIDTHS = ['sm', 'md', 'lg', 'xl', 'full'];
const BREAKPOINTS = ['xs', 'sm', 'md', 'lg', 'xl'];
const SLUG = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const IDENTIFIER = /^[A-Za-z][\w-]*$/;
const COMPONENT_FQN = /^[A-Za-z][\w-]*\.[A-Za-z][\w-]*(?:@\d+\.\d+\.\d+)?$/;
/** The names a template may start with. */
const SCOPE_ROOTS = ['data', 'params', 'query', 'user', 'artifact'];

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export const isArtifactSlug = (slug: unknown): slug is string =>
  typeof slug === 'string' && slug.length <= 120 && SLUG.test(slug);

const panelsOf = (block: ArtifactBlock): ArtifactPanel[] => (Array.isArray(block.panels) ? block.panels : []);

/** Calls `visit` for every block, parents first. */
export const walkBlocks = (
  blocks: ArtifactBlock[] | undefined,
  visit: (block: ArtifactBlock) => void,
): void => {
  (Array.isArray(blocks) ? blocks : []).filter(isObject).forEach((block) => {
    visit(block as unknown as ArtifactBlock);
    walkBlocks((block as unknown as ArtifactBlock).blocks, visit);
    panelsOf(block as unknown as ArtifactBlock).filter(isObject).forEach((panel) => walkBlocks(panel.blocks, visit));
  });
};

/**
 * Gives every block and panel an id, so that a later edit can name the part it
 * changes and the page keeps its state between renders.
 */
export const normaliseDefinition = (definition: ArtifactDefinition): ArtifactDefinition => {
  const taken = new Set<string>();
  walkBlocks(definition.blocks, (block) => {
    if (block.id) taken.add(block.id);
    panelsOf(block).forEach((panel) => { if (panel?.id) taken.add(panel.id); });
  });

  const nextId = (prefix: string): string => {
    let index = 1;
    while (taken.has(`${prefix}-${index}`)) index += 1;
    taken.add(`${prefix}-${index}`);
    return `${prefix}-${index}`;
  };

  const withIds = (blocks: ArtifactBlock[]): ArtifactBlock[] =>
    blocks.map((block) => {
      const next: ArtifactBlock = { ...block, id: block.id || nextId(block.type) };
      if (Array.isArray(block.blocks)) next.blocks = withIds(block.blocks);
      if (Array.isArray(block.panels)) {
        next.panels = block.panels.map((panel) => ({
          ...panel,
          id: panel.id || nextId('panel'),
          blocks: withIds(panel.blocks || []),
        }));
      }
      return next;
    });

  return { ...definition, blocks: withIds(definition.blocks) };
};

/**
 * Checks a page definition and describes every problem at once, so that its
 * author can correct them in one pass.
 */
export const validateDefinition = (definition: unknown): ArtifactValidation => {
  const errors: ArtifactIssue[] = [];
  const warnings: ArtifactIssue[] = [];
  const error = (path: string, message: string) => errors.push({ path, message });
  const warn = (path: string, message: string) => warnings.push({ path, message });

  if (!isObject(definition)) {
    error('definition', 'must be an object with a "blocks" array.');
    return { valid: false, errors, warnings };
  }

  const bytes = Buffer.byteLength(JSON.stringify(definition), 'utf8');
  if (bytes > ARTIFACT_LIMITS.bytes) {
    error('definition', `is ${bytes} bytes. The limit is ${ARTIFACT_LIMITS.bytes}. Load large data with a data source.`);
    return { valid: false, errors, warnings };
  }

  const def = definition as unknown as ArtifactDefinition;
  const ids = new Set<string>();
  const dataKeys = new Set<string>(isObject(def.data) ? Object.keys(def.data) : []);
  let blockCount = 0;

  const checkId = (id: unknown, path: string) => {
    if (id === undefined) return;
    if (typeof id !== 'string' || !IDENTIFIER.test(id)) {
      error(`${path}.id`, 'must start with a letter and hold only letters, digits, "-" and "_".');
    } else if (ids.has(id)) {
      error(`${path}.id`, `"${id}" is used more than once.`);
    } else {
      ids.add(id);
    }
  };

  const checkRoles = (roles: unknown, path: string) => {
    if (roles !== undefined && !(Array.isArray(roles) && roles.every((role) => typeof role === 'string'))) {
      error(`${path}.roles`, 'must be an array of role names.');
    }
  };

  const checkBlocks = (blocks: unknown, path: string, depth: number) => {
    if (!Array.isArray(blocks)) {
      error(path, 'must be an array of blocks.');
      return;
    }
    if (depth > ARTIFACT_LIMITS.depth) {
      error(path, `is nested more than ${ARTIFACT_LIMITS.depth} levels deep.`);
      return;
    }
    blocks.forEach((block, index) => checkBlock(block, `${path}[${index}]`, depth));
  };

  const checkBlock = (candidate: unknown, path: string, depth: number) => {
    blockCount += 1;
    if (!isObject(candidate)) {
      error(path, 'must be an object.');
      return;
    }
    const block = candidate as unknown as ArtifactBlock;
    checkId(block.id, path);
    checkRoles(block.roles, path);

    if (block.surface !== undefined && !SURFACES.includes(block.surface)) {
      error(`${path}.surface`, `must be one of ${SURFACES.join(', ')}.`);
    }
    if (block.size !== undefined) {
      if (!isObject(block.size)) {
        error(`${path}.size`, 'must be an object such as { "xs": 12, "md": 6 }.');
      } else {
        Object.entries(block.size).forEach(([breakpoint, columns]) => {
          if (!BREAKPOINTS.includes(breakpoint)) {
            error(`${path}.size.${breakpoint}`, `is not a breakpoint. Use ${BREAKPOINTS.join(', ')}.`);
          } else if (!Number.isInteger(columns) || (columns as number) < 1 || (columns as number) > 12) {
            error(`${path}.size.${breakpoint}`, 'must be a whole number from 1 to 12.');
          }
        });
      }
    }
    if (block.when !== undefined) {
      if (!isObject(block.when) || !isDataPath(block.when.path)) {
        error(`${path}.when`, 'needs a "path" such as "data.region".');
      } else if (!['exists', 'equals', 'notEquals', 'in'].some((test) => test in block.when)) {
        error(`${path}.when`, 'needs one of "exists", "equals", "notEquals" or "in".');
      } else if ('in' in block.when && !Array.isArray(block.when.in)) {
        error(`${path}.when.in`, 'must be an array.');
      }
    }

    switch (block.type) {
      case 'content':
        if (Boolean(block.slug) === (typeof block.content === 'string')) {
          error(path, 'a content block needs either "slug" (managed content) or "content" (text held by the page), not both.');
        }
        if (block.format !== undefined && !['markdown', 'text'].includes(block.format)) {
          error(`${path}.format`, 'must be "markdown" or "text". Save HTML as managed content and refer to it by slug.');
        }
        break;

      case 'form':
        if (typeof block.formId !== 'string' || !block.formId) {
          error(`${path}.formId`, 'is required. Save the form first, then use its id.');
        }
        if (block.bindTo !== undefined) {
          if (!isDataPath(block.bindTo) || /^data\b/.test(block.bindTo)) {
            error(`${path}.bindTo`, 'must be a path below "data", written without the "data." prefix, such as "filters".');
          } else {
            dataKeys.add(block.bindTo.split(/[.[]/)[0]);
          }
        }
        if (block.bindOn !== undefined && !['change', 'submit'].includes(block.bindOn)) {
          error(`${path}.bindOn`, 'must be "change" or "submit".');
        }
        break;

      case 'component': {
        const fqn = block.componentFqn;
        if (typeof fqn !== 'string' || !COMPONENT_FQN.test(fqn)) {
          error(`${path}.componentFqn`, 'must be a component name such as "core.BarChart@1.0.0".');
        } else if (componentProblem(fqn)) {
          error(`${path}.componentFqn`, componentProblem(fqn));
        } else {
          const entry = findComponent(fqn);
          if (!entry) {
            warn(`${path}.componentFqn`, `${fqn} is not in the component catalogue. Check that the client registers it.`);
          } else {
            (entry.props || []).filter((prop) => prop.required).forEach((prop) => {
              if (!isObject(block.props) || block.props[prop.name] === undefined) {
                error(`${path}.props.${prop.name}`, `is required by ${entry.fqn}.`);
              }
            });
          }
        }
        if (block.props !== undefined && !isObject(block.props)) error(`${path}.props`, 'must be an object.');
        break;
      }

      case 'section':
        checkBlocks(block.blocks, `${path}.blocks`, depth + 1);
        break;

      case 'tabs':
      case 'accordion':
        if (!Array.isArray(block.panels) || block.panels.length === 0) {
          error(`${path}.panels`, 'must be a non-empty array of { "title", "blocks" }.');
        } else {
          block.panels.forEach((panel, index) => {
            const at = `${path}.panels[${index}]`;
            if (!isObject(panel)) {
              error(at, 'must be an object.');
              return;
            }
            checkId(panel.id, at);
            if (typeof panel.title !== 'string' || !panel.title) error(`${at}.title`, 'is required.');
            checkBlocks(panel.blocks, `${at}.blocks`, depth + 1);
          });
        }
        break;

      default:
        error(`${path}.type`, `must be one of ${BLOCK_TYPES.join(', ')}.`);
    }
  };

  if (def.maxWidth !== undefined && !MAX_WIDTHS.includes(def.maxWidth)) {
    error('maxWidth', `must be one of ${MAX_WIDTHS.join(', ')}.`);
  }
  if (def.spacing !== undefined && !(typeof def.spacing === 'number' && def.spacing >= 0 && def.spacing <= 10)) {
    error('spacing', 'must be a number from 0 to 10.');
  }
  if (def.data !== undefined && !isObject(def.data)) error('data', 'must be an object.');

  if (def.dataSources !== undefined) {
    if (!Array.isArray(def.dataSources)) {
      error('dataSources', 'must be an array.');
    } else {
      if (def.dataSources.length > ARTIFACT_LIMITS.dataSources) {
        error('dataSources', `holds more than ${ARTIFACT_LIMITS.dataSources} entries.`);
      }
      const sourceIds = new Set<string>();
      def.dataSources.forEach((source, index) => {
        const path = `dataSources[${index}]`;
        if (!isObject(source)) {
          error(path, 'must be an object.');
          return;
        }
        if (typeof source.id !== 'string' || !/^[A-Za-z]\w*$/.test(source.id)) {
          error(`${path}.id`, 'must start with a letter and hold only letters, digits and "_".');
        } else if (sourceIds.has(source.id)) {
          error(`${path}.id`, `"${source.id}" is used more than once.`);
        } else {
          sourceIds.add(source.id);
          dataKeys.add(source.id);
        }
        checkRoles(source.roles, path);
        const problem = queryProblem(source.query);
        if (problem) error(`${path}.query`, problem);
        if (source.variables !== undefined && !isObject(source.variables)) {
          error(`${path}.variables`, 'must be an object.');
        }
        if (source.resultPath !== undefined && !isDataPath(source.resultPath)) {
          error(`${path}.resultPath`, 'must be a path into the response, such as "orders.items".');
        }
        if (source.requires !== undefined
          && !(Array.isArray(source.requires) && source.requires.every(isDataPath))) {
          error(`${path}.requires`, 'must be an array of paths such as "data.filters.region".');
        }
        if (source.refreshOn !== undefined
          && !(Array.isArray(source.refreshOn) && source.refreshOn.every((event) => typeof event === 'string' && event))) {
          error(`${path}.refreshOn`, 'must be an array of event names.');
        }
        if (source.refreshSeconds !== undefined
          && !(typeof source.refreshSeconds === 'number' && source.refreshSeconds >= ARTIFACT_LIMITS.minRefreshSeconds)) {
          error(`${path}.refreshSeconds`, `must be ${ARTIFACT_LIMITS.minRefreshSeconds} or more.`);
        }
      });
    }
  }

  checkBlocks(def.blocks, 'blocks', 1);
  if (blockCount === 0 && Array.isArray(def.blocks)) error('blocks', 'must hold at least one block.');
  if (blockCount > ARTIFACT_LIMITS.blocks) error('blocks', `holds more than ${ARTIFACT_LIMITS.blocks} blocks.`);

  // GraphQL text contains `${` only by mistake, and its own braces are not templates.
  walkStrings({ ...def, dataSources: undefined }, (text, path) => checkTemplate(text, path));
  (Array.isArray(def.dataSources) ? def.dataSources : []).forEach((source, index) => {
    if (isObject(source)) walkStrings(source.variables, (text, path) => checkTemplate(text, path), `dataSources[${index}].variables`);
  });

  function checkTemplate(text: string, path: string) {
    // eslint-disable-next-line no-script-url
    if (/^\s*javascript:/i.test(text)) error(path, 'must not be a "javascript:" address.');
    if (removedProblem(text)) error(path, removedProblem(text));
    if (!text.includes('${') && !text.includes('<%')) return;
    const problem = templateProblem(text);
    if (problem) {
      error(path, problem);
      return;
    }
    templatePaths(text).forEach((name) => {
      const [root, key] = name.split(/[.[\]]/).filter(Boolean);
      if (!SCOPE_ROOTS.includes(root)) {
        error(path, `refers to "${name}". A path starts with ${SCOPE_ROOTS.join(', ')}.`);
      } else if (root === 'data' && key && !dataKeys.has(key)) {
        warn(path, `refers to "${name}", but no data, data source or form block provides "data.${key}".`);
      }
    });
  }

  walkKeys(def, (key, path) => {
    if (key === 'dangerouslySetInnerHTML' || key === '__html' || key === '__proto__') {
      error(path, 'is not allowed. Save HTML as managed content and refer to it by slug.');
    }
  });

  return { valid: errors.length === 0, errors, warnings };
};

/** Explains why a data source query cannot be used, or returns null. */
const queryProblem = (query: unknown): string | null => {
  if (typeof query !== 'string' || !query.trim()) return 'is required.';
  try {
    const operations = parse(query).definitions.filter((node) => node.kind === Kind.OPERATION_DEFINITION);
    if (operations.length !== 1) return 'must hold exactly one operation.';
    if ((operations[0] as { operation: string }).operation !== 'query') {
      return 'must be a query. A page changes data only when a person submits a form.';
    }
    return null;
  } catch (parseError) {
    return `is not valid GraphQL: ${(parseError as Error).message}`;
  }
};

/** The managed content and forms that a definition needs. */
export const collectReferences = (definition: ArtifactDefinition): { slugs: string[]; formIds: string[] } => {
  const slugs = new Set<string>();
  const formIds = new Set<string>();
  walkBlocks(definition.blocks, (block) => {
    if (block.type === 'content' && block.slug) slugs.add(block.slug);
    if (block.type === 'form' && block.formId) formIds.add(block.formId);
  });
  return { slugs: [...slugs], formIds: [...formIds] };
};
