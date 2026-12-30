/**
 * Decides, for one viewer of the live activity stream, which run events they
 * may receive: those whose run they could read through the workflow service.
 *
 * The viewer is `core.WorkflowAccessService`'s principal for the request's
 * context, and the decision is that service's instance rule applied to the run
 * as `services/Workflow/runAccess.ts` describes it (`runAccessResource`, the
 * `view` permission the workflow service uses for reads). Nothing here is a
 * second copy of the rule.
 *
 * A stream stays open for a long time, so the principal is resolved again at
 * an interval: the user is reloaded and the access service asked anew, and a
 * change of roles or memberships takes effect from the next refresh. Between
 * refreshes each event costs one synchronous decision against the resolved
 * principal; there is no database access per event (the instance rule needs
 * none).
 *
 * Every failure closes: until a principal is resolved, after a refresh that
 * failed, or when the user no longer exists or is deleted, the viewer receives
 * no run events.
 */
import type Reactory from '@reactorynet/reactory-core';
import { User } from '@reactory/server-modules/reactory-core/models';
import {
  RUN_READ,
  runAccessResource,
  type IRunCaller,
} from '@reactory/server-modules/reactory-core/services/Workflow/runAccess';
import {
  WORKFLOW_ACCESS_SERVICE_ID,
  type WorkflowAccessService,
} from '@reactory/server-modules/reactory-core/workflow/access/WorkflowAccessService';
import type { ActivityRunCheck } from './index';
import { runOfCheck } from './runFacts';

/** How often a stream resolves its viewer's principal again. */
export const ACTIVITY_PRINCIPAL_REFRESH_MS = 60_000;

/** Loads the current user record by id; null when there is none. */
export type ActivityUserLoader = (userId: string) => Promise<any | null>;

/** Default loader: the user document, as the JWT strategy loads it. */
const loadUserById: ActivityUserLoader = async (userId: string) => User.findById(userId);

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
};

const isAccessService = (value: unknown): value is WorkflowAccessService =>
  !!value
  && typeof (value as { getPrincipal?: unknown }).getPrincipal === 'function'
  && typeof (value as { decide?: unknown }).decide === 'function';

export interface IActivityRunReaderOptions {
  /** Replaces the user lookup a refresh makes. */
  loadUser?: ActivityUserLoader;
}

export class ActivityRunReader {
  private caller: IRunCaller | null = null;

  private access: WorkflowAccessService | null = null;

  private readonly userId: string | null;

  private readonly loadUser: ActivityUserLoader;

  constructor(
    private readonly context: Reactory.Server.IReactoryContext,
    options: IActivityRunReaderOptions = {},
  ) {
    const user = (context?.user ?? null) as any;
    this.userId = text(user?._id ?? user?.id);
    this.loadUser = options.loadUser ?? loadUserById;
  }

  /** Whether a principal is resolved, so that run events can be decided. */
  get ready(): boolean {
    return !!this.caller && !!this.access;
  }

  /**
   * Resolves the principal for the context. With `reload`, the user record is
   * read again first and put on the context. Never throws: on any failure the
   * reader is left without a principal, and allows nothing.
   */
  async refresh({ reload = true }: { reload?: boolean } = {}): Promise<void> {
    try {
      if (!this.userId || !this.context || typeof this.context.getService !== 'function') {
        this.clear();
        return;
      }
      if (reload) {
        const user = await this.loadUser(this.userId);
        if (!user || user.deleted === true) {
          this.clear();
          return;
        }
        this.context.user = user;
      }
      // An access service bound to the context holds the principal it
      // resolved; a new one resolves it from the context as it is now.
      const access: unknown = this.context.getService(WORKFLOW_ACCESS_SERVICE_ID);
      if (!isAccessService(access)) {
        this.clear();
        return;
      }
      const principal = await access.getPrincipal();
      if (!principal?.userId) {
        this.clear();
        return;
      }
      this.access = access;
      this.caller = { principal, email: text((this.context.user as any)?.email) };
    } catch {
      this.clear();
    }
  }

  /**
   * Whether the viewer may read the run an event reports. False when no
   * principal is resolved or the decision fails.
   */
  readonly mayRead = (check: ActivityRunCheck): boolean => {
    const { access, caller } = this;
    if (!access || !caller || !check?.instanceId) return false;
    try {
      // `decide` is the synchronous form of `can`; for a run it is the same
      // decision, because the instance rule needs no lookup.
      return access.decide(RUN_READ, runAccessResource(runOfCheck(check), caller), caller.principal).allowed === true;
    } catch {
      return false;
    }
  };

  private clear(): void {
    this.access = null;
    this.caller = null;
  }
}
