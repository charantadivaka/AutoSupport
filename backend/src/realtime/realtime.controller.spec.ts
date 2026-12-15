import { BadRequestException, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Role } from '@prisma/client';
import { ConversationsService } from '../conversations/conversations.service';
import { ConversationAccessGuard } from './guards/conversation-access.guard';
import { RealtimeController } from './realtime.controller';
import { RealtimeService } from './realtime.service';

describe('RealtimeController & ConversationAccessGuard', () => {
  let controller: RealtimeController;
  let guard: ConversationAccessGuard;
  let conversationsService: { findOne: jest.Mock };
  let realtimeService: RealtimeService;

  beforeEach(async () => {
    conversationsService = {
      findOne: jest.fn(),
    };
    realtimeService = new RealtimeService();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [RealtimeController],
      providers: [
        ConversationAccessGuard,
        { provide: RealtimeService, useValue: realtimeService },
        { provide: ConversationsService, useValue: conversationsService },
      ],
    }).compile();

    controller = module.get<RealtimeController>(RealtimeController);
    guard = module.get<ConversationAccessGuard>(ConversationAccessGuard);
  });

  afterEach(() => {
    realtimeService.onModuleDestroy();
  });

  it('rejects invalid UUID params with 400 BadRequestException before querying Prisma', async () => {
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({
          params: { id: 'not-a-uuid' },
          user: { id: 'cust-a', role: Role.CUSTOMER },
        }),
      }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(ctx)).rejects.toThrow(BadRequestException);
    expect(conversationsService.findOne).not.toHaveBeenCalled();
  });

  it('rejects another customer in ConversationAccessGuard before opening SSE stream', async () => {
    conversationsService.findOne.mockRejectedValueOnce(new ForbiddenException('Access denied'));
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({
          params: { id: '00000000-0000-4000-8000-000000000001' },
          user: { id: 'cust-b', role: Role.CUSTOMER },
        }),
      }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });

  it('returns an Observable stream for authorized conversation participants', () => {
    const stream = controller.streamConversation('conv-1');

    const events: unknown[] = [];
    const sub = stream.subscribe((ev) => events.push(ev));
    realtimeService.emitConversationUpdate('conv-1', { reason: 'agent_reply' });
    sub.unsubscribe();

    expect(events).toHaveLength(1);
  });
});
