import { Global, Module } from '@nestjs/common';
import { ConversationsModule } from '../conversations/conversations.module';
import { ConversationAccessGuard } from './guards/conversation-access.guard';
import { RealtimeController } from './realtime.controller';
import { RealtimeService } from './realtime.service';

@Global()
@Module({
  imports: [ConversationsModule],
  controllers: [RealtimeController],
  providers: [RealtimeService, ConversationAccessGuard],
  exports: [RealtimeService],
})
export class RealtimeModule {}
