/**
 * component: mounted by a component block.
 * widget: named by `ui:widget` in a form's uiSchema.
 * field: named by `ui:field`, mostly to lay out the fields of a form.
 */
export type ArtifactCatalogueKind = 'component' | 'widget' | 'field';

export interface ArtifactCatalogueProp {
  name: string;
  type: string;
  required?: boolean;
  description: string;
}

export interface ArtifactCatalogueEntry {
  kind: ArtifactCatalogueKind;
  /** The component name for a component, the widget or field name otherwise. */
  fqn: string;
  title: string;
  description: string;
  tags: string[];
  /** Props of a component, or `ui:options` of a widget. */
  props?: ArtifactCatalogueProp[];
  /** The JSON schema types that a widget edits. */
  schemaTypes?: string[];
  notes?: string[];
  example: Record<string, unknown>;
}

export interface ArtifactCatalogueQuery {
  kind?: ArtifactCatalogueKind;
  search?: string;
  fqn?: string;
}
