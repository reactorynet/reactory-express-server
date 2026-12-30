import type { ArtifactIssue, ArtifactValidation } from '../types/Artifact';
import { removedProblem, templateProblem, walkKeys, walkStrings } from './templates';
import { componentProblem, isBuiltInWidget, widgetProblem } from './catalogue';

/** A form definition as an agent sends it. */
export interface ArtifactFormInput {
  id?: string;
  nameSpace: string;
  name: string;
  version?: string;
  title?: string;
  description?: string;
  schema: Record<string, any>;
  uiSchema?: Record<string, any>;
  [key: string]: unknown;
}

const SEGMENT = /^[A-Za-z][A-Za-z0-9_-]*$/;
const VERSION = /^\d+\.\d+\.\d+$/;

/** Keys that make a form compile code or load scripts from elsewhere. */
const CODE_KEYS = ['modules', 'uiResources'];

const isObject = (value: unknown): value is Record<string, any> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The id that the form service derives file names from. */
export const formIdOf = (form: Pick<ArtifactFormInput, 'nameSpace' | 'name' | 'version'>): string =>
  `${form.nameSpace}.${form.name}@${form.version || '1.0.0'}`;

const titleCase = (value: unknown): string => {
  const text = String(value).replace(/[_-]+/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** Whether a field with `enum` has no widget, or a dropdown without options. */
const needsOptions = (ui: Record<string, any>): boolean =>
  ui['ui:widget'] === 'SelectWidget'
    ? !ui['ui:options']?.selectOptions
    : !ui['ui:widget'] && !ui['ui:field'];

/** Adds the dropdown that a field with `enum` needs, at every level of a form. */
const withEnumWidgets = (schema: any, uiSchema: any): any => {
  if (!isObject(schema?.properties)) return uiSchema;
  const next: Record<string, any> = { ...(isObject(uiSchema) ? uiSchema : {}) };
  Object.entries(schema.properties).forEach(([name, field]: [string, any]) => {
    if (!isObject(field)) return;
    const own = isObject(next[name]) ? next[name] : {};
    if (field.type === 'object') {
      const inner = withEnumWidgets(field, next[name]);
      if (isObject(inner) && Object.keys(inner).length > 0) next[name] = inner;
    } else if (Array.isArray(field.enum) && needsOptions(own)) {
      const names: unknown[] = Array.isArray(field.enumNames) ? field.enumNames : [];
      next[name] = {
        ...own,
        'ui:widget': 'SelectWidget',
        'ui:options': {
          selectOptions: field.enum.map((value: unknown, index: number) => ({ value, label: String(names[index] ?? titleCase(value)) })),
          ...(own['ui:options'] || {}),
        },
      };
    }
  });
  return next;
};

/**
 * Fills in what a form needs to render the way its author expects: the engine
 * that the catalogue describes, and a working dropdown for each `enum`.
 */
export const completeFormDefinition = (form: ArtifactFormInput): ArtifactFormInput => ({
  uiFramework: 'material',
  uiSupport: ['material'],
  ...form,
  id: formIdOf(form),
  version: form.version || '1.0.0',
  title: form.title || form.name,
  uiSchema: withEnumWidgets(form.schema, form.uiSchema || {}),
  options: { engine: 'v5', ...(isObject(form.options) ? form.options : {}) },
});

/**
 * Checks a form definition that an agent wrote: that the form can render, and
 * that it carries no code. See `templates.ts` for why templates are limited.
 */
export const validateFormDefinition = (form: unknown): ArtifactValidation => {
  const errors: ArtifactIssue[] = [];
  const warnings: ArtifactIssue[] = [];
  const error = (path: string, message: string) => errors.push({ path, message });
  const warn = (path: string, message: string) => warnings.push({ path, message });

  if (!isObject(form)) {
    error('form', 'must be an object.');
    return { valid: false, errors, warnings };
  }

  ['nameSpace', 'name'].forEach((key) => {
    if (typeof form[key] !== 'string' || !SEGMENT.test(form[key])) {
      error(key, 'is required, starts with a letter and holds only letters, digits, "-" and "_".');
    }
  });
  if (form.version !== undefined && !VERSION.test(String(form.version))) {
    error('version', 'must look like "1.0.0".');
  }
  if (errors.length === 0 && form.id !== undefined && form.id !== formIdOf(form as ArtifactFormInput)) {
    error('id', `must be "${formIdOf(form as ArtifactFormInput)}". Leave it out to have it filled in.`);
  }

  // The server evaluates a form title as a template, so no template is allowed in it.
  if (typeof form.title === 'string' && /\$\{|<%/.test(form.title)) {
    error('title', 'must be plain text without templates.');
  }

  if ('graphDefinition' in form) error('graphDefinition', 'is not read. Put queries and mutations in "graphql".');
  CODE_KEYS.filter((key) => key in form).forEach((key) => {
    error(key, 'is not allowed, because it loads code into the application.');
  });

  if (!isObject(form.schema)) {
    error('schema', 'is required and must be a JSON schema object.');
  } else if (form.schema.type !== 'object' || !isObject(form.schema.properties)) {
    error('schema', 'must have "type": "object" and "properties".');
  } else {
    const { properties } = form.schema;
    const names = Object.keys(properties);
    if (names.length === 0) error('schema.properties', 'must hold at least one field.');
    names.forEach((name) => {
      if (!isObject(properties[name])) error(`schema.properties.${name}`, 'must be an object.');
    });
    (Array.isArray(form.schema.required) ? form.schema.required : []).forEach((name: string) => {
      if (!names.includes(name)) error('schema.required', `names "${name}", which is not a field.`);
    });

    if (form.uiSchema !== undefined && !isObject(form.uiSchema)) {
      error('uiSchema', 'must be an object.');
    } else if (isObject(form.uiSchema)) {
      Object.keys(form.uiSchema)
        .filter((key) => !key.startsWith('ui:') && !names.includes(key))
        .forEach((key) => warn(`uiSchema.${key}`, 'matches no field in the schema, so it has no effect.'));

    }
    checkFields(form.schema, form.uiSchema, 'schema', 'uiSchema');
  }

  // Declared as functions, because a nested object has the same rules as the form.
  function checkFields(schema: any, uiSchema: any, at: string, uiAt: string) {
    const names = Object.keys(schema.properties);
    const ui = isObject(uiSchema) ? uiSchema : {};

    const layout = ui['ui:grid-layout'];
    if (layout !== undefined) {
      const path = `${uiAt}.ui:grid-layout`;
      if (!Array.isArray(layout) || !layout.every(isObject)) {
        error(path, 'must be an array of rows such as { "name": { "xs": 12, "md": 6 } }.');
      } else {
        const cells = layout.flatMap((row) => Object.entries(row)) as [string, any][];
        cells.filter(([name]) => !names.includes(name.split('.')[0]))
          .forEach(([name]) => error(path, `places "${name}", which is not a field.`));
        cells.filter(([, cell]) => !(isObject(cell) && ('xs' in cell || isObject(cell.size))))
          .forEach(([name]) => error(path, `gives "${name}" no "xs" width. Use for example { "xs": 12, "md": 6 }.`));
        const placed = cells.map(([name]) => name.split('.')[0]);
        names.filter((name) => !placed.includes(name))
          .forEach((name) => warn(path, `leaves out "${name}", so that field is not shown.`));
      }
    }

    const order = ui['ui:order'];
    if (Array.isArray(order)) {
      const path = `${uiAt}.ui:order`;
      order.filter((name) => name !== '*' && !names.includes(name))
        .forEach((name) => error(path, `names "${name}", which is not a field.`));
      if (!order.includes('*') && names.some((name) => !order.includes(name))) {
        error(path, 'must name every field, or hold "*" for the rest.');
      }
    }

    names.forEach((name) => {
      const field = schema.properties[name];
      if (!isObject(field)) return;
      if (field.type === 'array' && !isObject(field.items)) {
        error(`${at}.properties.${name}`, 'is an array, so it needs "items".');
      }
      if (field.type === 'object' && isObject(field.properties)) {
        checkFields(field, ui[name], `${at}.properties.${name}`, `${uiAt}.${name}`);
      }
    });
  }

  const widgetMap: any[] = Array.isArray(form.widgetMap) ? form.widgetMap : [];
  widgetMap.forEach((entry, index) => {
    if (!entry?.widget || !entry?.componentFqn) {
      error(`widgetMap[${index}]`, 'needs "widget" and "componentFqn".');
    } else if (isBuiltInWidget(entry.widget)) {
      error(`widgetMap[${index}].widget`, `"${entry.widget}" is the name of a built-in widget. Choose another.`);
    }
  });
  const declared = widgetMap.map((entry) => entry?.widget).filter(Boolean);

  const { graphql, ...rest } = form;
  if (graphql !== undefined && !isObject(graphql)) error('graphql', 'must be an object.');
  walkStrings({ ...rest, title: undefined, graphql }, (text, path, key) => {
    // eslint-disable-next-line no-script-url
    if (/^\s*javascript:/i.test(text)) error(path, 'must not be a "javascript:" address.');
    if (removedProblem(text)) error(path, removedProblem(text));
    // `text` holds GraphQL, whose braces are its own.
    if (key === 'text' && path.startsWith('graphql.') && !text.includes('${')) return;
    if (key === 'ui:widget' && widgetProblem(text, declared)) error(path, widgetProblem(text, declared));
    // A form can mount components too, through widgetMap and some widgets.
    if (key === 'componentFqn' && /shell/i.test(text) && componentProblem(text)) error(path, componentProblem(text));
    const problem = templateProblem(text);
    if (problem) error(path, problem);
  });
  walkKeys(form, (key, path) => {
    if (key === 'dangerouslySetInnerHTML' || key === '__html' || key === '__proto__') error(path, 'is not allowed.');
  });

  return { valid: errors.length === 0, errors, warnings };
};
