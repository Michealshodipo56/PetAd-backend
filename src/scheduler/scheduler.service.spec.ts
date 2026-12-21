import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import type { AuthService } from '../auth/auth.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { DataExportService } from '../users/data-export/data-export.service';
import { SchedulerService } from './scheduler.service';

describe('scheduled maintenance', () => {
  const cleanupExpiredSessions = jest.fn();
  const resetDelete = jest.fn();
  const verifyDelete = jest.fn();
  const transaction = jest.fn((ops: Array<Promise<unknown>>) =>
    Promise.all(ops),
  );
  const cleanupExpiredExports = jest.fn();

  function service() {
    return new SchedulerService(
      new ConfigService({
        NODE_ENV: 'test',
        REDIS_URL: 'redis://example.test',
        ENABLE_SCHEDULED_EXPORT_RETENTION: 'true',
      }),
      { cleanupExpiredSessions } as unknown as AuthService,
      {
        passwordResetToken: { deleteMany: resetDelete },
        emailVerificationToken: { deleteMany: verifyDelete },
        $transaction: transaction,
      } as unknown as PrismaService,
      { cleanupExpiredExports } as unknown as DataExportService,
    );
  }

  beforeEach(() => jest.clearAllMocks());

  it('does not connect to Redis during tests unless enabled', async () => {
    const scheduler = service();
    await scheduler.onApplicationBootstrap();
    expect(await scheduler.status()).toEqual({
      enabled: false,
      jobs: [
        { name: 'session-and-token-cleanup', enabled: false, lastRun: null },
        { name: 'export-retention', enabled: false, lastRun: null },
      ],
    });
  });

  it('cleans sessions and expired auth tokens only', async () => {
    cleanupExpiredSessions.mockResolvedValue({ count: 2 });
    resetDelete.mockResolvedValue({ count: 3 });
    verifyDelete.mockResolvedValue({ count: 4 });
    await service().run({ name: 'session-and-token-cleanup' } as Job);
    const expiryFilter = {
      where: { expiresAt: { lte: expect.any(Date) as Date } },
    };
    expect(resetDelete).toHaveBeenCalledWith(expiryFilter);
    expect(verifyDelete).toHaveBeenCalledWith(expiryFilter);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(cleanupExpiredExports).not.toHaveBeenCalled();
  });

  it('runs export retention through the existing cleanup service', async () => {
    cleanupExpiredExports.mockResolvedValue(2);
    await service().run({ name: 'export-retention' } as Job);
    expect(cleanupExpiredExports).toHaveBeenCalledTimes(1);
    expect(cleanupExpiredSessions).not.toHaveBeenCalled();
  });

  it('rejects unknown jobs and lets handler errors reach BullMQ', async () => {
    const scheduler = service();
    await expect(scheduler.run({ name: 'unknown' } as Job)).rejects.toThrow(
      'Unknown scheduled maintenance task',
    );
    cleanupExpiredExports.mockRejectedValue(new Error('operation failed'));
    await expect(
      scheduler.run({ name: 'export-retention' } as Job),
    ).rejects.toThrow('operation failed');
  });
});
