import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  Injectable,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { isUUID } from 'class-validator';
import { ConversationsService } from '../../conversations/conversations.service';

@Injectable()
export class ConversationAccessGuard implements CanActivate {
  constructor(private readonly conversationsService: ConversationsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{
      params?: { id?: string };
      user?: { id: string; role: Role };
    }>();

    const conversationId = req.params?.id;
    const user = req.user;
    if (!conversationId || !user) {
      return false;
    }

    if (!isUUID(conversationId)) {
      throw new BadRequestException('Validation failed (uuid is expected)');
    }

    await this.conversationsService.findOne(conversationId, user.id, user.role);
    return true;
  }
}
