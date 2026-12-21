import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job, Queue, Worker } from 'bullmq';
import { AuthService } from '../auth/auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { DataExportService } from '../users/data-export/data-export.service';
import { getQueuePrefix } from '../jobs/queues/queue.config';

export const SCHEDULER_QUEUE = 'scheduled-maintenance';
export const SCHEDULES = {
  'session-and-token-cleanup': { pattern: '0 0 * * *' },
  'export-retention': { pattern: '20 0 * * *' },
} as const;

type ScheduledTask = keyof typeof SCHEDULES;
type LastRun = {
  lastRun: string;
  durationMs: number;
  result: 'succeeded' | 'failed';
  processed: number | null;
};

@Injectable()
export class SchedulerService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(SchedulerService.name);
  private queue?: Queue;
  private worker?: Worker;

  constructor(
    private readonly config: ConfigService,
    private readonly auth: AuthService,
    private readonly prisma: PrismaService,
    private readonly exports: DataExportService,
  ) {}

  private exportRetentionEnabled(): boolean {
    return (
      this.config.get<string>('ENABLE_SCHEDULED_EXPORT_RETENTION') === 'true'
    );
  }

  async onApplicationBootstrap(): Promise<void> {
    const url = this.config.get<string>('REDIS_URL');
    const enabled = this.config.get<string>('ENABLE_SCHEDULER');
    if (
      !url ||
      enabled === 'false' ||
      (this.config.get<string>('NODE_ENV') === 'test' && enabled !== 'true')
    ) {
      return;
    }

    const prefix = getQueuePrefix(this.config);
    const queue = new Queue(SCHEDULER_QUEUE, {
      prefix,
      connection: { url, maxRetriesPerRequest: 1, enableOfflineQueue: false },
    });
    this.queue = queue;
    queue.on('error', (error: Error) => this.logger.error(error.message));

    // Stable scheduler IDs and BullMQ's atomic upsert make registration safe
    // when several app instances boot at once. Workers share a queue and its
    // Redis-backed job locks; the handlers below are safe to retry after stalls.
    await queue.waitUntilReady();
    for (const [name, repeat] of Object.entries(SCHEDULES)) {
      if (name === 'export-retention' && !this.exportRetentionEnabled()) {
        await queue.removeJobScheduler(name);
        continue;
      }
      await queue.upsertJobScheduler(
        name,
        { ...repeat, tz: 'UTC' },
        { name, opts: { removeOnComplete: 50, removeOnFail: 50 } },
      );
    }

    if (this.config.get<string>('ROLE') !== 'api') {
      this.worker = new Worker(SCHEDULER_QUEUE, (job) => this.run(job), {
        prefix,
        connection: { url, maxRetriesPerRequest: null },
      });
      this.worker.on('error', (error: Error) =>
        this.logger.error(error.message),
      );
    }
  }

  async onApplicationShutdown(): Promise<void> {
    try {
      await this.worker?.close();
    } finally {
      await this.queue?.close();
    }
  }

  async status() {
    const queue = this.queue;
    return {
      enabled: Boolean(queue),
      jobs: await Promise.all(
        Object.keys(SCHEDULES).map(async (name) => {
          const last = queue
            ? await (await queue.client).get(queue.toKey(`last-run:${name}`))
            : null;
          return {
            name,
            enabled:
              Boolean(queue) &&
              (name !== 'export-retention' || this.exportRetentionEnabled()),
            lastRun: last ? (JSON.parse(last) as LastRun) : null,
          };
        }),
      ),
    };
  }

  async run(job: Job): Promise<void> {
    const name = job.name as ScheduledTask;
    if (!Object.hasOwn(SCHEDULES, name)) {
      throw new Error('Unknown scheduled maintenance task');
    }

    const started = Date.now();
    let result: LastRun['result'] = 'failed';
    let processed: number | null = null;
    try {
      if (name === 'export-retention') {
        if (!this.exportRetentionEnabled()) {
          throw new Error('Scheduled export retention is disabled');
        }
        processed = await this.exports.cleanupExpiredExports();
      } else {
        const now = new Date();
        const sessions = await this.auth.cleanupExpiredSessions();
        const [passwordResets, emailVerifications] =
          await this.prisma.$transaction([
            this.prisma.passwordResetToken.deleteMany({
              where: { expiresAt: { lte: now } },
            }),
            this.prisma.emailVerificationToken.deleteMany({
              where: { expiresAt: { lte: now } },
            }),
          ]);
        processed =
          sessions.count + passwordResets.count + emailVerifications.count;
      }
      result = 'succeeded';
    } finally {
      const queue = this.queue;
      if (queue) {
        const lastRun: LastRun = {
          lastRun: new Date(started).toISOString(),
          durationMs: Date.now() - started,
          result,
          processed,
        };
        await (
          await queue.client
        ).set(queue.toKey(`last-run:${name}`), JSON.stringify(lastRun));
      }
    }
  }
}
