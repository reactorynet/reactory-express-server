/**
 * Workflow instance archive (reactory-core).
 *
 * `WorkflowArchiveService` moves terminal workflow runs older than a cutoff out
 * of the live `workflows` collection and onto disk as gzipped NDJSON, verifying
 * every written part before the source row is deleted. It supersedes the
 * delete-only retention sweep for the automatic path.
 */

export {
  WorkflowArchiveService,
  ArchiveVerificationError,
  WorkflowArchiveFailureError,
  ARCHIVABLE_STATUSES,
  ARCHIVE_DEFAULTS,
  ARCHIVE_WORKFLOW_ID,
  ARCHIVE_WINDOW_ENV_KEY,
  DEFAULT_ARCHIVE_WINDOW_DAYS,
  coerceBoolean,
  resolveArchiveWindowDays,
  instanceId,
  normaliseArchivableStatuses,
  toArchiveRecord,
  type IWorkflowArchiveInput,
  type IWorkflowArchiveResult,
  type IWorkflowArchiveServiceOptions,
  type IArchiveBucketManifest,
  type IArchiveIndex,
  type IArchiveInstanceRecord,
  type IArchivePartRecord,
  type WorkflowArchiveStopReason,
} from './WorkflowArchiveService';

export {
  assessRetentionOverlap,
  type IRetentionOverlapDecision,
  type IRetentionOverlapInput,
} from './retentionOverlap';

export {
  ARCHIVE_INDEX_FILENAME,
  ARCHIVE_LOCK_FILENAME,
  BUCKET_MANIFEST_FILENAME,
  bucketNameForCutoff,
  parseWorkflowDefinitionId,
  partFileName,
  resolveArchiveRoot,
  resolveArchivedLogPath,
  resolveArchivedLogSegmentPath,
  resolveBucketDir,
  resolveBucketLockPath,
  resolveRunLockPath,
  resolveCatalogRoot,
  resolveDefinitionLogDir,
  resolveDefinitionResourceDir,
  resolveLiveLogPath,
  sanitisePathSegment,
  UNKNOWN_SEGMENT,
  type IWorkflowDefinitionParts,
} from './archivePaths';

export {
  acquireFileLock,
  clearArchiveLookupCaches,
  isLockStale,
  LOCK_STALE_AFTER_MS,
  NEGATIVE_CACHE_MAX,
  releaseFileLock,
  type IAcquireLockResult,
  type ILockHolder,

  findArchivedLogFile,
  findArchivedLogFileAnywhere,
  NEGATIVE_CACHE_TTL_MS,
  verifyNdjsonGz,
  writeNdjsonGz,
  type INdjsonPartVerification,
  type INdjsonPartWriteResult,
} from './archiveIo';

export {
  resolveInstanceLogTarget,
  toCdnRelativePath,
  type IInstanceLogTarget,
  type IResolveInstanceLogTargetOptions,
  type InstanceLogTargetStatus,
} from './logResolution';
