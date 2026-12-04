import { Test, TestingModule } from '@nestjs/testing';
import { HealthController } from './health.controller';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../common/redis/redis.service';

describe('HealthController', () => {
  let controller: HealthController;
  let pingMock: jest.Mock;

  beforeEach(async () => {
    pingMock = jest.fn().mockResolvedValue({
      status: 'healthy',
      redis: 'connected',
      latencyMs: 2,
    });

    const module: TestingModule = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        {
          provide: PrismaService,
          useValue: {
            isHealthy: jest.fn().mockResolvedValue({ status: 'healthy', database: 'connected' }),
          },
        },
        {
          provide: RedisService,
          useValue: {
            ping: pingMock,
          },
        },
      ],
    }).compile();

    controller = module.get<HealthController>(HealthController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('should return ok status when database and redis are connected', async () => {
    const result = await controller.getHealth();
    expect(result.service).toBe('ai-customer-support-backend');
    expect(result.status).toBe('ok');
    expect(result.database.database).toBe('connected');
    expect(result.redis).toEqual({
      status: 'healthy',
      redis: 'connected',
      latencyMs: 2,
    });
  });

  it('should report degraded overall status when redis is degraded', async () => {
    pingMock.mockResolvedValueOnce({
      status: 'degraded',
      redis: 'disconnected',
      details: 'Connection refused',
    });

    const result = await controller.getHealth();
    expect(result.status).toBe('degraded');
    expect(result.redis.redis).toBe('disconnected');
  });
});
