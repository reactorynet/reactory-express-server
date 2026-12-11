/**
 * WP-41 scenarios: personal schedules through ReactoryWorkflowService.
 *
 * Run twice: on the in-memory schedule model
 * (`ReactoryWorkflowService.ownedSchedules.test.ts`) and on MongoDB
 * (`ReactoryWorkflowService.ownedSchedules.mongo.test.ts`). See
 * `ownedScheduleHarness.ts` for the world and its callers.
 */
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { isLive } from '../../../../workflow/Scheduler/__tests__/support/fakes';
import { SCHEDULE_LIMITS_SETTING_NAME } from '../../../../workflow/Scheduler/scheduleLimits';
import { createOwnedScheduleWorld, IOwnedScheduleWorld, PLATFORM_SCHEDULE } from './ownedScheduleHarness';

export interface IOwnedScheduleModelHarness {
  /** The WorkflowSchedule model the store writes to. */
  model: () => any;
  /** Empty the collection. */
  reset: () => Promise<void>;
  /** Every stored document, deleted ones included. */
  all: () => Promise<any[]>;
}

const NOT_FOUND = /not found/i;

export function describeOwnedSchedules(title: string, harness: IOwnedScheduleModelHarness) {
  describe(title, () => {
    let world: IOwnedScheduleWorld;
    let reportToken: string;

    beforeEach(async () => {
      await harness.reset();
      world = await createOwnedScheduleWorld(harness.model());
      reportToken = world.secretValue('report');
      await world.setSecret(world.users.alice, world.clientA, 'report.token', reportToken);
    });

    afterEach(async () => {
      await world.stop();
    });

    /** Alice's weekly report, with a secret reference in its properties. */
    const aliceCreates = (overrides: Record<string, any> = {}) => world.serviceFor(world.users.alice).createWorkflowSchedule({
      name: 'Weekly report',
      workflow: { id: 'team.Report' },
      schedule: { cron: '0 9 * * 1', timezone: 'Europe/London' },
      properties: { audience: 'me', credentials: { token: { $secret: 'report.token' } } },
      ...overrides,
    } as any);

    const storedOnly = async () => (await harness.all()).filter((doc) => !doc.deletedAt);

    describe('creating', () => {
      it('gives a user with the schedule permission a personal schedule, owned by them in their client', async () => {
        const created = await aliceCreates();

        expect(created).toMatchObject({
          name: 'Weekly report',
          kind: 'PERSONAL',
          source: 'DATABASE',
          ownerId: world.users.alice._id,
          isMine: true,
          secretNames: ['report.token'],
          disabledReason: null,
          enabled: true,
          maxConcurrent: 1,
          workflow: { id: 'team.Report', nameSpace: 'team', name: 'Report' },
        });
        expect(created.id).toMatch(/^db:[0-9a-f]{24}$/);
        expect(created).not.toHaveProperty('runAs');

        const [doc] = await storedOnly();
        expect(String(doc.ownerId)).toBe(world.users.alice._id);
        expect(String(doc.clientId)).toBe(world.clientA._id);
        expect(doc.clientKey).toBe('client-a');
        expect(doc.secretRefs).toEqual(['report.token']);
        expect(doc.runAs).toBeNull();
        expect(doc.workflow).toMatchObject({ nameSpace: 'team', name: 'Report', version: null });

        // Applied on this server at once, without waiting for a sync pass.
        const held = world.scheduler.getSchedule(created.id);
        expect(held).toMatchObject({ source: 'database', ownerId: world.users.alice._id });
        expect(isLive(held?.task)).toBe(true);

        expect(world.auditEvents('workflow_schedule.create')).toEqual([expect.objectContaining({
          resourceType: 'workflow_schedule',
          resourceId: created.id,
          actorId: world.users.alice._id,
          user: world.users.alice._id,
          organizationId: world.clientA._id,
          metadata: expect.objectContaining({ kind: 'personal' }),
        })]);
      });

      it('stores and returns the reference to a secret, never its value', async () => {
        const created = await aliceCreates();
        expect(created.properties).toEqual({ audience: 'me', credentials: { token: { $secret: 'report.token' } } });

        const everything = JSON.stringify({
          created,
          stored: await harness.all(),
          held: [...world.scheduler.getSchedules().values()].map((s) => ({ ...s, task: null })),
          mine: await world.serviceFor(world.users.alice).getMyWorkflowSchedules(),
          admin: await world.serviceFor(world.users.wfAdmin).getWorkflowSchedules({ page: 1, limit: 50 }),
          audit: world.auditEvents().filter((event) => event.action.startsWith('workflow_schedule')),
        });
        expect(everything).not.toContain(reportToken);
        expect(everything).toContain('"$secret":"report.token"');
      });

      it('pins a version only when one is given', async () => {
        const pinned = await aliceCreates({ workflow: { id: 'team.Report@1.0.0' } });
        expect(pinned.workflow).toMatchObject({ id: 'team.Report@1.0.0', version: '1.0.0' });
        const byFields = await aliceCreates({ workflow: { id: 'x', nameSpace: 'team', name: 'Report', version: '1.1.0' } });
        expect(byFields.workflow).toMatchObject({ id: 'team.Report@1.1.0' });
      });

      it('refuses a user without the schedule permission, and stores nothing', async () => {
        // Carol may not even see the Report workflow: reported as unknown.
        await expect(world.serviceFor(world.users.carol).createWorkflowSchedule({
          name: 'Mine', workflow: { id: 'team.Report' }, schedule: { cron: '0 9 * * 1' },
        } as any)).rejects.toThrow(/not registered|not found/i);
        // Alice may view and start an open workflow, but sharing never granted her scheduling.
        await expect(aliceCreates({ workflow: { id: 'core.Open' }, properties: {} })).rejects.toBeInstanceOf(InsufficientPermissions);
        // A workflow she may not view is reported as unknown.
        await expect(aliceCreates({ workflow: { id: 'core.Locked' }, properties: {} })).rejects.toThrow(/not registered|not found/i);
        // A non-administrator may not ask for a platform schedule.
        await expect(aliceCreates({ kind: 'PLATFORM' })).rejects.toBeInstanceOf(InsufficientPermissions);
        expect(await harness.all()).toEqual([]);
        expect(world.files.files.size).toBe(1);
      });

      it('refuses a run-as user instead of ignoring it', async () => {
        await expect(aliceCreates({ runAs: { email: 'robot@example.test' } })).rejects.toThrow(/always runs as its owner/);
        await expect(world.serviceFor(world.users.wfAdmin).createWorkflowSchedule({
          ...PLATFORM_SCHEDULE, id: 'other', runAs: { email: 'robot@example.test' },
        } as any)).rejects.toThrow(/runAs of a platform schedule/);
        expect(await harness.all()).toEqual([]);

        const created = await aliceCreates();
        await expect(world.serviceFor(world.users.alice).updateWorkflowSchedule(created.id, { runAs: { email: 'robot@example.test' } } as any))
          .rejects.toThrow(/always runs as its owner/);
        expect((await storedOnly())[0].runAs).toBeNull();
      });

      it('refuses a secret name that is not in the owner\'s keychain', async () => {
        await expect(aliceCreates({ properties: { token: { $secret: 'missing.token' } } }))
          .rejects.toThrow(/not in the owner's keychain: missing\.token/);
        // Bob refers to a name only Alice has: each owner supplies their own.
        await expect(world.serviceFor(world.users.bob).createWorkflowSchedule({
          name: 'Bob', workflow: { id: 'team.Report' }, schedule: { cron: '0 9 * * 1' },
          properties: { token: { $secret: 'report.token' } },
        } as any)).rejects.toThrow(/report\.token/);
        // A malformed reference is refused too.
        await expect(aliceCreates({ properties: { token: { $secret: 'report.token', extra: 1 } } })).rejects.toThrow(/malformed/);
        expect(await harness.all()).toEqual([]);
      });

      it('refuses a workflow whose required secrets the owner has not supplied', async () => {
        const billing = () => aliceCreates({ workflow: { id: 'team.Billing' }, properties: {} });
        await expect(billing()).rejects.toThrow(/workflow requires secret\(s\) not in the owner's keychain: billing\.key/);
        await world.setSecret(world.users.alice, world.clientA, 'billing.key', world.secretValue('billing'));
        // The optional one need not exist.
        await expect(billing()).resolves.toMatchObject({ kind: 'PERSONAL', secretNames: [] });
      });

      it('creates a platform schedule file for a workflow administrator by default, as before', async () => {
        const created = await world.serviceFor(world.users.wfAdmin).createWorkflowSchedule({
          name: 'Morning report', workflow: { id: 'team.Report@1.0.0', nameSpace: 'team' }, schedule: { cron: '0 6 * * *' },
          properties: { audience: 'all' },
        } as any);
        expect(created).toMatchObject({ kind: 'PLATFORM', source: 'FILE', ownerId: null, isMine: false, properties: { audience: 'all' } });
        expect(world.files.files.get(created.id)).toMatchObject({ name: 'Morning report', properties: { audience: 'all' } });
        expect(world.files.files.get(created.id)).not.toHaveProperty('ownerId');
        expect(await harness.all()).toEqual([]);
        expect(world.auditEvents('workflow_schedule.create')).toEqual([expect.objectContaining({ resourceId: created.id, metadata: expect.objectContaining({ kind: 'platform' }) })]);
      });

      it('gives a workflow administrator a personal schedule when asked, without limits', async () => {
        world.clientA.settings.push({ name: SCHEDULE_LIMITS_SETTING_NAME, data: { maxSchedulesPerUser: 0, minIntervalMinutes: 60, maxConcurrent: 1 } });
        const created = await world.serviceFor(world.users.wfAdmin).createWorkflowSchedule({
          kind: 'PERSONAL', name: 'Mine', workflow: { id: 'team.Report' }, schedule: { cron: '*/5 * * * *' }, maxConcurrent: 4,
        } as any);
        expect(created).toMatchObject({ kind: 'PERSONAL', ownerId: world.users.wfAdmin._id, isMine: true, maxConcurrent: 4 });
      });
    });

    describe('privacy', () => {
      it('hides a personal schedule from other users of the client, an operator included, on every read path', async () => {
        const created = await aliceCreates();
        for (const caller of [world.users.bob, world.users.carol, world.users.operator]) {
          const service = world.serviceFor(caller);
          const ids = [
            ...(await service.getWorkflowSchedules({ page: 1, limit: 50 })).schedules.map((s: any) => s.id),
            ...(await service.getWorkflowSchedulesForWorkflowId('team.Report@1.1.0')).map((s: any) => s.id),
            ...(await service.filterSchedulesByWorkflowProperties('team', 'Report', undefined, { page: 1, limit: 50 })).schedules.map((s: any) => s.config?.id ?? s.id),
            ...(await service.getMyWorkflowSchedules()).schedules.map((s: any) => s.id),
          ];
          expect(ids).not.toContain(created.id);
          await expect(service.getWorkflowSchedule(created.id)).rejects.toThrow(NOT_FOUND);
          expect(await service.getMyWorkflowSchedule(created.id)).toBeNull();
          const status: any = await service.getWorkflowStatus('team.Report@1.1.0');
          expect((status.schedules || []).map((s: any) => s.id)).not.toContain(created.id);
        }
      });

      it('does not reveal through "has a schedule" that someone else scheduled a workflow', async () => {
        await aliceCreates();
        const hasSchedule = async (user: any) => {
          const { workflows } = await world.serviceFor(user).getWorkflows({ nameSpace: 'team' } as any, { page: 1, limit: 50 } as any);
          return Object.fromEntries((workflows as any[]).filter((w) => w.name === 'Report').map((w) => [w.version, w.hasSchedule]));
        };
        // The platform file schedule pins 1.0.0; Alice's unpinned schedule runs the newest, 1.1.0.
        expect(await hasSchedule(world.users.alice)).toEqual({ '1.0.0': true, '1.1.0': true });
        expect(await hasSchedule(world.users.bob)).toEqual({ '1.0.0': true, '1.1.0': false });
        expect(await hasSchedule(world.users.wfAdmin)).toEqual({ '1.0.0': true, '1.1.0': true });
      });

      it('refuses other users every change, start, stop and delete, as if it did not exist', async () => {
        const created = await aliceCreates();
        const before = await storedOnly();
        for (const caller of [world.users.bob, world.users.operator]) {
          const service = world.serviceFor(caller);
          await expect(service.updateWorkflowSchedule(created.id, { name: 'Taken over' } as any)).rejects.toThrow(NOT_FOUND);
          for (const result of [
            await service.startSchedule(created.id),
            await service.stopSchedule(created.id),
            await service.deleteWorkflowSchedule(created.id),
          ]) {
            expect(result.success).toBe(false);
            expect(result.message).toMatch(NOT_FOUND);
          }
        }
        expect(await storedOnly()).toEqual(before);
        expect(isLive(world.scheduler.getSchedule(created.id)?.task)).toBe(true);
      });

      it('lets a workflow administrator of the client see, change, stop, start and delete it', async () => {
        const created = await aliceCreates();
        const admin = world.serviceFor(world.users.wfAdmin);

        const listed: any = (await admin.getWorkflowSchedules({ page: 1, limit: 50 })).schedules.find((s: any) => s.id === created.id);
        expect(listed).toMatchObject({ ownerId: world.users.alice._id, isMine: false, kind: 'PERSONAL', secretNames: ['report.token'] });
        expect(listed.properties).toEqual(created.properties);

        const renamed = await admin.updateWorkflowSchedule(created.id, { name: 'Renamed by an admin' } as any);
        expect(renamed).toMatchObject({ name: 'Renamed by an admin', ownerId: world.users.alice._id, isMine: false });

        expect((await admin.stopSchedule(created.id)).success).toBe(true);
        expect((await storedOnly())[0].schedule.enabled).toBe(false);
        expect(world.scheduler.getSchedule(created.id)?.task).toBeNull();

        expect((await admin.startSchedule(created.id)).success).toBe(true);
        expect((await storedOnly())[0].schedule.enabled).toBe(true);
        expect(isLive(world.scheduler.getSchedule(created.id)?.task)).toBe(true);

        expect((await admin.deleteWorkflowSchedule(created.id)).success).toBe(true);
        expect(await storedOnly()).toEqual([]);
        expect(world.scheduler.getSchedule(created.id)).toBeUndefined();

        const events = world.auditEvents().filter((event) => event.resourceId === created.id && event.action !== 'workflow_schedule.create');
        expect(events.map((event) => event.action)).toEqual([
          'workflow_schedule.update', 'workflow_schedule.update', 'workflow_schedule.update', 'workflow_schedule.delete',
        ]);
        for (const event of events) expect(event).toMatchObject({ actorId: world.users.wfAdmin._id, user: world.users.alice._id });
      });

      it('keeps it from a workflow administrator of another client', async () => {
        const created = await aliceCreates();
        const adminB = world.serviceFor(world.users.adminB, world.clientB);
        expect((await adminB.getWorkflowSchedules({ page: 1, limit: 50 })).schedules.map((s: any) => s.id)).not.toContain(created.id);
        await expect(adminB.getWorkflowSchedule(created.id)).rejects.toThrow(NOT_FOUND);
        await expect(adminB.updateWorkflowSchedule(created.id, { name: 'x' } as any)).rejects.toThrow(NOT_FOUND);
        expect((await adminB.stopSchedule(created.id)).success).toBe(false);
        expect((await adminB.deleteWorkflowSchedule(created.id)).success).toBe(false);
        expect(await storedOnly()).toHaveLength(1);
      });

      it('lists the owner\'s own schedules in their current client only', async () => {
        const created = await aliceCreates();
        await world.serviceFor(world.users.bob).createWorkflowSchedule({
          name: 'Bob', workflow: { id: 'team.Report' }, schedule: { cron: '0 9 * * 1' },
        } as any);
        const mine = await world.serviceFor(world.users.alice).getMyWorkflowSchedules({ page: 1, limit: 10 });
        expect(mine.schedules.map((s: any) => s.id)).toEqual([created.id]);
        expect(mine.pagination).toEqual({ page: 1, pages: 1, limit: 10, total: 1 });
        expect(await world.serviceFor(world.users.alice).getMyWorkflowSchedule(created.id)).toMatchObject({ id: created.id, isMine: true });

        // The same person acting in another client has none there.
        world.users.alice.memberships.push({ ...world.users.alice.memberships[0], clientId: world.clientB._id });
        const elsewhere = world.serviceFor(world.users.alice, world.clientB);
        expect((await elsewhere.getMyWorkflowSchedules()).schedules).toEqual([]);
        expect(await elsewhere.getMyWorkflowSchedule(created.id)).toBeNull();
      });

      it('lets the owner change it within the rules, stop it after losing the right to schedule, but not start it again', async () => {
        const created = await aliceCreates();
        const alice = world.serviceFor(world.users.alice);
        const updated = await alice.updateWorkflowSchedule(created.id, {
          name: 'Monday report', properties: { audience: 'team' }, schedule: { cron: '0 10 * * 1' },
        } as any);
        expect(updated).toMatchObject({ name: 'Monday report', secretNames: [], properties: { audience: 'team' } });
        expect(updated.schedule).toMatchObject({ cron: '0 10 * * 1', timezone: 'Europe/London' });
        await expect(alice.updateWorkflowSchedule(created.id, { properties: { token: { $secret: 'nope' } } } as any)).rejects.toThrow(/nope/);

        // She loses the role the workflow is locked to. Each request resolves
        // its caller afresh, so the next requests see that.
        world.users.alice.memberships[0].roles = ['USER'];
        const later = () => world.serviceFor(world.users.alice);
        expect((await later().stopSchedule(created.id)).success).toBe(true);
        const restart = await later().startSchedule(created.id);
        expect(restart.success).toBe(false);
        expect(restart.message).toMatch(/not permitted|not registered/);
        expect((await storedOnly())[0].schedule.enabled).toBe(false);
        // She still sees it, and may still delete it.
        expect((await later().getMyWorkflowSchedules()).schedules.map((s: any) => s.id)).toEqual([created.id]);
        expect((await later().deleteWorkflowSchedule(created.id)).success).toBe(true);
      });
    });

    describe('limits for people who are not workflow administrators', () => {
      it('applies the defaults: at most 10 schedules, 15 minutes apart, one run at a time', async () => {
        await expect(aliceCreates({ schedule: { cron: '*/5 * * * *' } })).rejects.toThrow(/5 minute\(s\) apart; this client allows at least 15/);
        await expect(aliceCreates({ maxConcurrent: 2 })).rejects.toThrow(/At most 1 run/);
        const created = await aliceCreates({ schedule: { cron: '*/15 * * * *' } });
        expect(created.maxConcurrent).toBe(1);
        await expect(world.serviceFor(world.users.alice).updateWorkflowSchedule(created.id, { schedule: { cron: '*/10 * * * *' } } as any))
          .rejects.toThrow(/10 minute\(s\) apart/);
        for (let index = 1; index < 10; index += 1) await aliceCreates({ name: `Report ${index}` });
        await expect(aliceCreates({ name: 'One too many' })).rejects.toThrow(/You have 10 schedule\(s\) in this client; the limit is 10/);
        // A deleted schedule no longer counts.
        await world.serviceFor(world.users.alice).deleteWorkflowSchedule(created.id);
        await expect(aliceCreates({ name: 'Replacement' })).resolves.toMatchObject({ name: 'Replacement' });
      });

      it('reads the limits from the client setting workflow.schedules.limits', async () => {
        world.clientA.settings.push({ name: SCHEDULE_LIMITS_SETTING_NAME, data: { maxSchedulesPerUser: 1, minIntervalMinutes: 5, maxConcurrent: 3 } });
        const created = await aliceCreates({ schedule: { cron: '*/5 * * * *' }, maxConcurrent: 3 });
        expect(created.maxConcurrent).toBe(3);
        await expect(aliceCreates({ name: 'Second' })).rejects.toThrow(/the limit is 1/);
        // Another user has a limit of their own.
        await expect(world.serviceFor(world.users.bob).createWorkflowSchedule({
          name: 'Bob', workflow: { id: 'team.Report' }, schedule: { cron: '0 9 * * 1' },
        } as any)).resolves.toMatchObject({ ownerId: world.users.bob._id });
      });

      it('applies the owner\'s limits when a workflow administrator changes the schedule', async () => {
        const created = await aliceCreates();
        await expect(world.serviceFor(world.users.wfAdmin).updateWorkflowSchedule(created.id, { schedule: { cron: '* * * * *' } } as any))
          .rejects.toThrow(/1 minute\(s\) apart/);
      });
    });

    describe('platform schedules, as before', () => {
      it('lets a workflow administrator change, stop, start and delete a schedule file', async () => {
        const admin = world.serviceFor(world.users.wfAdmin);
        const updated = await admin.updateWorkflowSchedule('nightly-report', { name: 'Nightly report v2' } as any);
        expect(updated).toMatchObject({ id: 'nightly-report', name: 'Nightly report v2', kind: 'PLATFORM', source: 'FILE' });
        expect(world.files.files.get('nightly-report')).toMatchObject({ name: 'Nightly report v2' });
        expect((await admin.stopSchedule('nightly-report')).success).toBe(true);
        expect(world.scheduler.getSchedule('nightly-report')?.task).toBeNull();
        expect((await admin.startSchedule('nightly-report')).success).toBe(true);
        expect(isLive(world.scheduler.getSchedule('nightly-report')?.task)).toBe(true);
        expect((await admin.deleteWorkflowSchedule('nightly-report')).success).toBe(true);
        expect(world.files.files.has('nightly-report')).toBe(false);
        expect(await harness.all()).toEqual([]);
      });

      it('refuses everyone else, as the resolver gate did', async () => {
        // Alice may see the platform schedule (she may view its workflow), so she is told she may not change it.
        await expect(world.serviceFor(world.users.alice).updateWorkflowSchedule('nightly-report', { name: 'x' } as any))
          .rejects.toBeInstanceOf(InsufficientPermissions);
        expect((await world.serviceFor(world.users.operator).stopSchedule('nightly-report')).success).toBe(false);
        // Carol may not view the workflow, so for her it does not exist.
        await expect(world.serviceFor(world.users.carol).updateWorkflowSchedule('nightly-report', { name: 'x' } as any)).rejects.toThrow(NOT_FOUND);
        expect((await world.serviceFor(world.users.alice).deleteWorkflowSchedule('nightly-report')).success).toBe(false);
        expect((await world.serviceFor(world.users.alice).reloadSchedules()).success).toBe(false);
        expect(world.files.files.get('nightly-report')).toMatchObject({ name: 'Nightly report' });
        expect(isLive(world.scheduler.getSchedule('nightly-report')?.task)).toBe(true);
      });
    });

    describe('listing by workflow', () => {
      it('lists an unpinned schedule under the version it would run, and a pinned one under its own', async () => {
        const unpinned = await aliceCreates();
        const pinned = await aliceCreates({ name: 'Pinned', workflow: { id: 'team.Report@1.0.0' } });
        const alice = world.serviceFor(world.users.alice);
        const idsFor = async (workflowId: string) => (await alice.getWorkflowSchedulesForWorkflowId(workflowId)).map((s: any) => s.id).sort();
        expect(await idsFor('team.Report@1.1.0')).toEqual([unpinned.id]);
        expect(await idsFor('team.Report@1.0.0')).toEqual(['nightly-report', pinned.id].sort());
      });
    });
  });
}
