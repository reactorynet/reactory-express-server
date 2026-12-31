import os from "os";
import logger from "@reactory/server-core/logging";
import { MasterLockModel } from "./MasterLock.model";

export interface MasterLockRepository {
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options: Record<string, unknown>
  ): Promise<{ ownerId: string } | null>;
  deleteOne(filter: Record<string, unknown>): Promise<unknown>;
  findOne?(filter: Record<string, unknown>): Promise<MasterLockDescription | null>;
}

/**
 * Who holds a lock and until when. Read-only; used to explain a skipped
 * startup to the operator instead of only saying "another pod".
 */
export interface MasterLockDescription {
  ownerId: string;
  expiresAt?: Date;
}

export interface MasterLockOptions {
  instanceId?: string;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
}

const DEFAULT_LEASE_DURATION_MS = 5 * 60 * 1000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 60 * 1000;

const defaultInstanceId = () =>
  process.env.REACTORY_POD_ID || `${os.hostname()}-${process.pid}`;

const isDuplicateKeyError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: unknown }).code === 11000;

export class MasterLock {
  private readonly leaseDurationMs: number;
  private readonly heartbeatIntervalMs: number;
  private heartbeat?: NodeJS.Timeout;
  private active = true;

  public constructor(
    private readonly repository: MasterLockRepository,
    public readonly name: string,
    public readonly ownerId: string,
    options: MasterLockOptions
  ) {
    this.leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.startHeartbeat();
  }

  public get isActive(): boolean {
    return this.active;
  }

  public async renew(): Promise<boolean> {
    if (!this.active) {
      return false;
    }

    const lock = await this.repository.findOneAndUpdate(
      { name: this.name, ownerId: this.ownerId },
      { $set: { expiresAt: new Date(Date.now() + this.leaseDurationMs) } },
      { new: true }
    );

    this.active = lock?.ownerId === this.ownerId;
    if (!this.active) {
      this.stopHeartbeat();
      // A lease that lapses unnoticed is how the next boot ends up skipping the
      // work this lock protects: it cannot take over until expiresAt passes.
      logger.warn(
        `MasterLock "${this.name}" is no longer held by ${this.ownerId} - the lease can no longer be renewed by this instance`,
        { name: this.name, ownerId: this.ownerId }
      );
    }

    return this.active;
  }

  /**
   * Releases the lock. The delete is attempted even when this instance already
   * lost the lease (an inactive lock is still ours to remove): a lost heartbeat
   * must not leave the lease behind for the next boot to trip over. The delete
   * is filtered by ownerId, so it can never remove a lock another instance
   * legitimately holds.
   */
  public async release(): Promise<void> {
    this.stopHeartbeat();
    const wasActive = this.active;
    this.active = false;

    const result = await this.repository.deleteOne({
      name: this.name,
      ownerId: this.ownerId,
    });
    const deleted = Number((result as { deletedCount?: number } | undefined)?.deletedCount ?? 0);

    logger.info(
      `MasterLock "${this.name}" released by ${this.ownerId} (${deleted} document(s) removed)` +
        (wasActive ? "" : " - the lease had already been lost, the delete was still attempted"),
      { name: this.name, ownerId: this.ownerId, deleted, wasActive }
    );
  }

  private startHeartbeat(): void {
    if (this.heartbeatIntervalMs <= 0) {
      return;
    }

    this.heartbeat = setInterval(() => {
      void this.renew().catch((error) => {
        this.active = false;
        this.stopHeartbeat();
        logger.warn(
          `MasterLock "${this.name}" heartbeat failed for ${this.ownerId} - this instance is no longer the lock master: ${error?.message ?? error}`,
          { name: this.name, ownerId: this.ownerId, error }
        );
      });
    }, this.heartbeatIntervalMs);
    this.heartbeat.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
  }
}

/**
 * Reads the current holder of a lock. Returns null when the lock is free (or the
 * repository cannot be read), so a caller can log the holder without failing.
 */
export const inspectMasterLock = async (
  name: string,
  repository: MasterLockRepository = MasterLockModel as unknown as MasterLockRepository
): Promise<MasterLockDescription | null> => {
  if (typeof repository.findOne !== "function") {
    return null;
  }

  try {
    const lock = await repository.findOne({ name });
    if (!lock || !lock.ownerId) {
      return null;
    }
    return { ownerId: lock.ownerId, expiresAt: lock.expiresAt };
  } catch (error) {
    return null;
  }
};

export const acquireMasterLock = async (
  name: string,
  options: MasterLockOptions = {},
  repository: MasterLockRepository = MasterLockModel as unknown as MasterLockRepository
): Promise<MasterLock | null> => {
  const ownerId = options.instanceId || defaultInstanceId();
  const now = new Date();
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;

  try {
    const lock = await repository.findOneAndUpdate(
      {
        name,
        $or: [{ expiresAt: { $lte: now } }, { ownerId }],
      },
      {
        $set: {
          ownerId,
          acquiredAt: now,
          expiresAt: new Date(now.getTime() + leaseDurationMs),
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    if (lock?.ownerId !== ownerId) {
      return null;
    }

    return new MasterLock(repository, name, ownerId, options);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      return null;
    }
    throw error;
  }
};