import Reactory from '@reactorynet/reactory-core';
import { escapeRegExp } from 'lodash';
import { roles } from '@reactory/server-core/authentication/decorators';
import { BadRequestError, InsufficientPermissions, RecordNotFoundError } from '@reactory/server-core/exceptions';
import { ReactoryArtifact } from '@reactory/server-modules/reactory-core/models';
import {
  ARTIFACT_BASE_PATH,
  ARTIFACT_COMPONENT_FQN,
  ARTIFACT_EDITOR_ROLES,
  ARTIFACT_PUBLISHER_ROLES,
  ARTIFACT_ROUTE_ROLES,
  ARTIFACT_SERVICE_ID,
} from '../types/Artifact';
import type {
  ArtifactDefinition,
  ArtifactIssue,
  ArtifactRoute,
  ArtifactRouteInput,
  ArtifactValidation,
  ReactoryArtifactInput,
  ReactoryArtifactRecord,
  ReactoryArtifactView,
} from '../types/Artifact';
import { CONTENT_SERVICE_ID } from '../types/Content';
import type { IReactoryContentService, ReactoryContent, ReactoryContentInput } from '../types/Content';
import {
  collectReferences,
  isArtifactSlug,
  normaliseDefinition,
  validateDefinition,
} from '../artifacts/definition';
import { completeFormDefinition, formIdOf, validateFormDefinition } from '../artifacts/formDefinition';
import type { ArtifactFormInput } from '../artifacts/formDefinition';
import { templateProblem } from '../artifacts/templates';
import { searchCatalogue } from '../artifacts/catalogue';
import type { ArtifactCatalogueEntry, ArtifactCatalogueQuery } from '../artifacts/catalogue';
import { ARTIFACT_SAMPLES } from '../artifacts/samples';
import type { ArtifactSample } from '../artifacts/samples';
import type SystemService from './SystemService';

const FORM_SERVICE_ID = 'core.ReactoryFormService@1.0.0';
const SYSTEM_SERVICE_ID = 'core.SystemService@1.0.0';
const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;

/** The outcome of a write. `errors` says what to correct when it did not happen. */
export interface ArtifactResult<T> {
  success: boolean;
  message: string;
  item?: T;
  errors: ArtifactIssue[];
  warnings: ArtifactIssue[];
}

export interface SaveArtifactOptions {
  /** The version an update is based on. Required when the artifact exists. */
  baseVersion?: number;
  /** Check the input without saving it. */
  dryRun?: boolean;
}

export interface ArtifactListQuery {
  search?: string | null;
  status?: 'draft' | 'published' | null;
  paging?: { page?: number | null; pageSize?: number | null } | null;
}

export interface ArtifactPage {
  paging: { page: number; pageSize: number; total: number; hasNext: boolean };
  artifacts: ReactoryArtifactView[];
}

const refused = (message: string, validation: Partial<ArtifactValidation> = {}): ArtifactResult<never> => ({
  success: false,
  message,
  errors: validation.errors || [],
  warnings: validation.warnings || [],
});

/**
 * Stores and publishes artifacts: pages assembled from managed content, forms
 * and client components.
 *
 * An artifact has a working draft, which its author edits, and a publication,
 * which is a copy of the draft that readers see. Editing a published artifact
 * therefore changes nothing for its readers until it is published again. The
 * managed content and the forms it refers to are shared records, and a change
 * to one of those shows everywhere at once.
 */
export class ReactoryArtifactService implements Reactory.Service.IReactoryDefaultService {
  name: string = 'ReactoryArtifactService';
  nameSpace: string = 'core';
  version: string = '1.0.0';
  description: string = 'Stores and publishes pages built from content, forms and components';

  context: Reactory.Server.IReactoryContext;

  constructor(_props: unknown, context: Reactory.Server.IReactoryContext) {
    this.context = context;
  }

  // ── Access ────────────────────────────────────────────────────────────────

  private get partnerId(): unknown {
    const id = this.context.partner?._id;
    if (!id) throw new BadRequestError('Artifacts belong to an application, and this request has none.');
    return id;
  }

  private get userId(): string | null {
    return this.context.user?._id ? String(this.context.user._id) : null;
  }

  private hasAny(names: string[]): boolean {
    return names.some((role) => this.context.hasRole(role) === true);
  }

  /** May this caller change any artifact, not only one they wrote? */
  private isEditor(): boolean {
    return this.hasAny(ARTIFACT_EDITOR_ROLES);
  }

  /** May this caller change this artifact: the one they wrote, or any one as an editor? */
  private canEdit(record: ReactoryArtifactRecord): boolean {
    return this.isEditor() || (this.userId !== null && String(record.createdBy) === this.userId);
  }

  /**
   * Decision B2 (LMS Readiness P1-00B): any signed-in user may publish an
   * artifact. `@roles(ARTIFACT_PUBLISHER_ROLES)` on the publish and unpublish
   * methods lets every signed-in user through (`USER` is in that list), so the
   * artifact itself decides: a caller may publish an artifact they may edit,
   * which is their own, and an editor may publish any one.
   */
  private canPublish(record: ReactoryArtifactRecord): boolean {
    return this.canEdit(record);
  }

  /** An artifact without roles is for every signed-in user, so not for visitors. */
  private canRead(record: ReactoryArtifactRecord): boolean {
    if (!record.publication) return false;
    const required = record.publication.roles || [];
    return this.hasAny(required.length > 0 ? required : ['USER']);
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  private async find(slug: string): Promise<any> {
    if (!isArtifactSlug(slug)) return null;
    return ReactoryArtifact.findOne({ partner: this.partnerId as any, slug });
  }

  private toView(source: any, preview: boolean): ReactoryArtifactView {
    const record: ReactoryArtifactRecord = typeof source.toObject === 'function' ? source.toObject() : source;
    const { publication } = record;
    const shown = preview || !publication ? record : publication;
    const canEdit = this.canEdit(record);
    return {
      id: String(record._id),
      slug: record.slug,
      title: shown.title,
      description: shown.description,
      icon: shown.icon,
      tags: record.tags || [],
      roles: shown.roles || [],
      status: publication ? 'published' : 'draft',
      version: preview || !publication ? record.version : publication.version,
      publishedVersion: publication?.version,
      publishedAt: publication?.at,
      // Only an editor learns that there is something a reader cannot see.
      hasUnpublishedChanges: canEdit && Boolean(publication) && publication.version !== record.version,
      preview: preview || !publication,
      definition: shown.definition,
      route: record.route || null,
      url: record.route?.path || `${ARTIFACT_BASE_PATH}/${record.slug}`,
      canEdit,
      canPublish: canEdit,
      createdBy: record.createdBy,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  /**
   * The artifact as the caller may see it, or null when there is none. A caller
   * without access also gets null, so a slug does not reveal a hidden page.
   */
  @roles(['USER', 'ANON'])
  async getArtifact(slug: string, preview: boolean = false): Promise<ReactoryArtifactView | null> {
    const record = await this.find(slug);
    if (!record) return null;
    if (this.canEdit(record) && (preview || !record.publication)) return this.toView(record, true);
    return this.canRead(record) || (this.canEdit(record) && record.publication) ? this.toView(record, false) : null;
  }

  @roles(['USER'])
  async listArtifacts(query: ArtifactListQuery = {}): Promise<ArtifactPage> {
    const page = Math.max(1, Math.floor(query.paging?.page || 1));
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(query.paging?.pageSize || DEFAULT_PAGE_SIZE)));
    const partner = this.partnerId as any;
    const conditions: Record<string, unknown>[] = [{ partner }];

    if (query.status === 'published') conditions.push({ publication: { $ne: null } });
    if (query.status === 'draft') conditions.push({ publication: null });

    if (!this.isEditor()) {
      const required: string[] = await ReactoryArtifact.distinct('publication.roles', { partner });
      const held = required.filter((role) => role && this.context.hasRole(role) === true);
      conditions.push({
        $or: [
          { createdBy: this.context.user._id },
          {
            publication: { $ne: null },
            $or: [
              { 'publication.roles': { $in: held } },
              { 'publication.roles': { $size: 0 } },
            ],
          },
        ],
      });
    }

    if (query.search?.trim()) {
      const match = new RegExp(escapeRegExp(query.search.trim()), 'i');
      conditions.push({ $or: [{ title: match }, { slug: match }, { description: match }, { tags: match }] });
    }

    const filter = { $and: conditions } as any;
    const total = await ReactoryArtifact.countDocuments(filter);
    const start = (page - 1) * pageSize;
    const records = await ReactoryArtifact.find(filter).sort({ updatedAt: -1 }).skip(start).limit(pageSize);

    return {
      paging: { page, pageSize, total, hasNext: start + records.length < total },
      artifacts: records.map((record) => this.toView(record, !record.publication)),
    };
  }

  @roles(['USER'])
  listComponents(query: ArtifactCatalogueQuery = {}): ArtifactCatalogueEntry[] {
    return searchCatalogue(query);
  }

  @roles(['USER'])
  listSamples(): ArtifactSample[] {
    return ARTIFACT_SAMPLES;
  }

  // ── Writing ───────────────────────────────────────────────────────────────

  private async referenceIssues(definition: ArtifactDefinition): Promise<ArtifactIssue[]> {
    const { slugs, formIds } = collectReferences(definition);
    const content = this.context.getService<IReactoryContentService>(CONTENT_SERVICE_ID);
    const forms = this.context.getService<Reactory.Service.IReactoryFormService>(FORM_SERVICE_ID);
    const issues: ArtifactIssue[] = [];
    for (const slug of slugs) {
      if (!(await content.getContentBySlug(slug, { raw: true }))) {
        issues.push({ path: 'blocks', message: `No content exists with the slug "${slug}".` });
      }
    }
    for (const formId of formIds) {
      if (!(await forms.get(formId))) {
        issues.push({ path: 'blocks', message: `No form exists with the id "${formId}".` });
      }
    }
    return issues;
  }

  /** Creates an artifact, or changes the draft of one. Publishes nothing. */
  @roles(['USER'])
  async saveArtifact(
    input: ReactoryArtifactInput,
    options: SaveArtifactOptions = {},
  ): Promise<ArtifactResult<ReactoryArtifactView>> {
    if (!isArtifactSlug(input?.slug)) {
      return refused('The slug is not valid.', {
        errors: [{ path: 'slug', message: 'must be lower case letters and digits separated by "-" or "_".' }],
      });
    }

    const existing = await this.find(input.slug);
    if (existing) {
      if (!this.canEdit(existing)) {
        throw new InsufficientPermissions(`The slug "${input.slug}" belongs to an artifact you may not change.`);
      }
      if (options.baseVersion !== existing.version) {
        return refused(
          `"${input.slug}" already exists at version ${existing.version}. Read it, apply your change to that version, and send baseVersion ${existing.version}. To make a new page, choose another slug.`,
        );
      }
    }

    const errors: ArtifactIssue[] = [];
    let warnings: ArtifactIssue[] = [];
    const title = input.title ?? existing?.title;
    if (!title?.trim()) errors.push({ path: 'title', message: 'is required.' });
    if (input.roles && !(Array.isArray(input.roles) && input.roles.every((role) => typeof role === 'string'))) {
      errors.push({ path: 'roles', message: 'must be an array of role names.' });
    }

    let definition: ArtifactDefinition = existing?.definition;
    if (input.definition !== undefined || !existing) {
      const validation = validateDefinition(input.definition);
      errors.push(...validation.errors);
      warnings = validation.warnings;
      if (validation.valid) {
        definition = normaliseDefinition(input.definition);
        warnings = [...warnings, ...(await this.referenceIssues(definition))];
      }
    }
    if (errors.length > 0) return refused('The artifact was not saved. Correct the errors and try again.', { errors, warnings });

    const now = new Date();
    const values = {
      title: title.trim(),
      description: input.description ?? existing?.description,
      icon: input.icon ?? existing?.icon,
      tags: input.tags ?? existing?.tags ?? [],
      roles: input.roles ?? existing?.roles ?? [],
      definition,
      updatedBy: this.context.user._id,
      updatedAt: now,
    };

    if (options.dryRun) {
      return { success: true, message: 'The artifact is valid. Nothing was saved.', errors, warnings };
    }

    let saved: any;
    if (existing) {
      // The version is part of the filter, so of two writers only one succeeds.
      saved = await ReactoryArtifact.findOneAndUpdate(
        { _id: existing._id, version: existing.version } as any,
        { $set: values, $inc: { version: 1 } } as any,
        { new: true },
      );
      if (!saved) return refused(`"${input.slug}" was changed by someone else. Read it again and reapply your change.`);
    } else {
      saved = await ReactoryArtifact.create({
        ...values,
        slug: input.slug,
        partner: this.partnerId,
        version: 1,
        publication: null,
        route: null,
        createdBy: this.context.user._id,
        createdAt: now,
      } as any);
    }

    const view = this.toView(saved, true);
    return {
      success: true,
      message: saved.publication
        ? `Saved version ${saved.version} as a draft. Readers still see version ${saved.publication.version}.`
        : `Saved version ${saved.version} as a draft.`,
      item: view,
      errors,
      warnings,
    };
  }

  /**
   * Shows the current draft to readers. `route` gives the page an address of its
   * own, `null` takes that address away, and leaving it out changes nothing.
   */
  @roles(ARTIFACT_PUBLISHER_ROLES)
  async publishArtifact(
    slug: string,
    route?: ArtifactRouteInput | null,
  ): Promise<ArtifactResult<ReactoryArtifactView>> {
    const record = await this.find(slug);
    if (!record) throw new RecordNotFoundError(`No artifact exists with the slug "${slug}".`, 'Artifact');
    if (!this.canPublish(record)) {
      throw new InsufficientPermissions(`The slug "${slug}" belongs to an artifact you may not publish.`);
    }
    if (route !== undefined && !this.hasAny(ARTIFACT_ROUTE_ROLES)) {
      throw new InsufficientPermissions('Only an administrator may change the route of an artifact.');
    }

    const validation = validateDefinition(record.definition);
    const errors = [...validation.errors, ...(validation.valid ? await this.referenceIssues(record.definition) : [])];
    if (errors.length > 0) return refused('The artifact was not published. Correct the errors and try again.', { errors, warnings: validation.warnings });

    const pageRoles: string[] = record.roles || [];
    const wanted = route === undefined ? record.route : route;
    let nextRoute: ArtifactRoute | null = null;
    if (wanted) {
      nextRoute = { key: `artifact-${slug}`, path: wanted.path, title: wanted.title || record.title };
      try {
        // Before the publication, so that a path in use stops the whole change.
        await this.systemService().upsertRuntimeRoute(String(this.partnerId), {
          ...nextRoute,
          componentFqn: ARTIFACT_COMPONENT_FQN,
          componentProps: { slug },
          public: pageRoles.includes('ANON'),
          // A public route whose only role is ANON is hidden from signed-in users.
          roles: pageRoles.length > 0 ? [...new Set([...pageRoles, ...(pageRoles.includes('ANON') ? ['USER'] : [])])] : ['USER'],
        });
      } catch (routeError) {
        return refused('The artifact was not published.', {
          errors: [{ path: 'route.path', message: (routeError as Error).message }],
        });
      }
    } else if (record.route) {
      await this.systemService().removeRuntimeRoute(String(this.partnerId), record.route.key);
    }

    record.publication = {
      version: record.version,
      title: record.title,
      description: record.description,
      icon: record.icon,
      roles: pageRoles,
      definition: record.definition,
      at: new Date(),
      by: this.context.user._id,
    };
    record.route = nextRoute;
    record.markModified('publication');
    record.markModified('route');
    await record.save();
    this.context.info(`Artifact ${slug} version ${record.version} was published`);

    const view = this.toView(record, false);
    return {
      success: true,
      message: `Published version ${view.version} at ${view.url}.`,
      item: view,
      errors: [],
      warnings: [...validation.warnings, ...(nextRoute ? [] : this.missingRouteIssues())],
    };
  }

  /** Not every application has the generic route in its configuration. */
  private missingRouteIssues(): ArtifactIssue[] {
    const routes: any[] = (this.context.partner as any)?.routes || [];
    return routes.some((route) => route.path === `${ARTIFACT_BASE_PATH}/:slug`)
      ? []
      : [{ path: 'route', message: `This application has no route "${ARTIFACT_BASE_PATH}/:slug", so the page has no address yet. Publish it with a route.` }];
  }

  /** Hides an artifact from readers and removes its route. The draft stays. */
  @roles(ARTIFACT_PUBLISHER_ROLES)
  async unpublishArtifact(slug: string): Promise<ArtifactResult<ReactoryArtifactView>> {
    const record = await this.find(slug);
    if (!record) throw new RecordNotFoundError(`No artifact exists with the slug "${slug}".`, 'Artifact');
    if (!this.canPublish(record)) {
      throw new InsufficientPermissions(`The slug "${slug}" belongs to an artifact you may not change.`);
    }
    if (record.route) {
      await this.systemService().removeRuntimeRoute(String(this.partnerId), record.route.key);
    }
    record.publication = null;
    record.route = null;
    await record.save();
    this.context.info(`Artifact ${slug} was unpublished`);
    return {
      success: true,
      message: `"${slug}" is a draft again.`,
      item: this.toView(record, true),
      errors: [],
      warnings: [],
    };
  }

  /** Deletes an artifact. The content and forms it refers to are kept. */
  @roles(['USER'])
  async deleteArtifact(slug: string): Promise<ArtifactResult<never>> {
    const record = await this.find(slug);
    if (!record || !this.canEdit(record)) {
      throw new RecordNotFoundError(`No artifact exists with the slug "${slug}".`, 'Artifact');
    }
    if (record.publication && !this.isEditor()) {
      throw new InsufficientPermissions('A published artifact can only be deleted by someone who may publish any artifact.');
    }
    if (record.route) {
      await this.systemService().removeRuntimeRoute(String(this.partnerId), record.route.key);
    }
    await ReactoryArtifact.deleteOne({ _id: record._id });
    this.context.info(`Artifact ${slug} was deleted`);
    return { success: true, message: `Deleted "${slug}". Its content and forms were kept.`, errors: [], warnings: [] };
  }

  // ── The parts of a page ───────────────────────────────────────────────────

  /**
   * Saves managed content for a page. Replacing existing content needs
   * `overwrite`, because other pages may show it too.
   */
  @roles(['USER'])
  async saveContent(
    input: ReactoryContentInput,
    overwrite: boolean = false,
  ): Promise<ArtifactResult<ReactoryContent>> {
    const errors: ArtifactIssue[] = [];
    if (!isArtifactSlug(input?.slug)) {
      errors.push({ path: 'slug', message: 'must be lower case letters and digits separated by "-" or "_".' });
    }
    if (!input?.title?.trim()) errors.push({ path: 'title', message: 'is required.' });
    if (typeof input?.content !== 'string' || !input.content.trim()) {
      errors.push({ path: 'content', message: 'is required.' });
    } else if (templateProblem(input.content)) {
      errors.push({ path: 'content', message: templateProblem(input.content) });
    }
    if (errors.length > 0) return refused('The content was not saved. Correct the errors and try again.', { errors });

    const service = this.context.getService<IReactoryContentService>(CONTENT_SERVICE_ID);
    const existing: any = await service.getContentBySlug(input.slug, { raw: true });
    if (existing) {
      if (!this.isEditor() && String(existing.createdBy) !== this.userId) {
        throw new InsufficientPermissions(`The content "${input.slug}" belongs to someone else.`);
      }
      if (!overwrite) {
        return refused(`Content with the slug "${input.slug}" already exists ("${existing.title}"). Choose another slug, or send overwrite to replace it everywhere it is shown.`);
      }
    }

    const defaults = existing ? { format: existing.format, locale: existing.locale } : { format: 'markdown', published: true };
    const payload = { ...defaults, ...input } as ReactoryContentInput;
    // `_id` is absent when the content comes from a file. Saving then adds the
    // record that takes the file's place.
    const item = existing?._id ? await service.updateContent(payload) : await service.createContent(payload);
    return {
      success: true,
      message: `${existing ? 'Replaced' : 'Created'} the content "${input.slug}".`,
      item: item as ReactoryContent,
      errors: [],
      warnings: [],
    };
  }

  /** Saves a form for a page. It takes effect at once wherever the form is used. */
  @roles(['ADMIN', 'DEVELOPER'])
  async saveForm(
    input: ArtifactFormInput,
    overwrite: boolean = false,
  ): Promise<ArtifactResult<Reactory.Forms.IReactoryForm>> {
    const validation = validateFormDefinition(input);
    if (!validation.valid) return refused('The form was not saved. Correct the errors and try again.', validation);

    const id = formIdOf(input);
    if (this.isModuleForm(id)) {
      return refused(`"${id}" is part of a module and cannot be replaced here. Choose another name.`);
    }
    const service = this.context.getService<Reactory.Service.IReactoryFormService>(FORM_SERVICE_ID);
    const existing = await service.get(id);
    if (existing && !overwrite) {
      return refused(`The form "${id}" already exists. Choose another name or version, or send overwrite to replace it.`);
    }

    const item = await service.save(
      completeFormDefinition(input) as unknown as Reactory.Forms.IReactoryForm,
      { publish: false },
    );
    return {
      success: true,
      message: `${existing ? 'Replaced' : 'Created'} the form "${id}".`,
      item,
      errors: [],
      warnings: validation.warnings,
    };
  }

  private isModuleForm(id: string): boolean {
    return (this.context.modules || []).some((module: any) =>
      Array.isArray(module?.forms)
      && module.forms.some((form: any) => form && (form.id === id || formIdOf(form) === id)));
  }

  private systemService(): SystemService {
    return this.context.getService(SYSTEM_SERVICE_ID) as unknown as SystemService;
  }

  onStartup(): Promise<void> {
    return Promise.resolve();
  }

  getExecutionContext(): Reactory.Server.IReactoryContext {
    return this.context;
  }

  setExecutionContext(context: Reactory.Server.IReactoryContext): boolean {
    this.context = context;
    return true;
  }
}

export const ReactoryArtifactServiceDefinition: Reactory.Service.IReactoryServiceDefinition<ReactoryArtifactService> = {
  id: ARTIFACT_SERVICE_ID,
  name: 'ReactoryArtifactService',
  nameSpace: 'core',
  version: '1.0.0',
  description: 'Stores and publishes pages built from content, forms and components',
  service: (props: Reactory.Service.IReactoryServiceProps, context: Reactory.Server.IReactoryContext) =>
    new ReactoryArtifactService(props, context),
  serviceType: 'data',
  dependencies: [],
  tags: ['artifact', 'page', 'content', 'form'],
};

export default ReactoryArtifactServiceDefinition;
