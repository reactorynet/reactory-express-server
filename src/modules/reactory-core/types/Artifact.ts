/**
 * Types for artifacts: pages assembled from managed content, forms and
 * registered client components.
 */

export const ARTIFACT_SERVICE_ID = 'core.ReactoryArtifactService@1.0.0';

/** The client component that renders an artifact. */
export const ARTIFACT_COMPONENT_FQN = 'core.ReactoryArtifact@1.0.0';

/** Where an artifact without a route of its own is served. */
export const ARTIFACT_BASE_PATH = '/artifacts';

/**
 * Roles that may publish an artifact: show a draft to readers, and make a
 * published one a draft again. `@roles(ARTIFACT_PUBLISHER_ROLES)` gates the
 * publish and unpublish calls on the resolver and on the service.
 *
 * Decision B2 (LMS Readiness P1-00B): any signed-in user may publish an
 * artifact, so a tutor can publish the ARTIFACT lesson they authored. `USER`
 * is the role every signed-in user holds — the `new_user_roles` setting gives
 * it to each new account — so listing it here is what makes that so. A caller
 * without one of ARTIFACT_EDITOR_ROLES may only publish an artifact they may
 * edit, which is their own; the service decides that per artifact.
 */
export const ARTIFACT_PUBLISHER_ROLES = ['USER', 'ADMIN', 'DEVELOPER', 'CONTENT-EDITOR'];

/**
 * Roles that may edit, publish, unpublish or delete any artifact, not only one
 * they wrote, and who see every draft and every artifact in the list. Held
 * apart from ARTIFACT_PUBLISHER_ROLES, because decision B2 lets every signed-in
 * user publish but does not let them change or read the pages of others.
 */
export const ARTIFACT_EDITOR_ROLES = ['ADMIN', 'DEVELOPER', 'CONTENT-EDITOR'];

/** Roles that may give an artifact a route of its own. */
export const ARTIFACT_ROUTE_ROLES = ['ADMIN'];

/**
 * Marks a route that was added while the server ran. Route synchronisation
 * keeps these, although no configuration file declares them.
 */
export const RUNTIME_ROUTE_ORIGIN = 'runtime';

export type ArtifactBlockType = 'content' | 'form' | 'component' | 'section' | 'tabs' | 'accordion';

export type ArtifactSurface = 'none' | 'paper' | 'outlined' | 'card';

export type ArtifactMaxWidth = 'sm' | 'md' | 'lg' | 'xl' | 'full';

/** Columns, out of 12, per breakpoint. */
export type ArtifactBlockSize = Partial<Record<'xs' | 'sm' | 'md' | 'lg' | 'xl', number>>;

/** Shows a block only while the value at `path` matches. */
export interface ArtifactCondition {
  path: string;
  exists?: boolean;
  equals?: unknown;
  notEquals?: unknown;
  in?: unknown[];
}

export interface ArtifactPanel {
  id: string;
  title: string;
  icon?: string;
  blocks: ArtifactBlock[];
}

export interface ArtifactBlock {
  id: string;
  type: ArtifactBlockType;
  title?: string;
  description?: string;
  size?: ArtifactBlockSize;
  surface?: ArtifactSurface;
  when?: ArtifactCondition;
  roles?: string[];

  /** content: the slug of a managed content item. */
  slug?: string;
  /** content: text held by the artifact itself. */
  content?: string;
  /** content: how `content` is written. */
  format?: 'markdown' | 'text';

  /** form: the id of a saved form. */
  formId?: string;
  mode?: string;
  formData?: unknown;
  uiSchemaKey?: string;
  /** form: the page data path that receives the form's values. */
  bindTo?: string;
  /** form: when `bindTo` is updated. */
  bindOn?: 'change' | 'submit';

  /** component: the registered component to mount. */
  componentFqn?: string;
  props?: Record<string, unknown>;

  /** section */
  blocks?: ArtifactBlock[];
  /** tabs and accordion */
  panels?: ArtifactPanel[];
}

/** A GraphQL query that the page runs as the signed-in user. */
export interface ArtifactDataSource {
  id: string;
  query: string;
  variables?: Record<string, unknown>;
  /** The part of the response stored at `data.<id>`. */
  resultPath?: string;
  /** Paths that must have a value before the query runs. */
  requires?: string[];
  refreshSeconds?: number;
  /** Client events that load the source again, such as a form's `onSuccessEvent`. */
  refreshOn?: string[];
  /** Readers for whom the query runs. Give blocks that use it the same roles. */
  roles?: string[];
}

export interface ArtifactDefinition {
  maxWidth?: ArtifactMaxWidth;
  spacing?: number;
  hideHeader?: boolean;
  data?: Record<string, unknown>;
  dataSources?: ArtifactDataSource[];
  blocks: ArtifactBlock[];
}

export interface ArtifactRoute {
  key: string;
  path: string;
  title?: string;
}

export interface ArtifactRouteInput {
  path: string;
  title?: string;
}

/** A definition frozen at the moment it was published. */
export interface ArtifactPublication {
  version: number;
  title: string;
  description?: string;
  icon?: string;
  roles?: string[];
  definition: ArtifactDefinition;
  at: Date;
  by?: unknown;
}

export interface ReactoryArtifactRecord {
  _id?: unknown;
  partner: unknown;
  slug: string;
  title: string;
  description?: string;
  icon?: string;
  tags?: string[];
  roles?: string[];
  version: number;
  definition: ArtifactDefinition;
  publication?: ArtifactPublication | null;
  route?: ArtifactRoute | null;
  createdBy?: unknown;
  updatedBy?: unknown;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface ReactoryArtifactInput {
  slug: string;
  title?: string;
  description?: string;
  icon?: string;
  tags?: string[];
  roles?: string[];
  definition?: ArtifactDefinition;
}

/** An artifact as one caller may see it. */
export interface ReactoryArtifactView {
  id: string;
  slug: string;
  title: string;
  description?: string;
  icon?: string;
  tags: string[];
  roles: string[];
  status: 'draft' | 'published';
  version: number;
  publishedVersion?: number;
  publishedAt?: Date;
  hasUnpublishedChanges: boolean;
  preview: boolean;
  definition: ArtifactDefinition;
  route?: ArtifactRoute | null;
  url: string;
  canEdit: boolean;
  canPublish: boolean;
  createdBy?: unknown;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface ArtifactIssue {
  /** Where in the input the problem is, e.g. `blocks[2].formId`. */
  path: string;
  message: string;
}

export interface ArtifactValidation {
  valid: boolean;
  errors: ArtifactIssue[];
  warnings: ArtifactIssue[];
}
