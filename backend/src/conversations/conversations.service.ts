import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ForbiddenException,
  Logger,
  Optional,
} from '@nestjs/common';
import { ConversationStatus, MessageSender, Role, TicketPriority, TicketStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AiService } from '../ai/ai.service';
import { TicketsService } from '../tickets/tickets.service';
import { KnowledgeService, RetrievedChunk } from '../knowledge/knowledge.service';
import { GuardrailsService } from '../common/guardrails/guardrails.service';
import { ConversationStreamPayload, RealtimeService } from '../realtime/realtime.service';
import { wrapUntrustedKnowledge } from '../common/security/untrusted-context';
import {
  assessEvidenceSufficiency,
  MIN_EVIDENCE_SIMILARITY,
  sanitizeEvidenceCitations,
  selectVerifiedCitedChunks,
} from './utils/citation-verifier';
import { CreateConversationDto } from './dto/create-conversation.dto';
import { CreateMessageDto } from './dto/create-message.dto';
import { ChatMessageContext } from '../ai/interfaces/ai-provider.interface';
import {
  PaginationQueryDto,
  buildPaginatedResponse,
  normalizePagination,
} from '../common/dto/pagination-query.dto';

const MESSAGE_WITH_SOURCES_INCLUDE = {
  sources: {
    include: {
      documentChunk: {
        select: {
          content: true,
          pageNumber: true,
          document: { select: { title: true, originalFilename: true } },
        },
      },
    },
  },
  feedback: true,
};

@Injectable()
export class ConversationsService {
  private readonly logger = new Logger(ConversationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly aiService: AiService,
    private readonly ticketsService: TicketsService,
    private readonly knowledgeService: KnowledgeService,
    private readonly guardrails: GuardrailsService,
    @Optional() private readonly realtimeService?: RealtimeService,
  ) {}

  async createConversation(
    customerId: string,
    dto?: CreateConversationDto,
    role: Role = Role.CUSTOMER,
  ) {
    const conversation = await this.prisma.conversation.create({
      data: {
        customerId,
        status: ConversationStatus.ACTIVE,
      },
      include: {
        customer: {
          select: { id: true, name: true, email: true },
        },
      },
    });

    this.logger.log(`Created conversation ${conversation.id} for user ${customerId}`);

    const initialContent = dto?.initialMessage?.trim();
    if (initialContent) {
      await this.addMessage(conversation.id, customerId, role, {
        content: initialContent,
      });
      return this.findOne(conversation.id, customerId, role);
    }

    return {
      ...conversation,
      messages: [],
      tickets: [],
    };
  }

  async findAllForUser(
    userId: string,
    role: Role,
    query?: PaginationQueryDto,
  ) {
    const whereClause =
      role === Role.CUSTOMER ? { customerId: userId } : {};
    const { page, limit, skip } = normalizePagination(query);

    const [data, total] = await Promise.all([
      this.prisma.conversation.findMany({
        where: whereClause,
        include: {
          customer: {
            select: { id: true, name: true, email: true },
          },
          messages: {
            take: 1,
            orderBy: { createdAt: 'desc' },
            select: { content: true, sender: true, createdAt: true },
          },
          _count: {
            select: { messages: true, tickets: true },
          },
        },
        orderBy: { updatedAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.conversation.count({ where: whereClause }),
    ]);

    return buildPaginatedResponse(data, total, page, limit);
  }

  async findOne(id: string, userId: string, role: Role) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id },
      include: {
        customer: {
          select: { id: true, name: true, email: true },
        },
        messages: {
          orderBy: { createdAt: 'asc' },
          include: MESSAGE_WITH_SOURCES_INCLUDE,
        },
        tickets: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            subject: true,
            status: true,
            priority: true,
            assignedAgentId: true,
            createdAt: true,
          },
        },
      },
    });

    if (!conversation) {
      throw new NotFoundException(`Conversation with ID ${id} not found`);
    }

    // Customer Isolation Guard
    if (role === Role.CUSTOMER && conversation.customerId !== userId) {
      throw new ForbiddenException(
        'Access denied: You do not have permission to view this conversation',
      );
    }

    return conversation;
  }

  // Bug #33 fix: Dedicated lightweight query for messages without fetching entire conversation metadata & tickets
  async getMessages(id: string, userId: string, role: Role) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id },
      select: { customerId: true },
    });

    if (!conversation) {
      throw new NotFoundException(`Conversation with ID ${id} not found`);
    }

    if (role === Role.CUSTOMER && conversation.customerId !== userId) {
      throw new ForbiddenException(
        'Access denied: You do not have permission to view this conversation',
      );
    }

    return this.prisma.message.findMany({
      where: { conversationId: id },
      orderBy: { createdAt: 'asc' },
      include: MESSAGE_WITH_SOURCES_INCLUDE,
    });
  }

  async addMessage(
    conversationId: string,
    userId: string,
    role: Role,
    dto: CreateMessageDto,
  ) {
    const trimmedContent = dto.content?.trim() ?? '';
    if (!trimmedContent) {
      throw new BadRequestException('Message content cannot be empty');
    }

    // 1. Lightweight existence & authorization check (avoids loading full history twice)
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        customerId: true,
        status: true,
        tickets: {
          where: { status: { not: TicketStatus.RESOLVED } },
          orderBy: { createdAt: 'desc' },
          select: { id: true, status: true },
        },
      },
    });

    if (!conversation) {
      throw new NotFoundException(`Conversation with ID ${conversationId} not found`);
    }

    if (role === Role.CUSTOMER && conversation.customerId !== userId) {
      throw new ForbiddenException(
        'Access denied: You do not have permission to view this conversation',
      );
    }

    const sender =
      role === Role.CUSTOMER ? MessageSender.CUSTOMER : MessageSender.AGENT;

    // 2. Persist incoming customer or agent message
    const incomingMessage = await this.prisma.message.create({
      data: {
        conversationId,
        sender,
        content: trimmedContent,
        metadata: dto.metadata || {},
      },
    });

    const shouldReopenOnFollowUp =
      conversation.status === ConversationStatus.RESOLVED &&
      sender === MessageSender.CUSTOMER;

    // Update conversation timestamp and reopen RESOLVED threads on customer follow-up
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        updatedAt: new Date(),
        ...(shouldReopenOnFollowUp ? { status: ConversationStatus.ACTIVE } : {}),
      },
    });

    // 3. Customer messages: skip AI/RAG while a human agent handoff or active ticket
    //    is in progress so the bot does not interrupt human support.
    const activeTicket = (conversation.tickets || []).find(
      (t) => t.status !== TicketStatus.RESOLVED,
    );
    const hasActiveHumanHandoff =
      conversation.status === ConversationStatus.WAITING_AGENT ||
      Boolean(activeTicket);

    let updateReason: ConversationStreamPayload['reason'] =
      sender === MessageSender.AGENT ? 'agent_reply' : 'customer_message';
    let updatedConversationStatus: ConversationStatus | undefined =
      shouldReopenOnFollowUp ? ConversationStatus.ACTIVE : undefined;

    if (sender === MessageSender.CUSTOMER && hasActiveHumanHandoff) {
      this.logger.log(
        `Skipping AI reply for conversation ${conversationId} (active human handoff)`,
      );
    } else if (sender === MessageSender.CUSTOMER) {
      const scanResult = this.guardrails.scan(trimmedContent);
      if (!scanResult.safe) {
        this.logger.warn(
          `Guardrail blocked message from user ${userId}: flags=[${scanResult.flags.join(', ')}]`,
        );
        await this.prisma.message.create({
          data: {
            conversationId,
            sender: MessageSender.SYSTEM,
            content:
              scanResult.reason ||
              'Your message was blocked by the content safety system. Please rephrase your support question.',
            metadata: {
              blocked: true,
              flags: scanResult.flags,
            },
          },
        });
        this.realtimeService?.emitConversationUpdate(conversationId, {
          ...(updatedConversationStatus ? { status: updatedConversationStatus } : {}),
          reason: 'guardrail_blocked',
        });
        return this.prisma.message.findMany({
          where: { conversationId },
          orderBy: { createdAt: 'asc' },
          include: MESSAGE_WITH_SOURCES_INCLUDE,
        });
      }

      try {
        let retrievedChunks: RetrievedChunk[] = [];
        try {
          retrievedChunks = await this.knowledgeService.searchSimilarChunks(
            trimmedContent,
            4,
            MIN_EVIDENCE_SIMILARITY,
          );
          this.logger.log(
            `RAG retrieved ${retrievedChunks.length} chunks for query length=${trimmedContent.length}`,
          );
        } catch (err: any) {
          this.logger.warn(`RAG retrieval warning: ${err.message}`);
        }

        const evidenceCheck = assessEvidenceSufficiency(
          retrievedChunks,
          MIN_EVIDENCE_SIMILARITY,
        );

        if (!evidenceCheck.sufficient) {
          this.logger.warn(
            `Evidence sufficiency gate triggered for conversation ${conversationId}: ${evidenceCheck.reason}`,
          );

          await this.prisma.conversation.update({
            where: { id: conversationId },
            data: { status: ConversationStatus.WAITING_AGENT },
          });

          await this.ticketsService.createTicket(conversation.customerId, {
            conversationId,
            subject: `Insufficient KB Evidence (${conversationId.slice(0, 8)})`,
            description: trimmedContent,
            category: 'insufficient_evidence',
            priority: TicketPriority.MEDIUM,
          });

          await this.prisma.message.create({
            data: {
              conversationId,
              sender: MessageSender.SYSTEM,
              content:
                'I could not find verified information in our knowledge base to answer this reliably. To avoid providing inaccurate details, I have escalated your question to a human support agent.',
              metadata: {
                insufficientEvidence: true,
                retrievedChunkCount: retrievedChunks.length,
                topSimilarityScore: evidenceCheck.topScore,
              },
            },
          });

          updateReason = 'escalated';
          updatedConversationStatus = ConversationStatus.WAITING_AGENT;
        } else {
          const retrievedContext = wrapUntrustedKnowledge(retrievedChunks) || undefined;

          // Fetch only recent non-SYSTEM turns when actually invoking the LLM
          const recentMessages = await this.prisma.message.findMany({
            where: {
              conversationId,
              id: { not: incomingMessage.id },
              sender: { not: MessageSender.SYSTEM },
            },
            orderBy: { createdAt: 'desc' },
            take: 6,
            select: { sender: true, content: true },
          });

          const historyContext: ChatMessageContext[] = [...recentMessages]
            .reverse()
            .map((m) => ({
              role: m.sender === MessageSender.CUSTOMER ? 'customer' : 'assistant',
              content: m.content,
            }));

          const llmResult = await this.aiService.generateResponse(
            trimmedContent,
            historyContext,
            retrievedContext,
          );

          const classification = llmResult.classification;

          const shouldEscalate =
            classification.requiresEscalation ||
            classification.intent === 'human_support_request' ||
            classification.urgency === 'urgent';

          if (shouldEscalate && conversation.status !== ConversationStatus.WAITING_AGENT) {
            await this.prisma.conversation.update({
              where: { id: conversationId },
              data: { status: ConversationStatus.WAITING_AGENT },
            });

            const priorityMap: Record<string, TicketPriority> = {
              urgent: TicketPriority.URGENT,
              high: TicketPriority.HIGH,
              medium: TicketPriority.MEDIUM,
              low: TicketPriority.LOW,
            };

            const ticketPriority = priorityMap[classification.urgency] || TicketPriority.HIGH;
            const subject = `AI Escalation: ${classification.intent.replace(/_/g, ' ').toUpperCase()} (${conversationId.slice(0, 8)})`;

            await this.ticketsService.createTicket(conversation.customerId, {
              conversationId,
              subject,
              description: trimmedContent,
              category: classification.intent,
              priority: ticketPriority,
            });

            await this.prisma.message.create({
              data: {
                conversationId,
                sender: MessageSender.SYSTEM,
                content: `Your inquiry has been escalated to a human support agent (Priority: ${ticketPriority}, Intent: ${classification.intent}). A support specialist will assist you shortly.`,
                metadata: {
                  escalated: true,
                  intent: classification.intent,
                  reasoning: classification.reasoning,
                },
              },
            });

            updateReason = 'escalated';
            updatedConversationStatus = ConversationStatus.WAITING_AGENT;
          } else {
            const citedChunks = selectVerifiedCitedChunks(
              llmResult.content,
              retrievedChunks,
            );

            if (citedChunks.length === 0) {
              this.logger.warn(
                `Unverified AI response (0 valid citations out of ${retrievedChunks.length} retrieved chunks) for conversation ${conversationId}; escalating to human agent.`,
              );

              await this.prisma.conversation.update({
                where: { id: conversationId },
                data: { status: ConversationStatus.WAITING_AGENT },
              });

              await this.ticketsService.createTicket(conversation.customerId, {
                conversationId,
                subject: `Unverified AI Response Escalation (${conversationId.slice(0, 8)})`,
                description: trimmedContent,
                category: classification.intent || 'insufficient_evidence',
                priority: TicketPriority.MEDIUM,
              });

              await this.prisma.message.create({
                data: {
                  conversationId,
                  sender: MessageSender.SYSTEM,
                  content:
                    'I could not verify a grounded answer with citations from our knowledge base. To prevent inaccurate information, I have escalated your question to a human support agent.',
                  metadata: {
                    unverifiedCitation: true,
                    escalated: true,
                    intent: classification.intent,
                    retrievedChunkCount: retrievedChunks.length,
                  },
                },
              });

              updateReason = 'escalated';
              updatedConversationStatus = ConversationStatus.WAITING_AGENT;
            } else {
              const verifiedContent = sanitizeEvidenceCitations(
                llmResult.content,
                retrievedChunks.length,
              );

              const aiMessage = await this.prisma.message.create({
                data: {
                  conversationId,
                  sender: MessageSender.AI,
                  content: verifiedContent,
                  metadata: {
                    classification: JSON.parse(JSON.stringify(llmResult.classification)),
                    modelUsed: llmResult.modelUsed,
                    latencyMs: llmResult.latencyMs,
                    tokensUsed: llmResult.tokensUsed ? JSON.parse(JSON.stringify(llmResult.tokensUsed)) : null,
                    retrievedChunkCount: retrievedChunks.length,
                    citedChunkCount: citedChunks.length,
                    citationVerified: true,
                  } as any,
                },
              });

              try {
                await this.prisma.messageSource.createMany({
                  data: citedChunks.map((chunk) => ({
                    messageId: aiMessage.id,
                    documentChunkId: chunk.id,
                    relevanceScore: chunk.similarityScore,
                  })),
                });
              } catch (err: any) {
                this.logger.warn(`Could not save message source citations: ${err.message}`);
              }

              updateReason = 'ai_reply';
            }
          }
        }
      } catch (err: any) {
        this.logger.error(
          `AI pipeline failed after storing customer message: ${err.message}`,
        );
        try {
          await this.ticketsService.createTicket(conversation.customerId, {
            conversationId,
            subject: `AI service failure (${conversationId.slice(0, 8)})`,
            description: trimmedContent,
            category: 'unknown',
            priority: TicketPriority.HIGH,
          });
        } catch (ticketErr: any) {
          this.logger.warn(`Could not open fallback ticket: ${ticketErr.message}`);
        }
        await this.prisma.message.create({
          data: {
            conversationId,
            sender: MessageSender.SYSTEM,
            content:
              'The AI assistant is temporarily unavailable. Your message has been saved and a support ticket was opened so a human agent can help.',
            metadata: {
              aiFailure: true,
            },
          },
        });
        updateReason = 'escalated';
        updatedConversationStatus = ConversationStatus.WAITING_AGENT;
      }
    }

    this.realtimeService?.emitConversationUpdate(conversationId, {
      ...(updatedConversationStatus ? { status: updatedConversationStatus } : {}),
      reason: updateReason,
    });

    if (sender === MessageSender.CUSTOMER && activeTicket) {
      this.realtimeService?.emitTicketUpdate('ticket.updated', activeTicket.id, {
        conversationId,
        status: activeTicket.status,
        reason: 'customer_message',
      });
    }

    // Return the updated message list with sources included
    return this.prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'asc' },
      include: MESSAGE_WITH_SOURCES_INCLUDE,
    });
  }
}
