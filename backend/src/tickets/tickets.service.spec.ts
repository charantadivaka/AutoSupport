import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Role, TicketPriority, TicketStatus, ConversationStatus, MessageSender } from '@prisma/client';
import { TicketsService } from './tickets.service';
import { PrismaService } from '../prisma/prisma.service';
import { AiService } from '../ai/ai.service';

describe('TicketsService', () => {
  let service: TicketsService;
  let prisma: PrismaService;
  let aiService: AiService;

  const mockCustomer = { id: 'cust-1', name: 'Alice', email: 'alice@example.com' };
  const mockTicket = {
    id: 'ticket-999',
    customerId: mockCustomer.id,
    conversationId: 'conv-123',
    subject: 'Refund for order',
    description: 'Item broken',
    category: 'Refund',
    priority: TicketPriority.HIGH,
    status: TicketStatus.OPEN,
    conversationSummary: 'Customer broke item',
    createdAt: new Date(),
    updatedAt: new Date(),
    resolvedAt: null,
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TicketsService,
        {
          provide: PrismaService,
          useValue: (() => {
            const prismaMock: any = {
              ticket: {
                findFirst: jest.fn(),
                create: jest.fn(),
                findMany: jest.fn(),
                findUnique: jest.fn(),
                update: jest.fn(),
                updateMany: jest.fn(),
                count: jest.fn().mockResolvedValue(1),
              },
              user: {
                findUnique: jest.fn(),
              },
              conversation: {
                findUnique: jest.fn(),
                update: jest.fn(),
              },
              message: {
                findMany: jest.fn(),
                create: jest.fn(),
              },
              feedback: {
                upsert: jest.fn(),
              },
            };
            prismaMock.$transaction = jest.fn((cb: (tx: any) => any) => cb(prismaMock));
            return prismaMock;
          })(),
        },
        {
          provide: AiService,
          useValue: {
            generateSynopsis: jest.fn().mockResolvedValue({
              summary: 'Customer issue with damaged item',
              sentiment: 'frustrated',
              suggestedAction: 'Offer replacement',
            }),
          },
        },
      ],
    }).compile();

    service = module.get<TicketsService>(TicketsService);
    prisma = module.get<PrismaService>(PrismaService);
    aiService = module.get<AiService>(AiService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('findAll', () => {
    it('returns paginated tickets scoped by customerId for CUSTOMER role', async () => {
      (prisma.ticket.findMany as jest.Mock).mockResolvedValue([mockTicket]);
      (prisma.ticket.count as jest.Mock).mockResolvedValue(3);

      const res = await service.findAll(
        mockCustomer.id,
        Role.CUSTOMER,
        TicketStatus.OPEN,
        undefined,
        { page: 2, limit: 2 },
      );

      expect(prisma.ticket.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { customerId: mockCustomer.id, status: TicketStatus.OPEN },
          skip: 2,
          take: 2,
        }),
      );
      expect(res.data).toHaveLength(1);
      expect(res.meta).toEqual({
        page: 2,
        limit: 2,
        total: 3,
        totalPages: 2,
        hasNextPage: false,
        hasPreviousPage: true,
      });
    });
  });

  describe('createTicket', () => {
    it('should be idempotent and return existing ticket if already active for conversation', async () => {
      (prisma.conversation.findUnique as jest.Mock).mockResolvedValue({
        id: 'conv-123',
        customerId: mockCustomer.id,
      });
      (prisma.ticket.findFirst as jest.Mock).mockResolvedValue(mockTicket);

      const result = await service.createTicket(mockCustomer.id, {
        conversationId: 'conv-123',
        subject: 'Refund for order',
        description: 'Item broken',
      });

      expect(prisma.ticket.create).not.toHaveBeenCalled();
      expect(result.id).toBe(mockTicket.id);
    });

    it('should create a new ticket when none exists', async () => {
      (prisma.conversation.findUnique as jest.Mock).mockResolvedValue({
        id: 'conv-123',
        customerId: mockCustomer.id,
      });
      (prisma.ticket.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.ticket.create as jest.Mock).mockResolvedValue(mockTicket);
      (prisma.conversation.update as jest.Mock).mockResolvedValue({});

      const result = await service.createTicket(mockCustomer.id, {
        conversationId: 'conv-123',
        subject: 'Refund for order',
        description: 'Item broken',
      });

      expect(prisma.$transaction).toHaveBeenCalled();
      expect(prisma.ticket.create).toHaveBeenCalled();
      expect(result.id).toBe(mockTicket.id);
    });

    it('should throw NotFoundException if conversationId does not exist', async () => {
      (prisma.conversation.findUnique as jest.Mock).mockResolvedValue(null);

      await expect(
        service.createTicket(mockCustomer.id, {
          conversationId: 'missing-conv',
          subject: 'Refund',
          description: 'Help',
        }),
      ).rejects.toThrow(NotFoundException);

      expect(prisma.ticket.create).not.toHaveBeenCalled();
    });

    it('should throw ForbiddenException if customer tries to open ticket on another customer conversation', async () => {
      (prisma.conversation.findUnique as jest.Mock).mockResolvedValue({
        id: 'conv-other',
        customerId: 'other-customer-id',
      });

      await expect(
        service.createTicket(
          mockCustomer.id,
          {
            conversationId: 'conv-other',
            subject: 'Hijack',
            description: 'Exfiltrate summary',
          },
          Role.CUSTOMER,
        ),
      ).rejects.toThrow(ForbiddenException);

      expect(aiService.generateSynopsis).not.toHaveBeenCalled();
      expect(prisma.ticket.create).not.toHaveBeenCalled();
    });

    it('should allow AGENT to create ticket on customer conversation and assign ticket to conversation owner', async () => {
      (prisma.conversation.findUnique as jest.Mock).mockResolvedValue({
        id: 'conv-123',
        customerId: mockCustomer.id,
      });
      (prisma.ticket.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.ticket.create as jest.Mock).mockResolvedValue(mockTicket);
      (prisma.conversation.update as jest.Mock).mockResolvedValue({});

      await service.createTicket(
        'agent-1',
        {
          conversationId: 'conv-123',
          subject: 'Agent escalation',
          description: 'Follow-up ticket',
        },
        Role.AGENT,
      );

      expect(prisma.ticket.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            customerId: mockCustomer.id,
          }),
        }),
      );
    });

    it('should return winning ticket if concurrent P2002 unique constraint race occurs', async () => {
      (prisma.conversation.findUnique as jest.Mock).mockResolvedValue({
        id: 'conv-123',
        customerId: mockCustomer.id,
      });
      (prisma.ticket.findFirst as jest.Mock)
        .mockResolvedValueOnce(null) // fast-path check
        .mockResolvedValueOnce(mockTicket); // post-P2002 lookup
      (prisma.$transaction as jest.Mock).mockRejectedValueOnce({ code: 'P2002' });

      const result = await service.createTicket(mockCustomer.id, {
        conversationId: 'conv-123',
        subject: 'Refund for order',
        description: 'Item broken',
      });

      expect(result.id).toBe(mockTicket.id);
    });

    it('should fetch latest 10 messages descending and reverse them chronologically for AI synopsis', async () => {
      (prisma.conversation.findUnique as jest.Mock).mockResolvedValue({
        id: 'conv-123',
        customerId: mockCustomer.id,
      });
      (prisma.ticket.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.message.findMany as jest.Mock).mockResolvedValue([
        { sender: MessageSender.CUSTOMER, content: 'Newest escalation ask' },
        { sender: MessageSender.AI, content: 'Earlier AI reply' },
        { sender: MessageSender.CUSTOMER, content: 'Oldest greeting in window' },
      ]);
      (prisma.ticket.create as jest.Mock).mockResolvedValue(mockTicket);
      (prisma.conversation.update as jest.Mock).mockResolvedValue({});

      await service.createTicket(mockCustomer.id, {
        conversationId: 'conv-123',
        subject: 'Refund for order',
        description: 'Item broken',
      });

      expect(prisma.message.findMany).toHaveBeenCalledWith({
        where: { conversationId: 'conv-123' },
        orderBy: { createdAt: 'desc' },
        take: 10,
      });
      expect(aiService.generateSynopsis).toHaveBeenCalledWith([
        { role: 'customer', content: 'Oldest greeting in window' },
        { role: 'assistant', content: 'Earlier AI reply' },
        { role: 'customer', content: 'Newest escalation ask' },
      ]);
    });

    it('should include customer and assignedAgent relations on fast-path and P2002 idempotency hits', async () => {
      (prisma.conversation.findUnique as jest.Mock).mockResolvedValue({
        id: 'conv-123',
        customerId: mockCustomer.id,
      });
      (prisma.ticket.findFirst as jest.Mock).mockResolvedValueOnce(mockTicket);

      await service.createTicket(mockCustomer.id, {
        conversationId: 'conv-123',
        subject: 'Refund',
        description: 'Help',
      });

      expect(prisma.ticket.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            customer: expect.any(Object),
            assignedAgent: expect.any(Object),
          }),
        }),
      );
    });

    it('should reject whitespace-only subject or description', async () => {
      await expect(
        service.createTicket(mockCustomer.id, {
          subject: '   ',
          description: 'Valid details',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.createTicket(mockCustomer.id, {
          subject: 'Valid subject',
          description: '   ',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('updateTicket', () => {
    it('should throw ForbiddenException if customer attempts to update ticket', async () => {
      await expect(
        service.updateTicket(mockTicket.id, mockCustomer.id, Role.CUSTOMER, {
          status: TicketStatus.RESOLVED,
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should allow AGENT to resolve ticket and mark resolvedAt timestamp', async () => {
      (prisma.ticket.findUnique as jest.Mock).mockResolvedValue(mockTicket);
      (prisma.ticket.update as jest.Mock).mockResolvedValue({
        ...mockTicket,
        status: TicketStatus.RESOLVED,
        resolvedAt: new Date(),
      });
      (prisma.conversation.update as jest.Mock).mockResolvedValue({});

      const result = await service.updateTicket(mockTicket.id, 'agent-1', Role.AGENT, {
        status: TicketStatus.RESOLVED,
        resolutionNotes: 'Refund approved and customer notified',
      });

      expect(prisma.ticket.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: TicketStatus.RESOLVED,
            resolvedAt: expect.any(Date),
          }),
        }),
      );
      expect(result.status).toBe(TicketStatus.RESOLVED);
    });

    it('should reject assignedAgentId if user does not exist or has CUSTOMER role', async () => {
      (prisma.ticket.findUnique as jest.Mock).mockResolvedValue(mockTicket);
      ((prisma as any).user.findUnique as jest.Mock).mockResolvedValueOnce(null);

      await expect(
        service.updateTicket(mockTicket.id, 'admin-1', Role.ADMIN, {
          assignedAgentId: 'missing-agent-id',
        }),
      ).rejects.toThrow(BadRequestException);

      ((prisma as any).user.findUnique as jest.Mock).mockResolvedValueOnce({
        id: 'cust-1',
        role: Role.CUSTOMER,
      });

      await expect(
        service.updateTicket(mockTicket.id, 'admin-1', Role.ADMIN, {
          assignedAgentId: 'cust-1',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('should clear resolvedAt and reopen linked conversation when reopening a resolved ticket', async () => {
      (prisma.ticket.findUnique as jest.Mock).mockResolvedValue({
        ...mockTicket,
        status: TicketStatus.RESOLVED,
        resolvedAt: new Date(),
      });
      (prisma.ticket.update as jest.Mock).mockResolvedValue({
        ...mockTicket,
        status: TicketStatus.OPEN,
        resolvedAt: null,
      });
      (prisma.conversation.update as jest.Mock).mockResolvedValue({});

      const result = await service.updateTicket(mockTicket.id, 'agent-1', Role.AGENT, {
        status: TicketStatus.OPEN,
      });

      expect(prisma.conversation.update).toHaveBeenCalledWith({
        where: { id: mockTicket.conversationId },
        data: { status: ConversationStatus.WAITING_AGENT },
      });
      expect(prisma.ticket.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: TicketStatus.OPEN,
            resolvedAt: null,
          }),
        }),
      );
      expect(result.resolvedAt).toBeNull();
    });
  });

  describe('claimTicket', () => {
    it('should atomically assign agent via updateMany and set status to IN_PROGRESS', async () => {
      (prisma.ticket.findUnique as jest.Mock)
        .mockResolvedValueOnce(mockTicket)
        .mockResolvedValueOnce({
          ...mockTicket,
          assignedAgentId: 'agent-1',
          status: TicketStatus.IN_PROGRESS,
        });
      (prisma.ticket.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
      (prisma.message.create as jest.Mock).mockResolvedValue({});
      (prisma.conversation.update as jest.Mock).mockResolvedValue({});

      const result = await service.claimTicket(mockTicket.id, 'agent-1');

      expect(prisma.ticket.updateMany).toHaveBeenCalledWith({
        where: {
          id: mockTicket.id,
          status: { not: TicketStatus.RESOLVED },
          OR: [
            { assignedAgentId: null },
            {
              assignedAgentId: 'agent-1',
              status: { not: TicketStatus.IN_PROGRESS },
            },
          ],
        },
        data: {
          assignedAgentId: 'agent-1',
          status: TicketStatus.IN_PROGRESS,
        },
      });
      expect(prisma.message.create).toHaveBeenCalledTimes(1);
      expect(result.assignedAgentId).toBe('agent-1');
    });

    it('should throw ConflictException on concurrent claim race when atomic updateMany matches 0 rows', async () => {
      (prisma.ticket.findUnique as jest.Mock)
        .mockResolvedValueOnce(mockTicket)
        .mockResolvedValueOnce({
          ...mockTicket,
          assignedAgentId: 'agent-other',
          status: TicketStatus.IN_PROGRESS,
        });
      (prisma.ticket.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

      await expect(service.claimTicket(mockTicket.id, 'agent-1')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.message.create).not.toHaveBeenCalled();
    });

    it('should return claimed ticket idempotently on concurrent same-agent double claim without duplicate system messages', async () => {
      const claimedBySame = {
        ...mockTicket,
        assignedAgentId: 'agent-1',
        status: TicketStatus.IN_PROGRESS,
      };
      (prisma.ticket.findUnique as jest.Mock)
        .mockResolvedValueOnce(mockTicket)
        .mockResolvedValueOnce(claimedBySame);
      (prisma.ticket.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

      const result = await service.claimTicket(mockTicket.id, 'agent-1');
      expect(result.assignedAgentId).toBe('agent-1');
      expect(prisma.message.create).not.toHaveBeenCalled();
    });

    it('should throw ConflictException if ticket is already claimed by another agent', async () => {
      (prisma.ticket.findUnique as jest.Mock).mockResolvedValue({
        ...mockTicket,
        assignedAgentId: 'agent-other',
      });

      await expect(service.claimTicket(mockTicket.id, 'agent-1')).rejects.toThrow(
        ConflictException,
      );
    });

    it('should throw BadRequestException when claiming an already resolved ticket', async () => {
      (prisma.ticket.findUnique as jest.Mock).mockResolvedValue({
        ...mockTicket,
        status: TicketStatus.RESOLVED,
      });

      await expect(service.claimTicket(mockTicket.id, 'agent-1')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('replyToTicket', () => {
    it('should create AGENT message in conversation and update ticket status', async () => {
      (prisma.ticket.findUnique as jest.Mock).mockResolvedValue({
        ...mockTicket,
        conversation: { messages: [] },
      });
      (prisma.ticket.update as jest.Mock).mockResolvedValue({});
      (prisma.message.create as jest.Mock).mockResolvedValue({ id: 'msg-agent-1' });
      (prisma.conversation.update as jest.Mock).mockResolvedValue({});

      const result = await service.replyToTicket(
        mockTicket.id,
        'agent-1',
        'Hello Alice, I am processing your replacement right now.',
      );

      expect(prisma.message.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            sender: 'AGENT',
            content: 'Hello Alice, I am processing your replacement right now.',
          }),
        }),
      );
      expect(result).toBeDefined();
    });

    it('should throw BadRequestException when replying to a resolved ticket', async () => {
      (prisma.ticket.findUnique as jest.Mock).mockResolvedValue({
        ...mockTicket,
        status: TicketStatus.RESOLVED,
      });

      await expect(
        service.replyToTicket(mockTicket.id, 'agent-1', 'Follow up'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('resolveTicket', () => {
    it('should mark ticket RESOLVED and post system resolution notice', async () => {
      (prisma.ticket.findUnique as jest.Mock).mockResolvedValue(mockTicket);
      (prisma.ticket.update as jest.Mock).mockResolvedValue({
        ...mockTicket,
        status: TicketStatus.RESOLVED,
        resolutionNotes: 'Item replaced under warranty.',
      });
      (prisma.conversation.update as jest.Mock).mockResolvedValue({});
      (prisma.message.create as jest.Mock).mockResolvedValue({});

      const result = await service.resolveTicket(
        mockTicket.id,
        'agent-1',
        'Item replaced under warranty.',
      );

      expect(prisma.ticket.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: TicketStatus.RESOLVED,
            resolutionNotes: 'Item replaced under warranty.',
          }),
          include: expect.objectContaining({
            conversation: expect.any(Object),
          }),
        }),
      );
      expect(result.status).toBe(TicketStatus.RESOLVED);
    });

    it('should throw BadRequestException when resolving an already resolved ticket', async () => {
      (prisma.ticket.findUnique as jest.Mock).mockResolvedValue({
        ...mockTicket,
        status: TicketStatus.RESOLVED,
      });

      await expect(
        service.resolveTicket(mockTicket.id, 'agent-1', 'Already done'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('recordFeedback', () => {
    it('should record CSAT rating and customer comments on ticket', async () => {
      (prisma.ticket.findUnique as jest.Mock).mockResolvedValue({
        ...mockTicket,
        conversation: {
          messages: [{ id: 'msg-ai-1', sender: 'AI' }],
        },
      });
      (prisma.feedback.upsert as jest.Mock).mockResolvedValue({
        id: 'fb-1',
        rating: 5,
        comment: 'Great service from agent Alice!',
      });

      const result = await service.recordFeedback(
        mockTicket.id,
        mockCustomer.id,
        5,
        'Great service from agent Alice!',
      );

      expect(prisma.feedback.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            rating: 5,
            comment: 'Great service from agent Alice!',
          }),
        }),
      );
      expect(result.rating).toBe(5);
    });

    it('should fall back to latest SYSTEM message when conversation has no AI or AGENT message', async () => {
      (prisma.ticket.findUnique as jest.Mock).mockResolvedValue({
        ...mockTicket,
        conversation: {
          messages: [{ id: 'msg-sys-1', sender: MessageSender.SYSTEM }],
        },
      });
      (prisma.feedback.upsert as jest.Mock).mockResolvedValue({
        id: 'fb-sys',
        rating: 4,
      });

      const result = await service.recordFeedback(mockTicket.id, mockCustomer.id, 4);

      expect(prisma.feedback.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { messageId: 'msg-sys-1' },
        }),
      );
      expect(result.rating).toBe(4);
    });

    it('should throw clear BadRequestException for standalone ticket without conversationId', async () => {
      (prisma.ticket.findUnique as jest.Mock).mockResolvedValue({
        ...mockTicket,
        conversationId: null,
        conversation: null,
      });

      await expect(
        service.recordFeedback(mockTicket.id, mockCustomer.id, 5),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
