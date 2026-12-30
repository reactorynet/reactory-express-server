import { completeFormDefinition, validateFormDefinition } from '../formDefinition';
import { ARTIFACT_CATALOGUE } from '../catalogue';

const form = (overrides: Record<string, unknown> = {}): any => ({
  nameSpace: 'acme',
  name: 'Contact',
  schema: { type: 'object', properties: { name: { type: 'string', title: 'Name' }, topic: { type: 'string', enum: ['new_sale', 'help'] } } },
  ...overrides,
});
const errorsOf = (definition: unknown) => validateFormDefinition(definition).errors.map((issue) => `${issue.path} ${issue.message}`).join('\n');

describe('validateFormDefinition', () => {
  it('accepts a minimal form', () => expect(errorsOf(form())).toBe(''));

  it.each([
    ['no schema', { schema: undefined }, 'schema is required'],
    ['a schema that is not an object', { schema: { type: 'string' } }, 'schema must have'],
    ['a path in the name', { name: '../../etc/passwd' }, 'name is required, starts with a letter'],
    ['an id that does not fit', { id: 'core.Login@1.0.0' }, 'id must be "acme.Contact@1.0.0"'],
    ['the key that is not read', { graphDefinition: {} }, 'Put queries and mutations in "graphql"'],
    ['code to compile', { modules: [{ src: 'x' }] }, 'modules is not allowed'],
    ['scripts to load', { uiResources: [{ type: 'script', uri: 'https://example.com/x.js' }] }, 'uiResources is not allowed'],
    ['a required field that is missing', { schema: { type: 'object', required: ['x'], properties: { name: { type: 'string' } } } }, 'names "x"'],
    ['an array without items', { schema: { type: 'object', properties: { tags: { type: 'array' } } } }, 'needs "items"'],
    ['an unknown widget', { uiSchema: { name: { 'ui:widget': 'FancyInput' } } }, '"FancyInput" is not a widget'],
    ['a widget that does not work', { uiSchema: { name: { 'ui:widget': 'DateSelectorWidget' } } }, 'Use DateWidget'],
    ['a component used directly as a widget', { uiSchema: { name: { 'ui:widget': 'core.ChipArray@1.0.0' } } }, 'has to be declared in "widgetMap"'],
    ['a widgetMap that takes a built-in name', { widgetMap: [{ widget: 'SelectWidget', componentFqn: 'a.B@1.0.0' }] }, 'name of a built-in widget'],
    ['a shell as a widget', { widgetMap: [{ widget: 'Terminal', componentFqn: 'reactory.ShellWidget@1.0.0' }] }, 'runs commands'],
    ['an order that leaves fields out', { uiSchema: { 'ui:order': ['name'] } }, 'must name every field'],
    ['a grid cell without xs', { uiSchema: { 'ui:grid-layout': [{ name: { md: 6 }, topic: { xs: 12 } }] } }, 'gives "name" no "xs" width'],
    ['a grid cell for no field', { uiSchema: { 'ui:grid-layout': [{ nme: { xs: 12 } }] } }, 'places "nme"'],
  ])('refuses %s', (_name, overrides, expected) => {
    expect(errorsOf(form(overrides))).toContain(expected);
  });

  it('checks nested objects', () => {
    const nested = form({
      schema: { type: 'object', properties: { address: { type: 'object', properties: { lines: { type: 'array' } } } } },
    });
    expect(errorsOf(nested)).toContain('schema.properties.address.properties.lines');
  });

  it('warns about a field that the grid leaves out', () => {
    const { valid, warnings } = validateFormDefinition(form({ uiSchema: { 'ui:grid-layout': [{ name: { xs: 12 } }] } }));
    expect(valid).toBe(true);
    expect(warnings[0].message).toContain('leaves out "topic"');
  });

  // The server evaluates the title with lodash, so a template in it is code that runs on the server.
  it.each(['${process.exit()}', '${props.form.name}', '<%= 1 %>'])('refuses the title %s', (title) => {
    expect(errorsOf(form({ title }))).toContain('title must be plain text');
  });

  it('allows only paths in other templates', () => {
    const withFormat = (format: string) => form({ uiSchema: { name: { 'ui:widget': 'LabelWidget', 'ui:options': { format } } } });
    expect(errorsOf(withFormat('Total ${formData}'))).toBe('');
    expect(errorsOf(withFormat('${fetch("/x")}'))).toContain('Only a path');
  });

  it('leaves the braces of GraphQL alone', () => {
    const text = 'mutation A($name: String!) { save(name: $name) { id } }';
    expect(errorsOf(form({ graphql: { mutation: { new: { name: 'save', text, variables: { 'formData.name': 'name' } } } } }))).toBe('');
  });

  it.each(ARTIFACT_CATALOGUE.filter((entry) => entry.kind === 'widget').map((entry) => [entry.fqn, entry] as const))(
    'the example of %s is accepted in a form',
    (_name, entry) => {
      expect(errorsOf(form({ uiSchema: { name: entry.example } }))).toBe('');
    },
  );
});

describe('completeFormDefinition', () => {
  it('fills in the identity and selects the engine that the catalogue describes', () => {
    expect(completeFormDefinition(form())).toMatchObject({
      id: 'acme.Contact@1.0.0', version: '1.0.0', title: 'Contact', uiFramework: 'material', options: { engine: 'v5' },
    });
  });

  it('keeps an engine that the form chose', () => {
    expect(completeFormDefinition(form({ options: { engine: 'fork' } })).options).toEqual({ engine: 'fork' });
  });

  it('adds a dropdown to a field with enum', () => {
    expect(completeFormDefinition(form()).uiSchema.topic).toEqual({
      'ui:widget': 'SelectWidget',
      'ui:options': { selectOptions: [{ value: 'new_sale', label: 'New sale' }, { value: 'help', label: 'Help' }] },
    });
  });

  it('uses enumNames, reaches nested objects and fills a dropdown without options', () => {
    const complete = completeFormDefinition(form({
      schema: {
        type: 'object',
        properties: {
          size: { type: 'string', enum: ['s'], enumNames: ['Small'] },
          inner: { type: 'object', properties: { colour: { type: 'string', enum: ['red'] } } },
        },
      },
      uiSchema: { size: { 'ui:widget': 'SelectWidget' } },
    }));
    expect(complete.uiSchema.size['ui:options'].selectOptions).toEqual([{ value: 's', label: 'Small' }]);
    expect(complete.uiSchema.inner.colour['ui:widget']).toBe('SelectWidget');
  });

  it('leaves a widget that was chosen', () => {
    const uiSchema = { topic: { 'ui:widget': 'radio' } };
    expect(completeFormDefinition(form({ uiSchema })).uiSchema).toEqual(uiSchema);
  });
});
