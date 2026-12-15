import { EventEmitter } from 'events';
import { RedisService } from '../common/redis/redis.service';
import { RealtimeService } from './realtime.service';

describe('RealtimeService', () => {
  let service: RealtimeService;

  beforeEach(() => {
    service = new RealtimeService();
  });

  afterEach(async () => {
    await service.onModuleDestroy();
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

  it('propagates conversation and ticket events across instances via Redis Pub/Sub without duplicating self-events', async () => {
    const channelSubscribers = new Map<string, Set<EventEmitter>>();

    const createRedisMock = (): RedisService => {
      const subscriber = new EventEmitter() as EventEmitter & {
        status: string;
        connect: jest.Mock;
        subscribe: jest.Mock;
        unsubscribe: jest.Mock;
        quit: jest.Mock;
        disconnect: jest.Mock;
      };
      subscriber.status = 'wait';
      subscriber.connect = jest.fn(async () => {
        subscriber.status = 'ready';
        subscriber.emit('ready');
      });
      subscriber.subscribe = jest.fn(async (...channels: string[]) => {
        for (const ch of channels) {
          if (!channelSubscribers.has(ch)) {
            channelSubscribers.set(ch, new Set());
          }
          channelSubscribers.get(ch)!.add(subscriber);
        }
        return channels.length;
      });
      subscriber.unsubscribe = jest.fn(async (...channels: string[]) => {
        for (const ch of channels) {
          channelSubscribers.get(ch)?.delete(subscriber);
        }
        return 0;
      });
      subscriber.quit = jest.fn(async () => {
        subscriber.status = 'end';
        return 'OK';
      });
      subscriber.disconnect = jest.fn(() => {
        subscriber.status = 'end';
      });

      const pubClient = {
        publish: jest.fn(async (channel: string, raw: string) => {
          const subs = channelSubscribers.get(channel);
          if (subs) {
            for (const target of subs) {
              target.emit('message', channel, raw);
            }
          }
          return subs?.size ?? 0;
        }),
      };

      return {
        getClient: () => pubClient,
        createSubscriberClient: () => subscriber,
      } as unknown as RedisService;
    };

    const instanceA = new RealtimeService(createRedisMock());
    const instanceB = new RealtimeService(createRedisMock());
    await instanceA.onModuleInit();
    await instanceB.onModuleInit();
    await new Promise((resolve) => setImmediate(resolve));

    const convA: unknown[] = [];
    const convB: unknown[] = [];
    const ticketB: unknown[] = [];

    const subA = instanceA.getConversationStream('conv-shared', false).subscribe((ev) => {
      convA.push(ev);
    });
    const subB = instanceB.getConversationStream('conv-shared', false).subscribe((ev) => {
      convB.push(ev);
    });
    const subTicketB = instanceB.getTicketStream(false).subscribe((ev) => {
      ticketB.push(ev);
    });

    instanceA.emitConversationUpdate('conv-shared', {
      status: 'ACTIVE',
      reason: 'agent_reply',
    });
    instanceA.emitTicketUpdate('ticket.created', 'ticket-42', {
      conversationId: 'conv-shared',
      status: 'OPEN',
      reason: 'created',
    });

    expect(convA).toHaveLength(1);
    expect(convB).toHaveLength(1);
    expect(ticketB).toHaveLength(1);
    expect((convB[0] as { data: { reason: string } }).data.reason).toBe('agent_reply');
    expect((ticketB[0] as { data: { ticketId: string } }).data.ticketId).toBe('ticket-42');

    subA.unsubscribe();
    subB.unsubscribe();
    subTicketB.unsubscribe();
    await instanceA.onModuleDestroy();
    await instanceB.onModuleDestroy();
  });
});
