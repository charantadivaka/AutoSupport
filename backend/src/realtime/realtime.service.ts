import { Injectable, MessageEvent, OnModuleDestroy } from '@nestjs/common';
import { Observable, Subject, interval, merge } from 'rxjs';
import { filter, map } from 'rxjs/operators';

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

const HEARTBEAT_INTERVAL_MS = 25000;

@Injectable()
export class RealtimeService implements OnModuleDestroy {
  private readonly conversationEvents$ = new Subject<ConversationStreamPayload>();
  private readonly ticketEvents$ = new Subject<TicketStreamPayload>();

  onModuleDestroy(): void {
    this.conversationEvents$.complete();
    this.ticketEvents$.complete();
  }

  emitConversationUpdate(
    conversationId: string,
    payload: Omit<ConversationStreamPayload, 'event' | 'conversationId' | 'timestamp'> = {},
  ): void {
    this.conversationEvents$.next({
      event: 'conversation.updated',
      conversationId,
      ...payload,
      timestamp: new Date().toISOString(),
    });
  }

  emitTicketUpdate(
    event: 'ticket.created' | 'ticket.updated',
    ticketId: string,
    payload: Omit<TicketStreamPayload, 'event' | 'ticketId' | 'timestamp'> = {},
  ): void {
    this.ticketEvents$.next({
      event,
      ticketId,
      ...payload,
      timestamp: new Date().toISOString(),
    });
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
