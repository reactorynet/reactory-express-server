import { collectReferences, isArtifactSlug, normaliseDefinition, validateDefinition } from '../definition';
import { ARTIFACT_SAMPLES } from '../samples';
import { validateFormDefinition } from '../formDefinition';
import { ARTIFACT_CATALOGUE, componentProblem, searchCatalogue } from '../catalogue';
import { templateProblem } from '../templates';

const content = (text = 'Hello') => ({ type: 'content', content: text }) as any;
const errorsOf = (definition: unknown) => validateDefinition(definition).errors.map((issue) => `${issue.path} ${issue.message}`);

describe('validateDefinition', () => {
  it('accepts a minimal page', () => {
    expect(validateDefinition({ blocks: [content()] })).toEqual({ valid: true, errors: [], warnings: [] });
  });

  it.each([
    ['nothing', undefined, 'definition must be an object'],
    ['a list', [], 'definition must be an object'],
    ['no blocks', {}, 'blocks must be an array'],
    ['an empty page', { blocks: [] }, 'blocks must hold at least one block'],
    ['an unknown block type', { blocks: [{ type: 'video' }] }, 'blocks[0].type must be one of'],
    ['content without text or slug', { blocks: [{ type: 'content' }] }, 'blocks[0] a content block needs either'],
    ['content with both', { blocks: [{ type: 'content', slug: 'a', content: 'b' }] }, 'blocks[0] a content block needs either'],
    ['HTML in the page itself', { blocks: [{ ...content(), format: 'html' }] }, 'blocks[0].format'],
    ['a form without an id', { blocks: [{ type: 'form' }] }, 'blocks[0].formId is required'],
    ['bindTo with its prefix', { blocks: [{ type: 'form', formId: 'a.B', bindTo: 'data.filter' }] }, 'blocks[0].bindTo'],
    ['too many columns', { blocks: [{ ...content(), size: { md: 13 } }] }, 'blocks[0].size.md'],
    ['an unknown breakpoint', { blocks: [{ ...content(), size: { medium: 6 } }] }, 'blocks[0].size.medium'],
    ['a condition without a test', { blocks: [{ ...content(), when: { path: 'data.a' } }] }, 'blocks[0].when needs one of'],
    ['tabs without panels', { blocks: [{ type: 'tabs', panels: [] }] }, 'blocks[0].panels'],
    ['a panel without a title', { blocks: [{ type: 'tabs', panels: [{ blocks: [content()] }] }] }, 'blocks[0].panels[0].title is required'],
    ['an id used twice', { blocks: [{ ...content(), id: 'a' }, { ...content(), id: 'a' }] }, 'blocks[1].id "a" is used more than once'],
    ['a missing required prop', { blocks: [{ type: 'component', componentFqn: 'core.PieChart@1.0.0', props: {} }] }, 'blocks[0].props.data is required by core.PieChart'],
    ['a malformed name', { blocks: [{ type: 'component', componentFqn: 'BarChart' }] }, 'blocks[0].componentFqn must be a component name'],
  ])('refuses %s', (_name, definition, expected) => {
    expect(errorsOf(definition).some((message) => message.startsWith(expected))).toBe(true);
  });

  it('reports every problem in one pass', () => {
    expect(errorsOf({ maxWidth: 'huge', blocks: [{ type: 'form' }, { type: 'content' }] })).toHaveLength(3);
  });

  it('finds problems in nested blocks', () => {
    const definition = { blocks: [{ type: 'tabs', panels: [{ title: 'A', blocks: [{ type: 'section', blocks: [{ type: 'form' }] }] }] }] };
    expect(errorsOf(definition)).toEqual([expect.stringMatching(/^blocks\[0\]\.panels\[0\]\.blocks\[0\]\.blocks\[0\]\.formId/)]);
  });

  it('limits how deep blocks nest', () => {
    let block: any = content();
    for (let depth = 0; depth < 6; depth += 1) block = { type: 'section', blocks: [block] };
    expect(errorsOf({ blocks: [block] })[0]).toContain('nested more than');
  });

  it('keeps a component that runs commands off a page', () => {
    expect(errorsOf({ blocks: [{ type: 'component', componentFqn: 'reactory.ShellWidget@1.0.0' }] })[0]).toContain('runs commands');
    // The version must not be a way around it.
    expect(errorsOf({ blocks: [{ type: 'component', componentFqn: 'reactory.ShellWidget@9.9.9' }] })[0]).toContain('runs commands');
  });

  // A tool result that was cut off must not be saved as if it were the page.
  it.each(['[DEPTH-LIMIT]', '[REDACTED]', 'key: [REDACTED]'])('refuses what is left of a removed part: %s', (left) => {
    const props = { data: [] as unknown[], bars: [left] };
    expect(errorsOf({ blocks: [{ type: 'component', componentFqn: 'core.BarChart@1.0.0', props }] })[0]).toContain('left out when it was read');
  });

  it('warns about a component that is not in the catalogue', () => {
    const result = validateDefinition({ blocks: [{ type: 'component', componentFqn: 'acme.Widget@1.0.0' }] });
    expect(result.valid).toBe(true);
    expect(result.warnings[0].message).toContain('not in the component catalogue');
  });

  describe('templates', () => {
    const withText = (text: string) => ({ data: { total: 1 }, blocks: [content(text)] });

    it.each(['${data.total}', 'Hi ${user.firstName}', '${data.total} of ${query.max}'])('accepts %s', (text) => {
      expect(validateDefinition(withText(text)).errors).toEqual([]);
    });

    it.each([
      '${alert(1)}', '${data.total * 2}', '${data["total"]}', '${`x`}', '${data.constructor.constructor}',
      '<% alert(1) %>', '<%= data.total %>', '${data.total', '${}', '${this.x ? 1 : 2}',
    ])('refuses %s', (text) => {
      expect(validateDefinition(withText(text)).valid).toBe(false);
    });

    it('refuses a name outside the page', () => {
      expect(errorsOf(withText('${reactory.user}'))[0]).toContain('A path starts with');
    });

    it('warns about data that nothing provides', () => {
      expect(validateDefinition(withText('${data.missing}')).warnings[0].message).toContain('data.missing');
    });

    it('knows the data of sources and bound forms', () => {
      const result = validateDefinition({
        dataSources: [{ id: 'orders', query: '{ orders { id } }', variables: { region: '${data.filter.region}' } }],
        blocks: [{ type: 'form', formId: 'a.B@1.0.0', bindTo: 'filter' }, content('${data.orders.length}')],
      });
      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([]);
    });

    it('checks the props of a component', () => {
      const definition = { blocks: [{ type: 'component', componentFqn: 'core.Link@1.0.0', props: { link: '/a', linkTitle: '${alert(1)}' } }] };
      expect(errorsOf(definition)[0]).toMatch(/^blocks\[0\]\.props\.linkTitle/);
    });
  });

  it.each([
    ['dangerouslySetInnerHTML', { dangerouslySetInnerHTML: { __html: '<b>x</b>' } }],
    ['a javascript: address', { link: ' JavaScript:alert(1)', linkTitle: 'x' }],
  ])('refuses %s', (_name, props) => {
    expect(validateDefinition({ blocks: [{ type: 'component', componentFqn: 'core.Link@1.0.0', props }] }).valid).toBe(false);
  });

  describe('data sources', () => {
    const withSource = (source: Record<string, unknown>) => ({ dataSources: [{ id: 'a', query: '{ me { id } }', ...source }], blocks: [content()] });

    it.each([
      ['a mutation', { query: 'mutation { remove { id } }' }, 'must be a query'],
      ['a subscription', { query: 'subscription { changed { id } }' }, 'must be a query'],
      ['two operations', { query: 'query A { a } query B { b }' }, 'exactly one operation'],
      ['text that is not GraphQL', { query: 'select * from users' }, 'not valid GraphQL'],
      ['a fast timer', { refreshSeconds: 1 }, 'must be 10 or more'],
      ['an id with a dash', { id: 'my-data' }, 'must start with a letter'],
      ['an expression in requires', { requires: ['data.a || true'] }, 'must be an array of paths'],
    ])('refuses %s', (_name, source, expected) => {
      expect(errorsOf(withSource(source)).join(' ')).toContain(expected);
    });

    it('refuses an expression in the variables', () => {
      expect(errorsOf(withSource({ variables: { id: '${alert(1)}' } }))[0]).toMatch(/^dataSources\[0\]\.variables\.id/);
    });
  });
});

describe('normaliseDefinition', () => {
  it('gives blocks and panels ids that are unique and leaves existing ones', () => {
    const result = normaliseDefinition({
      blocks: [
        content(),
        { ...content(), id: 'content-1' },
        { type: 'tabs', panels: [{ title: 'A', blocks: [content()] }] } as any,
      ],
    });
    const ids = [result.blocks[0].id, result.blocks[1].id, result.blocks[2].id, result.blocks[2].panels[0].id, result.blocks[2].panels[0].blocks[0].id];
    expect(ids[1]).toBe('content-1');
    expect(new Set(ids).size).toBe(5);
    expect(validateDefinition(result).valid).toBe(true);
  });
});

describe('collectReferences', () => {
  it('finds content and forms at every level', () => {
    expect(collectReferences({
      blocks: [
        { type: 'content', slug: 'a' },
        { type: 'section', blocks: [{ type: 'form', formId: 'x.Y@1.0.0' }] },
        { type: 'accordion', panels: [{ title: 'P', blocks: [{ type: 'content', slug: 'b' }, { type: 'content', slug: 'a' }] }] },
      ] as any,
    })).toEqual({ slugs: ['a', 'b'], formIds: ['x.Y@1.0.0'] });
  });
});

describe('isArtifactSlug', () => {
  it.each(['report', 'sales-2026', 'a_b'])('accepts %s', (slug) => expect(isArtifactSlug(slug)).toBe(true));
  it.each(['', 'Report', 'a b', '../etc', 'a/b', '-a', undefined, { $ne: null }])('refuses %p', (slug) => expect(isArtifactSlug(slug)).toBe(false));
});

describe('samples', () => {
  it.each(ARTIFACT_SAMPLES.map((sample) => [sample.name, sample] as const))('%s is accepted as it is', (_name, sample) => {
    expect(validateDefinition(sample.artifact.definition)).toEqual({ valid: true, errors: [], warnings: [] });
    sample.forms.forEach((form) => expect(validateFormDefinition(form)).toEqual({ valid: true, errors: [], warnings: [] }));
    sample.content.forEach((item) => expect(templateProblem(item.content)).toBeNull());

    const { slugs, formIds } = collectReferences(sample.artifact.definition);
    expect(slugs).toEqual(sample.content.map((item) => item.slug));
    expect(formIds).toEqual(sample.forms.map((form) => `${form.nameSpace}.${form.name}@${form.version}`));
  });
});

describe('catalogue', () => {
  it.each(ARTIFACT_CATALOGUE.filter((entry) => entry.kind === 'component').map((entry) => [entry.fqn, entry] as const))(
    'the example of %s is accepted on a page',
    (fqn, entry) => {
      expect(componentProblem(fqn)).toBeNull();
      expect(validateDefinition({ blocks: [{ type: 'component', componentFqn: fqn, props: entry.example }] }).errors).toEqual([]);
    },
  );

  it('names every entry once', () => {
    const names = ARTIFACT_CATALOGUE.map((entry) => `${entry.kind}:${entry.fqn}`);
    expect(new Set(names).size).toBe(names.length);
  });

  it('searches words, kinds and names', () => {
    expect(searchCatalogue({ search: 'bar chart' }).map((entry) => entry.fqn)).toContain('core.BarChart@1.0.0');
    expect(searchCatalogue({ kind: 'widget', search: 'dropdown' }).map((entry) => entry.fqn)).toContain('SelectWidget');
    expect(searchCatalogue({ fqn: 'core.barchart' })).toHaveLength(1);
    expect(searchCatalogue({ search: 'nothing like this' })).toEqual([]);
  });
});
