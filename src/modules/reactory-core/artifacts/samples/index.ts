import type { ReactoryArtifactInput } from '../../types/Artifact';
import type { ReactoryContentInput } from '../../types/Content';
import type { ArtifactFormInput } from '../formDefinition';
import announcement from './announcement';
import directory from './directory';
import feedback from './feedback';
import salesDashboard from './salesDashboard';

/**
 * A complete page for an agent to learn from: save the content, then the forms,
 * then the artifact. A test checks that every sample is accepted as it is.
 */
export interface ArtifactSample {
  name: string;
  title: string;
  /** What the sample demonstrates. */
  shows: string[];
  content: ReactoryContentInput[];
  forms: ArtifactFormInput[];
  artifact: ReactoryArtifactInput;
}

export const ARTIFACT_SAMPLES: ArtifactSample[] = [announcement, feedback, salesDashboard, directory];
