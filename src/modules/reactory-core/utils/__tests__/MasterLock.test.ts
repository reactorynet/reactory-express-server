import { acquireMasterLock, inspectMasterLock, MasterLockRepository } from "../MasterLock";

jest.mock("@reactory/server-core/logging", () => ({
  debug: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
}));

const logger = require("@reactory/server-core/logging");

beforeEach(() => {
  jest.clearAllMocks();
});

const createRepository = (): jest.Mocked<MasterLockRepository> => ({
  findOneAndUpdate: jest.fn(),
  deleteOne: jest.fn(),
});


/**
 * Runs the heartbeat callback once, synchronously, and returns the unref mock,
 * so a renewal failure can be observed without waiting for the interval.
 */
const spyOnSetInterval = () => {
  const unref = jest.fn();
  const spy = jest.spyOn(global, "setInterval");
  (spy as unknown as { mockImplementation: (fn: (callback: () => void) => unknown) => void })
    .mockImplementation((callback: () => void) => {
      callback();
      return { unref } as unknown as NodeJS.Timeout;
    });
  return { spy, unref };
};

describe("MasterLock", () => {
  it("acquires a lock when this pod wins the atomic update", async () => {
    const repository = createRepository();
    repository.findOneAndUpdate.mockResolvedValue({ ownerId: "pod-a" });

    const lock = await acquireMasterLock(
      "client-seed",
      { instanceId: "pod-a", heartbeatIntervalMs: 0 },
      repository
    );

    expect(lock).not.toBeNull();
    expect(lock?.ownerId).toBe("pod-a");
    expect(repository.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "client-seed" }),
      expect.objectContaining({ $set: expect.objectContaining({ ownerId: "pod-a" }) }),
      expect.objectContaining({ upsert: true })
    );
  });

  it("skips execution when another pod owns the lock", async () => {
    const repository = createRepository();
    repository.findOneAndUpdate.mockResolvedValue({ ownerId: "pod-b" });

    await expect(
      acquireMasterLock("client-seed", { instanceId: "pod-a", heartbeatIntervalMs: 0 }, repository)
    ).resolves.toBeNull();
  });

  it("uses a generated pod identity and default lease settings when omitted", async () => {
    const repository = createRepository();
    repository.findOneAndUpdate.mockImplementation(async (_filter, update) => ({
      ownerId: (update.$set as { ownerId: string }).ownerId,
    }));

    const lock = await acquireMasterLock("client-seed", {}, repository);

    expect(lock?.ownerId).toEqual(expect.any(String));
    await lock?.release();
  });

  it("treats a duplicate-key race as a non-master result", async () => {
    const repository = createRepository();
    repository.findOneAndUpdate.mockRejectedValue({ code: 11000 });

    await expect(
      acquireMasterLock("client-seed", { instanceId: "pod-a", heartbeatIntervalMs: 0 }, repository)
    ).resolves.toBeNull();
  });

  it("renews and releases only the owning pod lock", async () => {
    const repository = createRepository();
    repository.findOneAndUpdate
      .mockResolvedValueOnce({ ownerId: "pod-a" })
      .mockResolvedValueOnce({ ownerId: "pod-a" });

    const lock = await acquireMasterLock(
      "client-seed",
      { instanceId: "pod-a", heartbeatIntervalMs: 0 },
      repository
    );

    await expect(lock?.renew()).resolves.toBe(true);
    await lock?.release();

    expect(repository.findOneAndUpdate).toHaveBeenLastCalledWith(
      { name: "client-seed", ownerId: "pod-a" },
      expect.objectContaining({ $set: expect.objectContaining({ expiresAt: expect.any(Date) }) }),
      { new: true }
    );
    expect(repository.deleteOne).toHaveBeenCalledWith({ name: "client-seed", ownerId: "pod-a" });
  });

  it("becomes inactive when renewal no longer finds this pod lock, and says so", async () => {
    const repository = createRepository();
    repository.findOneAndUpdate
      .mockResolvedValueOnce({ ownerId: "pod-a" })
      .mockResolvedValueOnce(null);

    const lock = await acquireMasterLock(
      "client-seed",
      { instanceId: "pod-a", heartbeatIntervalMs: 0 },
      repository
    );

    await expect(lock?.renew()).resolves.toBe(false);

    expect(lock?.isActive).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('MasterLock "client-seed" is no longer held by pod-a'),
      expect.objectContaining({ name: "client-seed", ownerId: "pod-a" })
    );
    await expect(lock?.renew()).resolves.toBe(false);
  });

  it("deletes the lease on release even after the lease was lost", async () => {
    // An inactive lock is still ours: leaving the document behind is what makes
    // the next boot skip the client configuration for the whole TTL.
    const repository = createRepository();
    repository.findOneAndUpdate
      .mockResolvedValueOnce({ ownerId: "pod-a" })
      .mockResolvedValueOnce(null);
    repository.deleteOne.mockResolvedValue({ deletedCount: 1 });

    const lock = await acquireMasterLock(
      "client-seed",
      { instanceId: "pod-a", heartbeatIntervalMs: 0 },
      repository
    );

    await expect(lock?.renew()).resolves.toBe(false);
    await lock?.release();

    expect(repository.deleteOne).toHaveBeenCalledWith({
      name: "client-seed",
      ownerId: "pod-a",
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('MasterLock "client-seed" released by pod-a (1 document(s) removed)'),
      expect.objectContaining({ ownerId: "pod-a", deleted: 1, wasActive: false })
    );
  });

  it("logs the release with the lock name and owner", async () => {
    const repository = createRepository();
    repository.findOneAndUpdate.mockResolvedValue({ ownerId: "pod-a" });
    repository.deleteOne.mockResolvedValue({ deletedCount: 1 });

    const lock = await acquireMasterLock(
      "client-seed",
      { instanceId: "pod-a", heartbeatIntervalMs: 0 },
      repository
    );
    await lock?.release();

    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('MasterLock "client-seed" released by pod-a'),
      expect.objectContaining({ name: "client-seed", ownerId: "pod-a", wasActive: true })
    );
  });

  it("reports a failed heartbeat renewal at warn with the owner", async () => {
    const repository = createRepository();
    repository.findOneAndUpdate
      .mockResolvedValueOnce({ ownerId: "pod-a" })
      .mockRejectedValueOnce(new Error("database unavailable"));
    const { spy: setIntervalSpy, unref } = spyOnSetInterval();

    const lock = await acquireMasterLock(
      "client-seed",
      { instanceId: "pod-a", heartbeatIntervalMs: 1 },
      repository
    );

    await Promise.resolve();
    await Promise.resolve();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('MasterLock "client-seed" heartbeat failed for pod-a'),
      expect.objectContaining({ name: "client-seed", ownerId: "pod-a" })
    );
    expect(lock?.isActive).toBe(false);
    setIntervalSpy.mockRestore();
  });

  it("reports who holds a lock, so a skipped startup can name the holder", async () => {
    const expiresAt = new Date("2026-12-30T16:26:04.000Z");
    const repository: jest.Mocked<MasterLockRepository> = {
      findOneAndUpdate: jest.fn(),
      deleteOne: jest.fn(),
      findOne: jest.fn().mockResolvedValue({ ownerId: "pod-b", expiresAt }),
    };

    await expect(inspectMasterLock("client-seed", repository)).resolves.toEqual({
      ownerId: "pod-b",
      expiresAt,
    });
    expect(repository.findOne).toHaveBeenCalledWith({ name: "client-seed" });
  });

  it("reports no holder when the lock is free or cannot be read", async () => {
    const free: jest.Mocked<MasterLockRepository> = {
      findOneAndUpdate: jest.fn(),
      deleteOne: jest.fn(),
      findOne: jest.fn().mockResolvedValue(null),
    };
    await expect(inspectMasterLock("client-seed", free)).resolves.toBeNull();

    const failing: jest.Mocked<MasterLockRepository> = {
      findOneAndUpdate: jest.fn(),
      deleteOne: jest.fn(),
      findOne: jest.fn().mockRejectedValue(new Error("database unavailable")),
    };
    await expect(inspectMasterLock("client-seed", failing)).resolves.toBeNull();
  });

  it("propagates unexpected datastore failures", async () => {
    const repository = createRepository();
    const error = new Error("database unavailable");
    repository.findOneAndUpdate.mockRejectedValue(error);

    await expect(
      acquireMasterLock("client-seed", { instanceId: "pod-a", heartbeatIntervalMs: 0 }, repository)
    ).rejects.toThrow(error);
  });

  it("marks the lock inactive when its heartbeat renewal fails", async () => {
    const repository = createRepository();
    repository.findOneAndUpdate
      .mockResolvedValueOnce({ ownerId: "pod-a" })
      .mockRejectedValueOnce(new Error("database unavailable"));
    const { spy: setIntervalSpy, unref } = spyOnSetInterval();

    const lock = await acquireMasterLock(
      "client-seed",
      { instanceId: "pod-a", heartbeatIntervalMs: 1 },
      repository
    );

    await Promise.resolve();
    await Promise.resolve();

    expect(unref).toHaveBeenCalled();
    expect(lock?.isActive).toBe(false);
    setIntervalSpy.mockRestore();
  });
});