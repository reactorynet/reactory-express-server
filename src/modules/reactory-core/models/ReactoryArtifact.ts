import mongoose from 'mongoose';
import { ReactoryArtifactRecord } from '@reactory/server-modules/reactory-core/types/Artifact';

const { ObjectId, Mixed } = mongoose.Schema.Types;

const ReactoryArtifactSchema = new mongoose.Schema<ReactoryArtifactRecord>({
  partner: { type: ObjectId, ref: 'ReactoryClient', required: true },
  slug: { type: String, required: true },
  title: { type: String, required: true },
  description: String,
  icon: String,
  tags: [String],
  roles: [String],
  version: { type: Number, default: 1 },
  definition: { type: Mixed, required: true },
  // What readers see. The fields above are the working draft.
  publication: { type: Mixed, default: null },
  route: { type: Mixed, default: null },
  createdBy: { type: ObjectId, ref: 'User' },
  updatedBy: { type: ObjectId, ref: 'User' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
}, { minimize: false });

ReactoryArtifactSchema.index({ partner: 1, slug: 1 }, { unique: true });

const ReactoryArtifactModel = mongoose.model<ReactoryArtifactRecord>(
  'ReactoryArtifact',
  ReactoryArtifactSchema,
  'reactory_artifact',
);

export default ReactoryArtifactModel;
