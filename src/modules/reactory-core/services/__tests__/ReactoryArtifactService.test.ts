import { ReactoryArtifactService } from '../ReactoryArtifactService';
import { ReactoryArtifact } from '@reactory/server-modules/reactory-core/models';
import { ARTIFACT_EDITOR_ROLES, ARTIFACT_PUBLISHER_ROLES } from '../../types/Artifact';

jest.mock('@reactory/server-modules/reactory-core/models', () => ({
  ReactoryArtifact: {
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    create: jest.fn(),
    distinct: jest.fn(),
    countDocuments: jest.fn(),
    find: jest.fn(),
    deleteOne: jest.fn(),
  },
}));

const model = ReactoryArtifact as unknown as Record<string, jest.Mock>;
const PARTNER = 'partner-1';
const blocks = [{ id: 'text', type: 'content', content: 'Hello' }] as any;

/** A stored record, with the methods of a document that the service uses. */
const stored = (overrides: Record<string, unknown> = {}): any => {
  const record: any = {
    _id: 'artifact-1',
    partner: PARTNER,
    slug: 'report',
    title: 'Report',
    roles: [],
    tags: [],
    version: 3,
    definition: { blocks },
    publication: null,
    route: null,
    createdBy: 'author',
    markModified: jest.fn(),
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return record;
};

const publication = (overrides: Record<string, unknown> = {}) => ({
  version: 2, title: 'Published report', roles: [] as string[], definition: { blocks: [{ id: 'old', type: 'content', content: 'Old' }] }, at: new Date(), ...overrides,
});

const setup = (roles: string[], userId: string | null = 'someone', genericRoute = true) => {
  const content = {
    getContentBySlug: jest.fn().mockResolvedValue(null),
    createContent: jest.fn(async (input) => input),
    updateContent: jest.fn(async (input) => input),
  };
  const forms = { get: jest.fn().mockResolvedValue(null), save: jest.fn(async (form) => form) };
  const system = { upsertRuntimeRoute: jest.fn(), removeRuntimeRoute: jest.fn() };
  const context: any = {
    partner: { _id: PARTNER, routes: genericRoute ? [{ path: '/artifacts/:slug' }] : [] },
    user: { _id: userId },
    modules: [{ forms: [{ id: 'core.Login@1.0.0', nameSpace: 'core', name: 'Login', version: '1.0.0' }] }],
    hasRole: (role: string) => roles.includes(role),
    getService: (id: string) => {
      if (id.includes('Content')) return content;
      return id.includes('Form') ? forms : system;
    },
    info: jest.fn(),
  };
  return { service: new ReactoryArtifactService({}, context), content, forms, system };
};

beforeEach(() => jest.resetAllMocks());

describe('getArtifact', () => {
  it('looks inside the application of the request only', async () => {
    model.findOne.mockResolvedValue(null);
    await setup(['USER']).service.getArtifact('report');
    expect(model.findOne).toHaveBeenCalledWith({ partner: PARTNER, slug: 'report' });
  });

  it('hides a draft from other users', async () => {
    model.findOne.mockResolvedValue(stored());
    expect(await setup(['USER']).service.getArtifact('report', true)).toBeNull();
  });

  it('shows a draft to its author and to an editor', async () => {
    model.findOne.mockResolvedValue(stored());
    // Decision B2: the author may publish their own artifact, so canPublish is
    // true for them as well as for an editor.
    expect(await setup(['USER'], 'author').service.getArtifact('report')).toMatchObject({ status: 'draft', preview: true, canEdit: true, canPublish: true });
    expect(await setup(['USER', 'DEVELOPER']).service.getArtifact('report')).toMatchObject({ canEdit: true, canPublish: true });
  });

  it('shows readers the publication, not the draft', async () => {
    model.findOne.mockResolvedValue(stored({ publication: publication() }));
    const view = await setup(['USER']).service.getArtifact('report', true);
    expect(view).toMatchObject({ title: 'Published report', version: 2, preview: false, canEdit: false, canPublish: false, hasUnpublishedChanges: false });
    expect(JSON.stringify(view)).not.toContain('Hello');
  });

  it('gives an editor the publication unless they ask for the draft', async () => {
    model.findOne.mockResolvedValue(stored({ publication: publication() }));
    const { service } = setup(['USER', 'ADMIN']);
    expect(await service.getArtifact('report')).toMatchObject({ version: 2, hasUnpublishedChanges: true });
    expect(await service.getArtifact('report', true)).toMatchObject({ version: 3, preview: true });
  });

  it('checks the roles of the publication', async () => {
    // The draft is open to everyone, what is published is not.
    model.findOne.mockResolvedValue(stored({ roles: [], publication: publication({ roles: ['FINANCE'] }) }));
    expect(await setup(['USER']).service.getArtifact('report')).toBeNull();
    expect(await setup(['USER', 'FINANCE']).service.getArtifact('report')).not.toBeNull();
  });

  it('shows a visitor only a page that names ANON', async () => {
    model.findOne.mockResolvedValue(stored({ publication: publication() }));
    expect(await setup(['ANON'], null).service.getArtifact('report')).toBeNull();
    model.findOne.mockResolvedValue(stored({ publication: publication({ roles: ['ANON'] }) }));
    expect(await setup(['ANON'], null).service.getArtifact('report')).not.toBeNull();
  });

  it('does not pass a slug that is not text to the database', async () => {
    expect(await setup(['USER']).service.getArtifact({ $ne: null } as any)).toBeNull();
    expect(model.findOne).not.toHaveBeenCalled();
  });
});

describe('listArtifacts', () => {
  const listed = async (roles: string[]) => {
    model.distinct.mockResolvedValue(['FINANCE', 'HR']);
    model.countDocuments.mockResolvedValue(0);
    const chain: any = { sort: () => chain, skip: () => chain, limit: async (): Promise<unknown[]> => [] };
    model.find.mockReturnValue(chain);
    await setup(roles).service.listArtifacts({ search: 'a.b(' });
    return model.find.mock.calls[0][0].$and;
  };

  it('limits a reader to their own pages and what is published for them', async () => {
    const conditions = await listed(['USER', 'FINANCE']);
    expect(conditions[0]).toEqual({ partner: PARTNER });
    expect(conditions[1].$or[0]).toEqual({ createdBy: 'someone' });
    expect(conditions[1].$or[1].$or[0]).toEqual({ 'publication.roles': { $in: ['FINANCE'] } });
  });

  it('lets a publisher see everything and searches for text, not for a pattern', async () => {
    const conditions = await listed(['USER', 'ADMIN']);
    expect(conditions).toHaveLength(2);
    expect(conditions[1].$or[0].title.source).toBe('a\\.b\\(');
  });
});

describe('saveArtifact', () => {
  it('creates a draft that belongs to its author', async () => {
    model.findOne.mockResolvedValue(null);
    model.create.mockImplementation(async (values) => stored(values));
    const result = await setup(['USER'], 'author').service.saveArtifact({ slug: 'report', title: ' Report ', definition: { blocks: [{ type: 'content', content: 'Hi' }] as any } });
    expect(result).toMatchObject({ success: true, item: { status: 'draft', version: 1, title: 'Report' } });
    expect(model.create.mock.calls[0][0]).toMatchObject({ partner: PARTNER, createdBy: 'author', publication: null });
    expect(model.create.mock.calls[0][0].definition.blocks[0].id).toBe('content-1');
  });

  it('saves nothing when the definition has errors, and says what they are', async () => {
    model.findOne.mockResolvedValue(null);
    const result = await setup(['USER']).service.saveArtifact({ slug: 'report', definition: { blocks: [{ type: 'form' }] as any } });
    expect(result.success).toBe(false);
    expect(result.errors.map((issue) => issue.path)).toEqual(['title', 'blocks[0].formId']);
    expect(model.create).not.toHaveBeenCalled();
  });

  it('warns about content and forms that do not exist yet', async () => {
    model.findOne.mockResolvedValue(null);
    model.create.mockImplementation(async (values) => stored(values));
    const result = await setup(['USER']).service.saveArtifact({
      slug: 'report', title: 'Report', definition: { blocks: [{ type: 'content', slug: 'missing' }, { type: 'form', formId: 'a.B@1.0.0' }] as any },
    });
    expect(result.success).toBe(true);
    expect(result.warnings).toHaveLength(2);
  });

  it('refuses a change that is not based on the current version', async () => {
    model.findOne.mockResolvedValue(stored());
    const { service } = setup(['USER'], 'author');
    expect((await service.saveArtifact({ slug: 'report', title: 'New' })).message).toContain('already exists at version 3');
    expect((await service.saveArtifact({ slug: 'report', title: 'New' }, { baseVersion: 2 })).success).toBe(false);
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('changes only what it is given, and only that version', async () => {
    model.findOne.mockResolvedValue(stored({ publication: publication() }));
    model.findOneAndUpdate.mockImplementation(async (_filter, update) => stored({ ...update.$set, version: 4, publication: publication() }));
    const result = await setup(['USER'], 'author').service.saveArtifact({ slug: 'report', title: 'New title' }, { baseVersion: 3 });
    const [filter, update] = model.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: 'artifact-1', version: 3 });
    expect(update.$set).toMatchObject({ title: 'New title', definition: { blocks } });
    expect(update.$set).not.toHaveProperty('publication');
    expect(result.message).toContain('Readers still see version 2');
  });

  it('reports a change that someone else made in between', async () => {
    model.findOne.mockResolvedValue(stored());
    model.findOneAndUpdate.mockResolvedValue(null);
    expect((await setup(['ADMIN', 'USER']).service.saveArtifact({ slug: 'report', title: 'x' }, { baseVersion: 3 })).message).toContain('someone else');
  });

  it('does not let a user change the page of another', async () => {
    model.findOne.mockResolvedValue(stored());
    await expect(setup(['USER']).service.saveArtifact({ slug: 'report', title: 'x' }, { baseVersion: 3 })).rejects.toThrow('may not change');
  });

  it('saves nothing in a dry run', async () => {
    model.findOne.mockResolvedValue(null);
    const result = await setup(['USER']).service.saveArtifact({ slug: 'report', title: 'R', definition: { blocks } }, { dryRun: true });
    expect(result.success).toBe(true);
    expect(model.create).not.toHaveBeenCalled();
  });
});

describe('publishArtifact', () => {
  it('copies the draft into the publication', async () => {
    const record = stored({ roles: ['FINANCE'] });
    model.findOne.mockResolvedValue(record);
    const result = await setup(['USER', 'DEVELOPER']).service.publishArtifact('report');
    expect(record.publication).toMatchObject({ version: 3, title: 'Report', roles: ['FINANCE'], by: 'someone' });
    expect(record.save).toHaveBeenCalled();
    expect(result.item).toMatchObject({ status: 'published', url: '/artifacts/report', hasUnpublishedChanges: false });
  });

  it('warns when the application has no address for the page', async () => {
    model.findOne.mockResolvedValue(stored());
    expect((await setup(['USER', 'ADMIN']).service.publishArtifact('report')).warnings).toEqual([]);
    const { service } = setup(['USER', 'ADMIN'], 'someone', false);
    expect((await service.publishArtifact('report')).warnings[0].message).toContain('Publish it with a route');
    expect((await service.publishArtifact('report', { path: '/report' })).warnings).toEqual([]);
  });

  it('lets any signed-in user publish the artifact they wrote', async () => {
    // Decision B2 (LMS Readiness P1-00B): a tutor holds USER, no ADMIN or DEVELOPER.
    const record = stored();
    model.findOne.mockResolvedValue(record);
    const result = await setup(['USER'], 'author').service.publishArtifact('report');
    expect(result).toMatchObject({ success: true, item: { status: 'published', canPublish: true } });
    expect(record.publication).toMatchObject({ version: 3, title: 'Report', by: 'author' });
    expect(record.save).toHaveBeenCalled();
  });

  it('does not let a user publish the page of another', async () => {
    model.findOne.mockResolvedValue(stored());
    await expect(setup(['USER'], 'someone').service.publishArtifact('report')).rejects.toThrow('may not publish');
  });

  it('needs a signed-in user to publish', () => {
    expect(() => setup(['ANON']).service.publishArtifact('report')).toThrow('does not have permissions');
  });

  it('refuses a page that refers to something that does not exist', async () => {
    const record = stored({ definition: { blocks: [{ type: 'content', slug: 'missing' }] } });
    model.findOne.mockResolvedValue(record);
    const result = await setup(['ADMIN', 'USER']).service.publishArtifact('report');
    expect(result.errors[0].message).toContain('"missing"');
    expect(record.save).not.toHaveBeenCalled();
  });

  it('adds a route for an administrator only', async () => {
    const record = stored({ roles: ['ANON'] });
    model.findOne.mockResolvedValue(record);
    await expect(setup(['USER', 'DEVELOPER']).service.publishArtifact('report', { path: '/report' })).rejects.toThrow('administrator');

    const { service, system } = setup(['USER', 'ADMIN']);
    const result = await service.publishArtifact('report', { path: '/report' });
    expect(system.upsertRuntimeRoute).toHaveBeenCalledWith(PARTNER, expect.objectContaining({
      key: 'artifact-report', path: '/report', componentFqn: 'core.ReactoryArtifact@1.0.0', componentProps: { slug: 'report' }, public: true, roles: ['ANON', 'USER'],
    }));
    expect(result.item.url).toBe('/report');
  });

  it('publishes nothing when the route is taken', async () => {
    const record = stored();
    model.findOne.mockResolvedValue(record);
    const { service, system } = setup(['USER', 'ADMIN']);
    system.upsertRuntimeRoute.mockRejectedValue(new Error('The path "/forms" is already used'));
    const result = await service.publishArtifact('report', { path: '/forms' });
    expect(result).toMatchObject({ success: false, errors: [{ path: 'route.path' }] });
    expect(record.publication).toBeNull();
    expect(record.save).not.toHaveBeenCalled();
  });

  it('keeps the route when the page is published again, and removes it on request', async () => {
    const route = { key: 'artifact-report', path: '/report', title: 'Report' };
    const record = stored({ route });
    model.findOne.mockResolvedValue(record);
    // Someone who may publish but not change routes.
    await setup(['USER', 'DEVELOPER']).service.publishArtifact('report');
    expect(record.route).toMatchObject({ path: '/report' });

    const { service, system } = setup(['USER', 'ADMIN']);
    await service.publishArtifact('report', null);
    expect(system.removeRuntimeRoute).toHaveBeenCalledWith(PARTNER, 'artifact-report');
    expect(record.route).toBeNull();
  });
});

describe('unpublishArtifact and deleteArtifact', () => {
  it('lets the author unpublish their own artifact', async () => {
    const record = stored({ publication: publication() });
    model.findOne.mockResolvedValue(record);
    const result = await setup(['USER'], 'author').service.unpublishArtifact('report');
    expect(result.item.status).toBe('draft');
    expect(record.publication).toBeNull();
  });

  it('does not let a user unpublish the page of another', async () => {
    model.findOne.mockResolvedValue(stored({ publication: publication() }));
    await expect(setup(['USER'], 'someone').service.unpublishArtifact('report')).rejects.toThrow('may not change');
  });

  it('removes the route with the publication', async () => {
    const record = stored({ publication: publication(), route: { key: 'artifact-report', path: '/report' } });
    model.findOne.mockResolvedValue(record);
    const { service, system } = setup(['USER', 'CONTENT-EDITOR']);
    expect((await service.unpublishArtifact('report')).item.status).toBe('draft');
    expect(system.removeRuntimeRoute).toHaveBeenCalledWith(PARTNER, 'artifact-report');
  });

  it('lets an author delete a draft, but not a published page', async () => {
    const { service } = setup(['USER'], 'author');
    model.findOne.mockResolvedValue(stored());
    expect((await service.deleteArtifact('report')).success).toBe(true);
    model.findOne.mockResolvedValue(stored({ publication: publication() }));
    await expect(service.deleteArtifact('report')).rejects.toThrow('may publish');
    expect(model.deleteOne).toHaveBeenCalledTimes(1);
  });

  it('does not say that a page of someone else exists', async () => {
    model.findOne.mockResolvedValue(stored());
    await expect(setup(['USER']).service.deleteArtifact('report')).rejects.toThrow('No artifact exists');
  });
});

describe('artifact roles', () => {
  it('lets a signed-in user publish (decision B2)', () => {
    expect(ARTIFACT_PUBLISHER_ROLES).toContain('USER');
  });

  it('keeps every editor role among the publisher roles', () => {
    expect(ARTIFACT_EDITOR_ROLES.filter((role) => !ARTIFACT_PUBLISHER_ROLES.includes(role))).toEqual([]);
  });
});

describe('saveContent', () => {
  const input = { slug: 'policy', title: 'Policy', content: '## Policy' } as any;

  it('creates published markdown', async () => {
    const { service, content } = setup(['USER']);
    expect((await service.saveContent(input)).success).toBe(true);
    expect(content.createContent).toHaveBeenCalledWith({ ...input, format: 'markdown', published: true });
  });

  it('does not replace content by accident', async () => {
    const { service, content } = setup(['USER', 'ADMIN']);
    content.getContentBySlug.mockResolvedValue({ _id: 'c', title: 'Old', format: 'html', locale: 'de' });
    expect((await service.saveContent(input)).message).toContain('already exists');
    expect((await service.saveContent(input, true)).success).toBe(true);
    expect(content.updateContent).toHaveBeenCalledWith({ ...input, format: 'html', locale: 'de' });
  });

  it('does not let a user replace the content of another', async () => {
    const { service, content } = setup(['USER']);
    content.getContentBySlug.mockResolvedValue({ _id: 'c', title: 'Old', createdBy: 'author' });
    await expect(service.saveContent(input, true)).rejects.toThrow('belongs to someone else');
  });

  it('refuses code in a template', async () => {
    const result = await setup(['USER']).service.saveContent({ ...input, content: '${fetch("/x")}' });
    expect(result.errors[0].path).toBe('content');
  });
});

describe('saveForm', () => {
  const input = { nameSpace: 'acme', name: 'Contact', schema: { type: 'object', properties: { name: { type: 'string' } } } } as any;

  it('saves a checked and completed form', async () => {
    const { service, forms } = setup(['DEVELOPER']);
    expect(await service.saveForm(input)).toMatchObject({ success: true, item: { id: 'acme.Contact@1.0.0' } });
    expect(forms.save.mock.calls[0][0].options).toEqual({ engine: 'v5' });
  });

  it('needs a role that may write forms', () => {
    expect(() => setup(['USER', 'CONTENT-EDITOR']).service.saveForm(input)).toThrow('does not have permissions');
  });

  it('never replaces a form of a module', async () => {
    const { service, forms } = setup(['ADMIN']);
    expect((await service.saveForm({ ...input, nameSpace: 'core', name: 'Login' }, true)).message).toContain('part of a module');
    expect(forms.save).not.toHaveBeenCalled();
  });

  it('asks before it replaces another form', async () => {
    const { service, forms } = setup(['ADMIN']);
    forms.get.mockResolvedValue({ id: 'acme.Contact@1.0.0' });
    expect((await service.saveForm(input)).success).toBe(false);
    expect((await service.saveForm(input, true)).success).toBe(true);
  });
});
