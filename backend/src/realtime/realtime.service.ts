import {
  Injectable,
  Logger,
  MessageEvent,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import type Redis from 'ioredis';
import { Observable, Subject, interval, merge } from 'rxjs';
import { filter, map } from 'rxjs/operators';
import { RedisService } from '../common/redis/redis.service';

export interface ConversationStreamPayload {
  event: 'conversation.updated';
  conversationId: string;
  status?: string;
  reason?: 'customer_message' | 'ai_reply' | 'agent_joined' | 'agent_reply' | 'escalated' | 'resolved' | 'reopened' | 'guardrail_blocked';
  timestamp: string;
}

export interface TicketStreamPayload {
  event: 'ticket.created' | 'ticket.updated';
  ticketId: string;
  conversationId?: string | null;
  status?: string;
  reason?: 'created' | 'claimed' | 'replied' | 'resolved' | 'updated' | 'customer_message';
  timestamp: string;
}

interface PubSubEnvelope<T> {
  origin: string;
  payload: T;
}

const HEARTBEAT_INTERVAL_MS = 25000;
const CONVERSATION_PUBSUB_CHANNEL = 'autosupport:realtime:conversations';
const TICKET_PUBSUB_CHANNEL = 'autosupport:realtime:tickets';

@Injectable()
export class RealtimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RealtimeService.name);
  private readonly instanceId = randomUUID();
  private readonly conversationEvents$ = new Subject<ConversationStreamPayload>();
  private readonly ticketEvents$ = new Subject<TicketStreamPayload>();
  private subscriber: Redis | null = null;

  constructor(@Optional() private readonly redisService?: RedisService) {}

  async onModuleInit(): Promise<void> {
    const sub = this.redisService?.createSubscriberClient() ?? null;
    if (!sub) {
      return;
    }

    this.subscriber = sub;
    sub.on('message', (channel, raw) => this.handlePubSubMessage(channel, raw));
    sub.on('ready', () => {
      void sub
        .subscribe(CONVERSATION_PUBSUB_CHANNEL, TICKET_PUBSUB_CHANNEL)
        .then(() => {
          this.logger.log('Subscribed to Redis Pub/Sub realtime channels');
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.warn(`Failed to subscribe to Redis Pub/Sub channels: ${message}`);
        });
    });

    try {
      if (sub.status === 'wait') {
        await sub.connect();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Initial Redis Pub/Sub subscriber connect failed (${message}); SSE running in local-process mode until Redis reconnects`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.subscriber) {
      try {
        if (this.subscriber.status === 'ready') {
          await this.subscriber.unsubscribe(
            CONVERSATION_PUBSUB_CHANNEL,
            TICKET_PUBSUB_CHANNEL,
          );
          await this.subscriber.quit();
        } else {
          this.subscriber.disconnect();
        }
      } catch {
        this.subscriber.disconnect();
      } finally {
        this.subscriber = null;
      }
    }

    this.conversationEvents$.complete();
    this.ticketEvents$.complete();
  }

  private handlePubSubMessage(channel: string, raw: string): void {
    try {
      if (channel === CONVERSATION_PUBSUB_CHANNEL) {
        const parsed = JSON.parse(raw) as PubSubEnvelope<ConversationStreamPayload>;
        if (!parsed?.payload || parsed.origin === this.instanceId) {
          return;
        }
        this.conversationEvents$.next(parsed.payload);
      } else if (channel === TICKET_PUBSUB_CHANNEL) {
        const parsed = JSON.parse(raw) as PubSubEnvelope<TicketStreamPayload>;
        if (!parsed?.payload || parsed.origin === this.instanceId) {
          return;
        }
        this.ticketEvents$.next(parsed.payload);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to parse Redis Pub/Sub realtime payload: ${message}`);
    }
  }

  private publishEvent<T>(channel: string, payload: T): void {
    const client = this.redisService?.getClient() ?? null;
    if (!client) {
      return;
    }

    const envelope: PubSubEnvelope<T> = {
      origin: this.instanceId,
      payload,
    };

    void client.publish(channel, JSON.stringify(envelope)).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to publish realtime event to Redis (${channel}): ${message}`);
    });
  }

  emitConversationUpdate(
    conversationId: string,
    payload: Omit<ConversationStreamPayload, 'event' | 'conversationId' | 'timestamp'> = {},
  ): void {
    const fullPayload: ConversationStreamPayload = {
      event: 'conversation.updated',
      conversationId,
      ...payload,
      timestamp: new Date().toISOString(),
    };
    this.conversationEvents$.next(fullPayload);
    this.publishEvent(CONVERSATION_PUBSUB_CHANNEL, fullPayload);
  }

  emitTicketUpdate(
    event: 'ticket.created' | 'ticket.updated',
    ticketId: string,
    payload: Omit<TicketStreamPayload, 'event' | 'ticketId' | 'timestamp'> = {},
  ): void {
    const fullPayload: TicketStreamPayload = {
      event,
      ticketId,
      ...payload,
      timestamp: new Date().toISOString(),
    };
    this.ticketEvents$.next(fullPayload);
    this.publishEvent(TICKET_PUBSUB_CHANNEL, fullPayload);
  }

  getConversationStream(
    conversationId: string,
    includeHeartbeat = true,
  ): Observable<MessageEvent> {
    const updates$ = this.conversationEvents$.pipe(
      filter((ev) => ev.conversationId === conversationId),
      map(
        (ev): MessageEvent => ({
          type: ev.event,
          data: ev,
        }),
      ),
    );

    if (!includeHeartbeat) {
      return updates$;
    }

    const heartbeat$ = interval(HEARTBEAT_INTERVAL_MS).pipe(
      map(
        (): MessageEvent => ({
          type: 'keepalive',
          data: { ts: Date.now() },
        }),
      ),
    );

    return merge(updates$, heartbeat$);
  }

  getTicketStream(includeHeartbeat = true): Observable<MessageEvent> {
    const updates$ = this.ticketEvents$.pipe(
      map(
        (ev): MessageEvent => ({
          type: ev.event,
          data: ev,
        }),
      ),
    );

    if (!includeHeartbeat) {
      return updates$;
    }

    const heartbeat$ = interval(HEARTBEAT_INTERVAL_MS).pipe(
      map(
        (): MessageEvent => ({
          type: 'keepalive',
          data: { ts: Date.now() },
        }),
      ),
    );

    return merge(updates$, heartbeat$);
  }
}
