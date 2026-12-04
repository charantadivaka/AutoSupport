import { RealtimeService } from './realtime.service';

describe('RealtimeService', () => {
  let service: RealtimeService;

  beforeEach(() => {
    service = new RealtimeService();
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  it('isolates conversation SSE events by conversationId', () => {
    const received: unknown[] = [];
    const sub = service.getConversationStream('conv-1', false).subscribe((ev) => {
      received.push(ev);
    });

    service.emitConversationUpdate('conv-other', { reason: 'ai_reply' });
    service.emitConversationUpdate('conv-1', { reason: 'agent_reply', status: 'ACTIVE' });

    sub.unsubscribe();

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(
      expect.objectContaining({
        type: 'conversation.updated',
        data: expect.objectContaining({
          conversationId: 'conv-1',
          reason: 'agent_reply',
          status: 'ACTIVE',
        }),
      }),
    );
  });

  it('emits ticket.created and ticket.updated events on ticket stream', () => {
    const received: unknown[] = [];
    const sub = service.getTicketStream(false).subscribe((ev) => {
      received.push(ev);
    });

    service.emitTicketUpdate('ticket.created', 'ticket-1', {
      conversationId: 'conv-1',
      status: 'OPEN',
      reason: 'created',
    });
    service.emitTicketUpdate('ticket.updated', 'ticket-1', {
      conversationId: 'conv-1',
      status: 'RESOLVED',
      reason: 'resolved',
    });

    sub.unsubscribe();

    expect(received).toHaveLength(2);
    expect((received[0] as { type: string }).type).toBe('ticket.created');
    expect((received[1] as { type: string }).type).toBe('ticket.updated');
  });
});
