/**
 * A cache of instance statistics per client (engine tenant), with the same
 * rules as the whole-collection snapshot in `WorkflowLifecycleManager`:
 *
 * - concurrent readers of one tenant share a single in-flight scan;
 * - a result is reused for `maxAgeMs`; `0` always rescans;
 * - a scan that started before `invalidate()` is not written back, so numbers
 *   from before a delete are never served afterwards.
 */
export class TenantStatsCache<T> {
  private readonly entries = new Map<string, { at: number; value: T }>();

  private readonly inFlight = new Map<string, Promise<T>>();

  private generation = 0;

  async get(tenantId: string, maxAgeMs: number, build: () => Promise<T>): Promise<T> {
    const cached = this.entries.get(tenantId);
    if (maxAgeMs > 0 && cached && (Date.now() - cached.at) < maxAgeMs) {
      return cached.value;
    }

    const pending = this.inFlight.get(tenantId);
    if (pending) return pending;

    const generation = this.generation;
    const scan = build()
      .then((value) => {
        if (generation === this.generation) {
          this.entries.set(tenantId, { at: Date.now(), value });
        }
        return value;
      })
      .finally(() => {
        this.inFlight.delete(tenantId);
      });
    this.inFlight.set(tenantId, scan);
    return scan;
  }

  invalidate(): void {
    this.entries.clear();
    this.generation += 1;
  }
}
