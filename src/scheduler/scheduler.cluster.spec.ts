import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import type { AuthService } from '../auth/auth.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { DataExportService } from '../users/data-export/data-export.service';
import { SCHEDULER_QUEUE, SchedulerService } from './scheduler.service';

const url = process.env.SCHEDULER_TEST_REDIS_URL;
const cluster = url ? describe : describe.skip;

cluster('scheduler with three replicas on Redis', () => {
  it('registers one schedule, executes each tick once and shares status', async () => {
    const nodeEnv = `scheduler-test-${randomUUID()}`;
    const prefix = `petad:${nodeEnv}`;
    const executions = jest.fn().mockResolvedValue({ count: 1 });
    const createReplica = () =>
      new SchedulerService(
        new ConfigService({
          nodeEnv,
          NODE_ENV: 'test',
          ENABLE_SCHEDULER: 'true',
          REDIS_URL: url,
        }),
        { cleanupExpiredSessions: executions } as unknown as AuthService,
        {
          passwordResetToken: {
            deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
          },
          emailVerificationToken: {
            deleteMany: jest.fn().mockResolvedValue({ count: 3 }),
          },
          $transaction: (operations: Array<Promise<unknown>>) =>
            Promise.all(operations),
        } as unknown as PrismaService,
        {} as DataExportService,
      );

    const replicas = [createReplica(), createReplica(), createReplica()];
    const admin = new Queue(SCHEDULER_QUEUE, { prefix, connection: { url } });
    const name = 'session-and-token-cleanup';
    try {
      await Promise.all(
        replicas.map((replica) => replica.onApplicationBootstrap()),
      );
      expect(await admin.getJobSchedulersCount()).toBe(1);
      await admin.upsertJobScheduler(name, { every: 1500, limit: 3 }, { name });

      const deadline = Date.now() + 8000;
      while ((await admin.getJobCounts('completed')).completed < 3) {
        if (Date.now() >= deadline)
          throw new Error('Scheduled jobs did not finish');
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
      }
      expect(executions).toHaveBeenCalledTimes(3);
      const status = await replicas[2].status();
      expect(
        status.jobs.find((job) => job.name === name)?.lastRun,
      ).toMatchObject({
        processed: 6,
        result: 'succeeded',
        durationMs: expect.any(Number) as number,
      });
    } finally {
      await Promise.all(
        replicas.map((replica) => replica.onApplicationShutdown()),
      );
      await admin.obliterate({ force: true });
      const client = await admin.client;
      await client.del(admin.toKey(`last-run:${name}`));
      await admin.close();
    }
  }, 12000);
});
