import { COMPONENT_ENTRIES, LIBRARY_NAMESPACES, REFUSED_COMPONENTS } from './components';
import { BROKEN_WIDGETS, FORM_ENTRIES, OTHER_WIDGETS } from './forms';
import type { ArtifactCatalogueEntry, ArtifactCatalogueQuery } from './types';

export type { ArtifactCatalogueEntry, ArtifactCatalogueKind, ArtifactCatalogueQuery } from './types';

export const ARTIFACT_CATALOGUE: ArtifactCatalogueEntry[] = [...COMPONENT_ENTRIES, ...FORM_ENTRIES];

const withoutVersion = (fqn: string): string => fqn.split('@')[0];

export const findComponent = (fqn: string): ArtifactCatalogueEntry | undefined =>
  COMPONENT_ENTRIES.find((entry) => withoutVersion(entry.fqn) === withoutVersion(fqn));

const WIDGET_NAMES = new Set([
  ...FORM_ENTRIES.filter((entry) => entry.kind === 'widget').map((entry) => entry.fqn),
  ...OTHER_WIDGETS,
]);

export const isBuiltInWidget = (name: string): boolean => WIDGET_NAMES.has(name) || name in BROKEN_WIDGETS;

/**
 * Why a form must not use a widget, or null when it may. An unknown widget makes
 * the engine throw, so a name has to be known here or be declared by the form.
 */
export const widgetProblem = (name: string, declared: string[]): string | null => {
  if (BROKEN_WIDGETS[name]) return `"${name}" ${BROKEN_WIDGETS[name]}`;
  if (WIDGET_NAMES.has(name) || declared.includes(name)) return null;
  return name.includes('.')
    ? `"${name}" has to be declared in "widgetMap" as { "widget": "ShortName", "componentFqn": "${name}" }, and used by its short name.`
    : `"${name}" is not a widget. Look one up in the catalogue.`;
};

/** Why a page must not mount a component, or null when it may. */
export const componentProblem = (fqn: string): string | null => {
  const name = withoutVersion(fqn);
  if (REFUSED_COMPONENTS[name]) return `${name} ${REFUSED_COMPONENTS[name]}`;
  return LIBRARY_NAMESPACES.includes(name.split('.')[0]) ? `${name} is a library, not a component that a page can show.` : null;
};

/** Finds entries that match every word of the search. */
export const searchCatalogue = ({ kind, search, fqn }: ArtifactCatalogueQuery = {}): ArtifactCatalogueEntry[] => {
  const words = (search || '').toLowerCase().split(/\s+/).filter(Boolean);
  return ARTIFACT_CATALOGUE.filter((entry) => {
    if (kind && entry.kind !== kind) return false;
    if (fqn && withoutVersion(entry.fqn).toLowerCase() !== withoutVersion(fqn).toLowerCase()) return false;
    const text = [entry.fqn, entry.title, entry.description, ...entry.tags].join(' ').toLowerCase();
    return words.every((word) => text.includes(word));
  });
};
