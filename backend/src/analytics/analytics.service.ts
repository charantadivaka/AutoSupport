import { Injectable, Logger } from '@nestjs/common';
import { TicketStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface AnalyticsOverview {
  summary: {
    totalConversations: number;
    totalMessages: number;
    totalTickets: number;
    openTickets: number;
    inProgressTickets: number;
    resolvedTickets: number;
    containmentRatePercentage: number;
    escalationRatePercentage: number;
    avgResolutionTimeMinutes: number;
  };
  csat: {
    averageRating: number | null;
    totalRatings: number;
    distribution: {
      star1: number;
      star2: number;
      star3: number;
      star4: number;
      star5: number;
    };
  };
  intentBreakdown: {
    intent: string;
    label: string;
    count: number;
    percentage: number;
  }[];
  recentEscalations: {
    id: string;
    subject: string;
    priority: string;
    status: string;
    customerName: string;
    customerEmail: string;
    createdAt: Date;
    resolvedAt: Date | null;
    durationMinutes: number | null;
    conversationSummary: string | null;
  }[];
}

const INTENT_LABELS: Record<string, string> = {
  refund_return: 'Refund & Returns',
  shipping_order: 'Shipping & Delivery',
  product_info: 'Product Specifications',
  account_issue: 'Account Access & Security',
  technical_support: 'Hardware & Tech Diagnostics',
  billing_payment: 'Billing & Charges',
  general_faq: 'General Policy FAQ',
  human_support_request: 'Human Escalation Requests',
  unknown: 'Unclassified / Other',
};

@Injectable()
export class AnalyticsService {
  private readonly logger = new Logger(AnalyticsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async getOverview(): Promise<AnalyticsOverview> {
    this.logger.log('Aggregating real-time customer support & Gen-AI analytics...');

    // 1. Bounded DB-level aggregations (no full-table scans into Node memory)
    const [
      totalConversations,
      totalMessages,
      ticketStatusGroups,
      ticketAggRows,
      feedbackGroups,
      intentRows,
      recentTickets,
    ] = await Promise.all([
      this.prisma.conversation.count(),
      this.prisma.message.count(),
      this.prisma.ticket.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      this.prisma.$queryRaw<
        Array<{
          escalatedConversations: number;
          avgResolutionMinutes: number | null;
        }>
      >`
        SELECT
          COUNT(DISTINCT "conversationId")::int AS "escalatedConversations",
          AVG(
            CASE
              WHEN "status" = 'RESOLVED' AND "resolvedAt" IS NOT NULL
              THEN GREATEST(1, ROUND(EXTRACT(EPOCH FROM ("resolvedAt" - "createdAt")) / 60.0))
              ELSE NULL
            END
          )::float AS "avgResolutionMinutes"
        FROM "tickets";
      `,
      this.prisma.feedback.groupBy({
        by: ['rating'],
        where: { rating: { gte: 1, lte: 5 } },
        _count: { _all: true },
      }),
      this.prisma.$queryRaw<Array<{ intent: string; count: number }>>`
        SELECT
          COALESCE(
            "metadata"->'classification'->>'intent',
            "metadata"->>'intent'
          ) AS "intent",
          COUNT(*)::int AS "count"
        FROM "messages"
        WHERE ("sender" = 'AI' AND "metadata"->'classification'->>'intent' IS NOT NULL)
           OR ("sender" = 'SYSTEM' AND ("metadata"->>'escalated')::boolean IS TRUE AND "metadata"->>'intent' IS NOT NULL)
        GROUP BY 1;
      `,
      this.prisma.ticket.findMany({
        take: 10,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          subject: true,
          priority: true,
          status: true,
          createdAt: true,
          resolvedAt: true,
          conversationSummary: true,
          customer: { select: { name: true, email: true } },
        },
      }),
    ]);

    // 2. Ticket Status breakdown
    const statusCounts: Record<string, number> = {};
    let totalTickets = 0;
    for (const group of ticketStatusGroups) {
      const count = group._count._all;
      statusCounts[group.status] = count;
      totalTickets += count;
    }

    const openTickets = statusCounts[TicketStatus.OPEN] || 0;
    const inProgressTickets =
      (statusCounts[TicketStatus.IN_PROGRESS] || 0) +
      (statusCounts[TicketStatus.WAITING_FOR_CUSTOMER] || 0);
    const resolvedTickets = statusCounts[TicketStatus.RESOLVED] || 0;

    // 3. Containment Rate & Resolution SLA
    const agg = ticketAggRows[0] || {
      escalatedConversations: 0,
      avgResolutionMinutes: null,
    };
    const escalatedConversationsCount = Number(agg.escalatedConversations || 0);

    let containmentRatePercentage = 100;
    let escalationRatePercentage = 0;
    if (totalConversations > 0) {
      escalationRatePercentage = Math.min(
        100,
        Math.round((escalatedConversationsCount / totalConversations) * 1000) / 10,
      );
      containmentRatePercentage =
        Math.round((100 - escalationRatePercentage) * 10) / 10;
    }

    const avgResolutionTimeMinutes =
      agg.avgResolutionMinutes !== null && agg.avgResolutionMinutes !== undefined
        ? Math.round(Number(agg.avgResolutionMinutes) * 10) / 10
        : 0;

    // 4. CSAT Feedback Metrics
    const distribution = { star1: 0, star2: 0, star3: 0, star4: 0, star5: 0 };
    let sumRatings = 0;
    let totalRatings = 0;
    for (const group of feedbackGroups) {
      const count = group._count._all;
      totalRatings += count;
      sumRatings += group.rating * count;
      if (group.rating === 1) distribution.star1 += count;
      else if (group.rating === 2) distribution.star2 += count;
      else if (group.rating === 3) distribution.star3 += count;
      else if (group.rating === 4) distribution.star4 += count;
      else if (group.rating >= 5) distribution.star5 += count;
    }

    const averageRating =
      totalRatings > 0 ? Math.round((sumRatings / totalRatings) * 10) / 10 : null;

    // 5. Intent Distribution across all 9 categories
    const intentCounts: Record<string, number> = {
      refund_return: 0,
      shipping_order: 0,
      product_info: 0,
      account_issue: 0,
      technical_support: 0,
      billing_payment: 0,
      general_faq: 0,
      human_support_request: 0,
      unknown: 0,
    };

    let countedIntents = 0;
    for (const row of intentRows) {
      const count = Number(row.count || 0);
      if (row.intent && intentCounts[row.intent] !== undefined) {
        intentCounts[row.intent] += count;
        countedIntents += count;
      }
    }

    const intentBreakdown = Object.entries(intentCounts)
      .map(([intent, count]) => ({
        intent,
        label: INTENT_LABELS[intent] || intent,
        count,
        percentage: countedIntents > 0 ? Math.round((count / countedIntents) * 100) : 0,
      }))
      .sort((a, b) => b.count - a.count);

    // 6. Recent Escalations (Top 10)
    const recentEscalations = recentTickets.map((t) => {
      let durationMinutes: number | null = null;
      if (t.resolvedAt) {
        durationMinutes = Math.max(
          1,
          Math.round(
            (new Date(t.resolvedAt).getTime() - new Date(t.createdAt).getTime()) /
              (1000 * 60),
          ),
        );
      }

      return {
        id: t.id,
        subject: t.subject,
        priority: t.priority,
        status: t.status,
        customerName: t.customer?.name || 'Customer',
        customerEmail: t.customer?.email || 'N/A',
        createdAt: t.createdAt,
        resolvedAt: t.resolvedAt,
        durationMinutes,
        conversationSummary: t.conversationSummary,
      };
    });

    return {
      summary: {
        totalConversations,
        totalMessages,
        totalTickets,
        openTickets,
        inProgressTickets,
        resolvedTickets,
        containmentRatePercentage,
        escalationRatePercentage,
        avgResolutionTimeMinutes,
      },
      csat: {
        averageRating,
        totalRatings,
        distribution,
      },
      intentBreakdown,
      recentEscalations,
    };
  }
}
