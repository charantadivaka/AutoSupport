import { Test, TestingModule } from '@nestjs/testing';
import { TicketPriority, TicketStatus } from '@prisma/client';
import { AnalyticsService } from './analytics.service';
import { PrismaService } from '../prisma/prisma.service';

describe('AnalyticsService', () => {
  let service: AnalyticsService;
  let prisma: PrismaService;

  const mockResolvedTicket = {
    id: 'ticket-1',
    subject: 'Damaged item',
    priority: TicketPriority.HIGH,
    status: TicketStatus.RESOLVED,
    createdAt: new Date('2026-10-18T10:00:00Z'),
    resolvedAt: new Date('2026-10-18T10:20:00Z'), // 20 minutes duration
    customer: { name: 'Alice', email: 'alice@example.com' },
    conversationSummary: 'Customer received cracked monitor',
  };

  const mockOpenTicket = {
    id: 'ticket-2',
    subject: 'Where is my order?',
    priority: TicketPriority.MEDIUM,
    status: TicketStatus.OPEN,
    createdAt: new Date('2026-10-18T11:00:00Z'),
    resolvedAt: null,
    customer: { name: 'Bob', email: 'bob@example.com' },
    conversationSummary: 'Tracking delay inquiry',
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnalyticsService,
        {
          provide: PrismaService,
          useValue: {
            conversation: {
              count: jest.fn().mockResolvedValue(10),
            },
            message: {
              count: jest.fn().mockResolvedValue(50),
            },
            ticket: {
              groupBy: jest.fn().mockResolvedValue([
                { status: TicketStatus.RESOLVED, _count: { _all: 1 } },
                { status: TicketStatus.OPEN, _count: { _all: 1 } },
              ]),
              findMany: jest
                .fn()
                .mockResolvedValue([mockResolvedTicket, mockOpenTicket]),
            },
            feedback: {
              groupBy: jest.fn().mockResolvedValue([
                { rating: 5, _count: { _all: 2 } },
                { rating: 4, _count: { _all: 1 } },
              ]),
            },
            $queryRaw: jest
              .fn()
              .mockResolvedValueOnce([
                { escalatedConversations: 2, avgResolutionMinutes: 20 },
              ])
              .mockResolvedValueOnce([
                { intent: 'refund_return', count: 3 },
                { intent: 'human_support_request', count: 2 },
                { intent: 'unknown', count: 1 },
              ]),
          },
        },
      ],
    }).compile();

    service = module.get<AnalyticsService>(AnalyticsService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getOverview', () => {
    it('should aggregate containment rate, SLA, CSAT, and all 9 intents', async () => {
      const overview = await service.getOverview();

      expect(overview.summary.totalConversations).toBe(10);
      expect(overview.summary.totalTickets).toBe(2);
      expect(overview.summary.openTickets).toBe(1);
      expect(overview.summary.resolvedTickets).toBe(1);

      expect(overview.summary.escalationRatePercentage).toBe(20);
      expect(overview.summary.containmentRatePercentage).toBe(80);
      expect(overview.summary.avgResolutionTimeMinutes).toBe(20);

      // CSAT: (5*2 + 4*1) / 3 = 4.67 => 4.7
      expect(overview.csat.totalRatings).toBe(3);
      expect(overview.csat.averageRating).toBe(4.7);
      expect(overview.csat.distribution.star5).toBe(2);
      expect(overview.csat.distribution.star4).toBe(1);

      // All 9 intents are present including human_support_request and unknown
      expect(overview.intentBreakdown).toHaveLength(9);
      const humanReq = overview.intentBreakdown.find(
        (i) => i.intent === 'human_support_request',
      );
      const unknown = overview.intentBreakdown.find(
        (i) => i.intent === 'unknown',
      );
      expect(humanReq?.count).toBe(2);
      expect(unknown?.count).toBe(1);

      // Recent escalations bounded to take: 10
      expect(prisma.ticket.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 10 }),
      );
      expect(overview.recentEscalations).toHaveLength(2);
      expect(overview.recentEscalations[0].customerName).toBe('Alice');
      expect(overview.recentEscalations[0].durationMinutes).toBe(20);
    });

    it('should handle zero conversations and null CSAT gracefully', async () => {
      (prisma.conversation.count as jest.Mock).mockResolvedValue(0);
      (prisma.ticket.groupBy as jest.Mock).mockResolvedValue([]);
      (prisma.ticket.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.feedback.groupBy as jest.Mock).mockResolvedValue([]);
      (prisma.$queryRaw as jest.Mock)
        .mockReset()
        .mockResolvedValueOnce([
          { escalatedConversations: 0, avgResolutionMinutes: null },
        ])
        .mockResolvedValueOnce([]);

      const overview = await service.getOverview();

      expect(overview.summary.totalConversations).toBe(0);
      expect(overview.summary.containmentRatePercentage).toBe(100);
      expect(overview.summary.avgResolutionTimeMinutes).toBe(0);
      expect(overview.csat.totalRatings).toBe(0);
      expect(overview.csat.averageRating).toBeNull();
      expect(overview.intentBreakdown).toHaveLength(9);
    });
  });
});
