import {
  Controller,
  MessageEvent,
  Param,
  ParseUUIDPipe,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { Observable } from 'rxjs';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ConversationAccessGuard } from './guards/conversation-access.guard';
import { RealtimeService } from './realtime.service';

@ApiTags('Realtime')
@UseGuards(JwtAuthGuard, RolesGuard)
@SkipThrottle()
@ApiBearerAuth()
@ApiCookieAuth()
@Controller('realtime')
export class RealtimeController {
  constructor(private readonly realtimeService: RealtimeService) {}

  @Sse('conversations/:id/stream')
  @UseGuards(ConversationAccessGuard)
  @ApiOperation({ summary: 'Subscribe to live SSE updates for a conversation thread' })
  streamConversation(
    @Param('id', ParseUUIDPipe) id: string,
  ): Observable<MessageEvent> {
    return this.realtimeService.getConversationStream(id);
  }

  @Sse('tickets/stream')
  @Roles(Role.AGENT, Role.ADMIN)
  @ApiOperation({ summary: 'Subscribe to live SSE updates for support ticket queue (Agents/Admins)' })
  streamTickets(): Observable<MessageEvent> {
    return this.realtimeService.getTicketStream();
  }
}
