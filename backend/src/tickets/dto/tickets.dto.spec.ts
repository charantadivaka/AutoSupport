import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { TicketPriority, TicketStatus } from '@prisma/client';
import { CreateTicketDto } from './create-ticket.dto';
import { ReplyTicketDto } from './reply-ticket.dto';
import { ResolveTicketDto } from './resolve-ticket.dto';
import { SubmitFeedbackDto } from './submit-feedback.dto';
import { TicketsQueryDto } from './tickets-query.dto';

describe('Tickets DTO validation', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });

  it('rejects invalid status or priority query filters', async () => {
    await expect(
      pipe.transform(
        { status: 'INVALID_STATUS' },
        { type: 'query', metatype: TicketsQueryDto },
      ),
    ).rejects.toThrow(BadRequestException);

    const valid = await pipe.transform(
      { status: TicketStatus.OPEN, priority: TicketPriority.HIGH },
      { type: 'query', metatype: TicketsQueryDto },
    );
    expect(valid).toEqual({
      status: TicketStatus.OPEN,
      priority: TicketPriority.HIGH,
    });
  });

  it('rejects non-integer or out-of-range CSAT ratings', async () => {
    await expect(
      pipe.transform({ rating: 'abc' }, { type: 'body', metatype: SubmitFeedbackDto }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      pipe.transform({ rating: 6 }, { type: 'body', metatype: SubmitFeedbackDto }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      pipe.transform({ rating: 3.5 }, { type: 'body', metatype: SubmitFeedbackDto }),
    ).rejects.toThrow(BadRequestException);

    const valid = await pipe.transform(
      { rating: 5, comment: '' },
      { type: 'body', metatype: SubmitFeedbackDto },
    );
    expect(valid).toEqual({ rating: 5, comment: '' });
  });

  it('rejects empty reply or resolutionNotes payloads', async () => {
    await expect(
      pipe.transform({ content: '' }, { type: 'body', metatype: ReplyTicketDto }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      pipe.transform({ resolutionNotes: '' }, { type: 'body', metatype: ResolveTicketDto }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects whitespace-only or oversized CreateTicketDto fields and trims valid text', async () => {
    await expect(
      pipe.transform(
        { subject: '   ', description: 'Valid description' },
        { type: 'body', metatype: CreateTicketDto },
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      pipe.transform(
        { subject: 'x'.repeat(201), description: 'Valid description' },
        { type: 'body', metatype: CreateTicketDto },
      ),
    ).rejects.toThrow(BadRequestException);

    const valid = await pipe.transform(
      { subject: '  Broken item  ', description: '  Arrived cracked  ' },
      { type: 'body', metatype: CreateTicketDto },
    );
    expect(valid.subject).toBe('Broken item');
    expect(valid.description).toBe('Arrived cracked');
  });
});
