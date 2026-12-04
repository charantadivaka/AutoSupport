import { Controller, Get, Optional } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService, RedisHealthStatus } from '../common/redis/redis.service';

@ApiTags('Health')
@SkipThrottle()
@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'System health, database, and Redis connectivity check' })
  @ApiResponse({ status: 200, description: 'Service health status' })
  async getHealth() {
    const [dbStatus, redisStatus]: [
      Awaited<ReturnType<PrismaService['isHealthy']>>,
      RedisHealthStatus,
    ] = await Promise.all([
      this.prisma.isHealthy(),
      this.redisService
        ? this.redisService.ping()
        : Promise.resolve<RedisHealthStatus>({
            status: 'disabled',
            redis: 'not_configured',
          }),
    ]);

    const overallStatus =
      dbStatus.database === 'connected' && redisStatus.status !== 'degraded'
        ? 'ok'
        : 'degraded';

    return {
      service: 'ai-customer-support-backend',
      status: overallStatus,
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      database: dbStatus,
      redis: redisStatus,
      version: '1.0.0',
      environment: process.env.NODE_ENV || 'development',
    };
  }
}
