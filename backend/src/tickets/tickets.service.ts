import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Logger,
  Optional,
} from '@nestjs/common';
import {
  ConversationStatus,
  MessageSender,
  Role,
  TicketPriority,
  TicketStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AiService } from '../ai/ai.service';
import { RealtimeService } from '../realtime/realtime.service';
import { CreateTicketDto } from './dto/create-ticket.dto';
import { UpdateTicketDto } from './dto/update-ticket.dto';
import {
  PaginationQueryDto,
  buildPaginatedResponse,
  normalizePagination,
} from '../common/dto/pagination-query.dto';

const ACTIVE_TICKET_STATUSES: TicketStatus[] = [
  TicketStatus.OPEN,
  TicketStatus.IN_PROGRESS,
  TicketStatus.WAITING_FOR_CUSTOMER,
];

const TICKET_SUMMARY_INCLUDE = {
  customer: { select: { id: true, name: true, email: true } },
  assignedAgent: { select: { id: true, name: true, email: true } },
};

const TICKET_DETAIL_INCLUDE = {
  customer: { select: { id: true, name: true, email: true } },
  assignedAgent: { select: { id: true, name: true, email: true } },
  conversation: {
    include: {
      messages: {
        orderBy: { createdAt: 'asc' as const },
        select: {
          id: true,
          sender: true,
          content: true,
          createdAt: true,
        },
      },
    },
  },
};

@Injectable()
export class TicketsService {
  private readonly logger = new Logger(TicketsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly aiService: AiService,
    @Optional() private readonly realtimeService?: RealtimeService,
  ) {}

  async createTicket(
    userId: string,
    dto: CreateTicketDto,
    role: Role = Role.CUSTOMER,
  ) {
    const normalizedSubject = dto.subject?.trim();
    const normalizedDescription = dto.description?.trim();
    if (!normalizedSubject) {
      throw new BadRequestException('Subject cannot be empty');
    }
    if (!normalizedDescription) {
      throw new BadRequestException('Description cannot be empty');
    }

    let ticketCustomerId = userId;

    // 1. Verify conversation existence & ownership (prevents IDOR & transcript leaks)
    if (dto.conversationId) {
      const conversation = await this.prisma.conversation.findUnique({
        where: { id: dto.conversationId },
        select: { id: true, customerId: true },
      });

      if (!conversation) {
        throw new NotFoundException(
          `Conversation with ID ${dto.conversationId} not found`,
        );
      }

      if (role === Role.CUSTOMER && conversation.customerId !== userId) {
        throw new ForbiddenException(
          'Access denied: You do not have permission to create a ticket for this conversation',
        );
      }

      ticketCustomerId = conversation.customerId;

      // 2. Fast-path idempotency check before invoking LLM synopsis
      const activeTicket = await this.prisma.ticket.findFirst({
        where: {
          conversationId: dto.conversationId,
          status: { in: ACTIVE_TICKET_STATUSES },
        },
        include: TICKET_SUMMARY_INCLUDE,
      });

      if (activeTicket) {
        this.logger.log(
          `Idempotency hit: Returning existing active ticket ${activeTicket.id} for conversation ${dto.conversationId}`,
        );
        return activeTicket;
      }
    }

    // 3. Automated AI Conversation Synopsis Generation (outside DB transaction)
    let synopsisSummary = dto.conversationSummary?.trim() || null;
    if (!synopsisSummary && dto.conversationId) {
      try {
        const recentMessages = await this.prisma.message.findMany({
          where: { conversationId: dto.conversationId },
          orderBy: { createdAt: 'desc' },
          take: 10,
        });

        if (Array.isArray(recentMessages) && recentMessages.length > 0) {
          const chatContext = [...recentMessages].reverse().map((m) => ({
            role: (m.sender === MessageSender.CUSTOMER
              ? 'customer'
              : m.sender === MessageSender.AGENT
              ? 'agent'
              : 'assistant') as any,
            content: m.content,
          }));

          const synopsis = await this.aiService.generateSynopsis(chatContext);
          synopsisSummary = `${synopsis.summary}\n[Customer Sentiment: ${synopsis.sentiment.toUpperCase()}]\n[Suggested Action: ${synopsis.suggestedAction}]`;
          this.logger.log(
            `Generated AI synopsis for ticket from conversation ${dto.conversationId}: sentiment=${synopsis.sentiment}`,
          );
        }
      } catch (err: any) {
        this.logger.warn(`Could not generate AI synopsis for ticket: ${err.message}`);
      }
    }

    // 4. Persist ticket & update conversation atomically, handling concurrent P2002 races
    try {
      const txResult = await this.prisma.$transaction(async (tx) => {
        if (dto.conversationId) {
          const existingInTx = await tx.ticket.findFirst({
            where: {
              conversationId: dto.conversationId,
              status: { in: ACTIVE_TICKET_STATUSES },
            },
            include: TICKET_SUMMARY_INCLUDE,
          });
          if (existingInTx) {
            return { ticket: existingInTx, created: false };
          }
        }

        const created = await tx.ticket.create({
          data: {
            customerId: ticketCustomerId,
            conversationId: dto.conversationId,
            subject: normalizedSubject,
            description: normalizedDescription,
            category: dto.category?.trim() || 'General',
            priority: dto.priority || TicketPriority.MEDIUM,
            status: TicketStatus.OPEN,
            conversationSummary: synopsisSummary,
          },
          include: TICKET_SUMMARY_INCLUDE,
        });

        if (dto.conversationId) {
          await tx.conversation.update({
            where: { id: dto.conversationId },
            data: { status: ConversationStatus.WAITING_AGENT },
          });
        }

        return { ticket: created, created: true };
      });

      const ticket = txResult.ticket;
      if (txResult.created) {
        this.logger.log(`Created support ticket ${ticket.id} for customer ${ticketCustomerId}`);
        this.realtimeService?.emitTicketUpdate('ticket.created', ticket.id, {
          conversationId: ticket.conversationId,
          status: ticket.status,
          reason: 'created',
        });
        if (ticket.conversationId) {
          this.realtimeService?.emitConversationUpdate(ticket.conversationId, {
            status: ConversationStatus.WAITING_AGENT,
            reason: 'escalated',
          });
        }
      }
      return ticket;
    } catch (err: any) {
      if (dto.conversationId && err?.code === 'P2002') {
        const winningTicket = await this.prisma.ticket.findFirst({
          where: {
            conversationId: dto.conversationId,
            status: { in: ACTIVE_TICKET_STATUSES },
          },
          include: TICKET_SUMMARY_INCLUDE,
        });
        if (winningTicket) {
          this.logger.log(
            `Concurrent race resolved: returning active ticket ${winningTicket.id} for conversation ${dto.conversationId}`,
          );
          return winningTicket;
        }
      }
      throw err;
    }
  }

  async findAll(
    userId: string,
    role: Role,
    status?: TicketStatus,
    priority?: TicketPriority,
    query?: PaginationQueryDto,
  ) {
    const where: any = {};

    // Customer Isolation
    if (role === Role.CUSTOMER) {
      where.customerId = userId;
    }

    if (status) {
      where.status = status;
    }

    if (priority) {
      where.priority = priority;
    }

    const { page, limit, skip } = normalizePagination(query);

    const [data, total] = await Promise.all([
      this.prisma.ticket.findMany({
        where,
        include: {
          customer: { select: { id: true, name: true, email: true } },
          assignedAgent: { select: { id: true, name: true, email: true } },
          conversation: {
            select: {
              id: true,
              status: true,
              _count: { select: { messages: true } },
            },
          },
        },
        orderBy: [
          { priority: 'desc' },
          { createdAt: 'desc' },
        ],
        skip,
        take: limit,
      }),
      this.prisma.ticket.count({ where }),
    ]);

    return buildPaginatedResponse(data, total, page, limit);
  }

  async findOne(id: string, userId: string, role: Role) {
    const ticket = await this.prisma.ticket.findUnique({
      where: { id },
      include: TICKET_DETAIL_INCLUDE,
    });

    if (!ticket) {
      throw new NotFoundException(`Ticket with ID ${id} not found`);
    }

    // Customer Isolation
    if (role === Role.CUSTOMER && ticket.customerId !== userId) {
      throw new ForbiddenException(
        'Access denied: You do not have permission to view this ticket',
      );
    }

    return ticket;
  }

  async updateTicket(
    id: string,
    userId: string,
    role: Role,
    dto: UpdateTicketDto,
  ) {
    // Only Support Agents and Administrators can update tickets
    if (role === Role.CUSTOMER) {
      throw new ForbiddenException(
        'Access denied: Only support agents and administrators can manage tickets',
      );
    }

    const ticket = await this.prisma.ticket.findUnique({ where: { id } });
    if (!ticket) {
      throw new NotFoundException(`Ticket with ID ${id} not found`);
    }

    if (dto.assignedAgentId !== undefined) {
      const assignee = await this.prisma.user.findUnique({
        where: { id: dto.assignedAgentId },
        select: { id: true, role: true },
      });
      if (!assignee) {
        throw new BadRequestException(
          `Assigned agent with ID ${dto.assignedAgentId} does not exist`,
        );
      }
      if (assignee.role !== Role.AGENT && assignee.role !== Role.ADMIN) {
        throw new BadRequestException(
          'Assigned agent must have AGENT or ADMIN role',
        );
      }
    }

    const data: any = {};
    if (dto.status !== undefined) data.status = dto.status;
    if (dto.priority !== undefined) data.priority = dto.priority;
    if (dto.assignedAgentId !== undefined) data.assignedAgentId = dto.assignedAgentId;
    if (dto.resolutionNotes !== undefined) data.resolutionNotes = dto.resolutionNotes;
    if (dto.conversationSummary !== undefined) data.conversationSummary = dto.conversationSummary;

    const isReopening =
      ticket.status === TicketStatus.RESOLVED &&
      dto.status !== undefined &&
      dto.status !== TicketStatus.RESOLVED;

    if (dto.status === TicketStatus.RESOLVED && !ticket.resolvedAt) {
      data.resolvedAt = new Date();
    } else if (isReopening) {
      data.resolvedAt = null;
    }

    const reopenedConversationStatus =
      dto.status === TicketStatus.IN_PROGRESS ||
      Boolean(dto.assignedAgentId ?? ticket.assignedAgentId)
        ? ConversationStatus.ACTIVE
        : ConversationStatus.WAITING_AGENT;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.status === TicketStatus.RESOLVED && ticket.conversationId) {
        await tx.conversation.update({
          where: { id: ticket.conversationId },
          data: { status: ConversationStatus.RESOLVED },
        });
      } else if (isReopening && ticket.conversationId) {
        await tx.conversation.update({
          where: { id: ticket.conversationId },
          data: { status: reopenedConversationStatus },
        });
      }

      return tx.ticket.update({
        where: { id },
        data,
        include: TICKET_DETAIL_INCLUDE,
      });
    });

    this.logger.log(`Ticket ${id} updated by ${role} ${userId}`);
    this.realtimeService?.emitTicketUpdate('ticket.updated', updated.id, {
      conversationId: updated.conversationId,
      status: updated.status,
      reason: 'updated',
    });
    if (updated.conversationId && updated.status === TicketStatus.RESOLVED) {
      this.realtimeService?.emitConversationUpdate(updated.conversationId, {
        status: ConversationStatus.RESOLVED,
        reason: 'resolved',
      });
    } else if (updated.conversationId && isReopening) {
      this.realtimeService?.emitConversationUpdate(updated.conversationId, {
        status: reopenedConversationStatus,
        reason: 'reopened',
      });
    }
    return updated;
  }

  async claimTicket(id: string, agentId: string) {
    const ticket = await this.prisma.ticket.findUnique({ where: { id } });
    if (!ticket) {
      throw new NotFoundException(`Ticket with ID ${id} not found`);
    }

    if (ticket.status === TicketStatus.RESOLVED) {
      throw new BadRequestException('Cannot claim a ticket that is already resolved');
    }

    if (ticket.assignedAgentId && ticket.assignedAgentId !== agentId) {
      throw new ConflictException('Ticket is already claimed by another agent');
    }

    if (
      ticket.assignedAgentId === agentId &&
      ticket.status === TicketStatus.IN_PROGRESS
    ) {
      return this.findOne(id, agentId, Role.AGENT);
    }

    const { updated, newlyClaimed } = await this.prisma.$transaction(async (tx) => {
      const claimResult = await tx.ticket.updateMany({
        where: {
          id,
          status: { not: TicketStatus.RESOLVED },
          OR: [
            { assignedAgentId: null },
            {
              assignedAgentId: agentId,
              status: { not: TicketStatus.IN_PROGRESS },
            },
          ],
        },
        data: {
          assignedAgentId: agentId,
          status: TicketStatus.IN_PROGRESS,
        },
      });

      if (claimResult.count === 0) {
        const latest = await tx.ticket.findUnique({
          where: { id },
          include: TICKET_DETAIL_INCLUDE,
        });
        if (!latest) {
          throw new NotFoundException(`Ticket with ID ${id} not found`);
        }
        if (latest.status === TicketStatus.RESOLVED) {
          throw new BadRequestException('Cannot claim a ticket that is already resolved');
        }
        if (latest.assignedAgentId && latest.assignedAgentId !== agentId) {
          throw new ConflictException('Ticket is already claimed by another agent');
        }
        return { updated: latest, newlyClaimed: false };
      }

      if (ticket.conversationId) {
        await tx.message.create({
          data: {
            conversationId: ticket.conversationId,
            sender: MessageSender.SYSTEM,
            content: `Support Agent has joined and claimed Ticket #${ticket.id.slice(0, 8)}. A human representative is now actively assisting you.`,
          },
        });
        await tx.conversation.update({
          where: { id: ticket.conversationId },
          data: { status: ConversationStatus.ACTIVE, updatedAt: new Date() },
        });
      }

      const claimedTicket = await tx.ticket.findUnique({
        where: { id },
        include: TICKET_DETAIL_INCLUDE,
      });
      if (!claimedTicket) {
        throw new NotFoundException(`Ticket with ID ${id} not found`);
      }

      return { updated: claimedTicket, newlyClaimed: true };
    });

    if (newlyClaimed) {
      this.logger.log(`Ticket ${id} claimed by agent ${agentId}`);
      this.realtimeService?.emitTicketUpdate('ticket.updated', updated.id, {
        conversationId: updated.conversationId,
        status: updated.status,
        reason: 'claimed',
      });
      if (updated.conversationId) {
        this.realtimeService?.emitConversationUpdate(updated.conversationId, {
          status: ConversationStatus.ACTIVE,
          reason: 'agent_joined',
        });
      }
    }
    return updated;
  }

  async replyToTicket(id: string, agentId: string, content: string) {
    // Bug #4 fix: guard against missing/empty content before any DB call
    if (!content || !content.trim()) {
      throw new BadRequestException('Reply content cannot be empty');
    }

    const ticket = await this.prisma.ticket.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, name: true, email: true } },
      },
    });

    if (!ticket) {
      throw new NotFoundException(`Ticket with ID ${id} not found`);
    }

    if (ticket.status === TicketStatus.RESOLVED) {
      throw new BadRequestException('Cannot reply to a resolved ticket');
    }

    if (!ticket.conversationId) {
      throw new BadRequestException(`Ticket ${id} is not linked to any conversation thread.`);
    }

    const conversationId = ticket.conversationId;
    const dataUpdate: any = {
      status: TicketStatus.WAITING_FOR_CUSTOMER,
    };
    if (!ticket.assignedAgentId) {
      dataUpdate.assignedAgentId = agentId;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.ticket.update({
        where: { id },
        data: dataUpdate,
      });

      await tx.message.create({
        data: {
          conversationId,
          sender: MessageSender.AGENT,
          content: content.trim(),
          metadata: {
            agentId,
            ticketId: ticket.id,
          },
        },
      });

      await tx.conversation.update({
        where: { id: conversationId },
        data: { status: ConversationStatus.ACTIVE, updatedAt: new Date() },
      });
    });

    this.logger.log(`Agent ${agentId} posted reply to Ticket ${id} in Conversation ${conversationId}`);
    this.realtimeService?.emitTicketUpdate('ticket.updated', id, {
      conversationId,
      status: TicketStatus.WAITING_FOR_CUSTOMER,
      reason: 'replied',
    });
    this.realtimeService?.emitConversationUpdate(conversationId, {
      status: ConversationStatus.ACTIVE,
      reason: 'agent_reply',
    });

    return this.findOne(id, agentId, Role.AGENT);
  }

  async resolveTicket(id: string, agentId: string, resolutionNotes: string) {
    // Bug #5 fix: guard against missing/empty resolutionNotes before any DB call
    if (!resolutionNotes || !resolutionNotes.trim()) {
      throw new BadRequestException('Resolution notes cannot be empty');
    }

    const ticket = await this.prisma.ticket.findUnique({ where: { id } });
    if (!ticket) {
      throw new NotFoundException(`Ticket with ID ${id} not found`);
    }

    if (ticket.status === TicketStatus.RESOLVED) {
      throw new BadRequestException('Ticket is already resolved');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (ticket.conversationId) {
        await tx.conversation.update({
          where: { id: ticket.conversationId },
          data: { status: ConversationStatus.RESOLVED, updatedAt: new Date() },
        });

        await tx.message.create({
          data: {
            conversationId: ticket.conversationId,
            sender: MessageSender.SYSTEM,
            content: `Ticket #${ticket.id.slice(0, 8)} has been marked as RESOLVED by Support Agent. Resolution: "${resolutionNotes.trim()}". Thank you for contacting AutoSupport!`,
          },
        });
      }

      return tx.ticket.update({
        where: { id },
        data: {
          status: TicketStatus.RESOLVED,
          resolutionNotes: resolutionNotes.trim(),
          resolvedAt: new Date(),
        },
        include: TICKET_DETAIL_INCLUDE,
      });
    });

    this.logger.log(`Ticket ${id} resolved by agent ${agentId}`);
    this.realtimeService?.emitTicketUpdate('ticket.updated', updated.id, {
      conversationId: updated.conversationId,
      status: updated.status,
      reason: 'resolved',
    });
    if (updated.conversationId) {
      this.realtimeService?.emitConversationUpdate(updated.conversationId, {
        status: ConversationStatus.RESOLVED,
        reason: 'resolved',
      });
    }
    return updated;
  }

  async recordFeedback(
    ticketId: string,
    customerId: string,
    rating: number,
    comment?: string,
  ) {
    const ticket = await this.prisma.ticket.findUnique({
      where: { id: ticketId },
      include: {
        conversation: {
          include: {
            messages: {
              where: {
                sender: {
                  in: [MessageSender.AI, MessageSender.AGENT, MessageSender.SYSTEM],
                },
              },
              orderBy: { createdAt: 'desc' },
              take: 20,
            },
          },
        },
      },
    });

    if (!ticket) {
      throw new NotFoundException(`Ticket with ID ${ticketId} not found`);
    }

    if (ticket.customerId !== customerId) {
      throw new ForbiddenException('You can only submit feedback for your own support tickets');
    }

    if (!ticket.conversationId || !ticket.conversation) {
      throw new BadRequestException(
        'Feedback can only be recorded for tickets linked to a conversation',
      );
    }

    const candidateMessages = ticket.conversation.messages ?? [];
    const targetMessage =
      candidateMessages.find(
        (m) => m.sender === MessageSender.AGENT || m.sender === MessageSender.AI,
      ) ?? candidateMessages.find((m) => m.sender === MessageSender.SYSTEM);

    if (!targetMessage) {
      throw new BadRequestException(
        'No agent, AI, or system response found to attach feedback to',
      );
    }

    // Upsert feedback
    const feedback = await this.prisma.feedback.upsert({
      where: { messageId: targetMessage.id },
      create: {
        messageId: targetMessage.id,
        customerId,
        rating: Math.min(5, Math.max(1, rating)),
        comment: comment?.trim() || null,
      },
      update: {
        rating: Math.min(5, Math.max(1, rating)),
        comment: comment?.trim() || null,
      },
    });

    this.logger.log(`Customer ${customerId} submitted ${rating}-star feedback for Ticket ${ticketId}`);
    return feedback;
  }
}
