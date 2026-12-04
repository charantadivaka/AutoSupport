import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as request from 'supertest';
import * as bcrypt from 'bcryptjs';
import { Role } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { configureE2eApp } from './e2e-app.helper';

const RUN_REAL_DB_E2E = process.env.E2E_REQUIRE_DB === 'true';
const describeIfDb = RUN_REAL_DB_E2E ? describe : describe.skip;

describeIfDb('Full-Stack DB + pgvector + Redis E2E (Supertest)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  const runSuffix = `${Date.now()}`;
  const customerAEmail = `e2e-custa-${runSuffix}@example.com`;
  const customerBEmail = `e2e-custb-${runSuffix}@example.com`;
  const agentEmail = `e2e-agent-${runSuffix}@example.com`;
  const adminEmail = `e2e-admin-${runSuffix}@example.com`;

  let uploadedDocId: string | null = null;
  let conversationId: string | null = null;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = configureE2eApp(moduleFixture.createNestApplication());
    await app.init();

    prisma = moduleFixture.get<PrismaService>(PrismaService);
    const passwordHash = await bcrypt.hash('Password123!', 10);

    await prisma.user.createMany({
      data: [
        { name: 'E2E Agent', email: agentEmail, passwordHash, role: Role.AGENT },
        { name: 'E2E Admin', email: adminEmail, passwordHash, role: Role.ADMIN },
      ],
    });
  });

  afterAll(async () => {
    if (prisma) {
      if (uploadedDocId) {
        await prisma.knowledgeDocument.deleteMany({ where: { id: uploadedDocId } });
      }
      if (conversationId) {
        await prisma.conversation.deleteMany({ where: { id: conversationId } });
      }
      await prisma.user.deleteMany({
        where: { email: { in: [customerAEmail, customerBEmail, agentEmail, adminEmail] } },
      });
    }
    if (app) {
      await app.close();
    }
  });

  it('verifies PostgreSQL + Redis health, KB BullMQ ingestion, hybrid pgvector+tsvector search, RAG chat, IDOR, tickets & analytics', async () => {
    // 1. Live Health check (PostgreSQL + Redis)
    const healthRes = await request(app.getHttpServer()).get('/api/health').expect(200);
    expect(healthRes.body.status).toBe('ok');
    expect(healthRes.body.database.database).toBe('connected');
    expect(healthRes.body.redis.redis).toBe('connected');

    // 2. Registration lockdown & role logins
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({
        name: 'Bad Actor',
        email: `bad-${runSuffix}@example.com`,
        password: 'Password123!',
        role: 'ADMIN',
      })
      .expect(400);

    const custAReg = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ name: 'E2E Customer A', email: customerAEmail, password: 'Password123!' })
      .expect(201);
    const custAToken = custAReg.body.accessToken as string;

    const custBReg = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ name: 'E2E Customer B', email: customerBEmail, password: 'Password123!' })
      .expect(201);
    const custBToken = custBReg.body.accessToken as string;

    const agentLogin = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: agentEmail, password: 'Password123!' })
      .expect(200);
    const agentToken = agentLogin.body.accessToken as string;

    const adminLogin = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: adminEmail, password: 'Password123!' })
      .expect(200);
    const adminToken = adminLogin.body.accessToken as string;

    // 3. Admin uploads document -> 202 Accepted -> poll until BullMQ finishes -> hybrid search finds ERR-5002
    const policyText =
      'Return Policy & Error ERR-5002 Troubleshooting: All purchases have a 30-day return window. For error ERR-5002, reset your session cache.';
    const uploadRes = await request(app.getHttpServer())
      .post('/api/knowledge/documents')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('title', `E2E Policy ${runSuffix}`)
      .attach('file', Buffer.from(policyText, 'utf8'), 'e2e-policy.txt')
      .expect(202);

    uploadedDocId = uploadRes.body.id as string;
    expect(uploadRes.body.processingStatus).toBe('PENDING');

    let docStatus = uploadRes.body.processingStatus as string;
    for (let i = 0; i < 30 && (docStatus === 'PENDING' || docStatus === 'PROCESSING'); i++) {
      await new Promise((r) => setTimeout(r, 250));
      const pollRes = await request(app.getHttpServer())
        .get(`/api/knowledge/documents/${uploadedDocId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      docStatus = pollRes.body.processingStatus;
    }
    expect(docStatus).toBe('COMPLETED');

    const searchRes = await request(app.getHttpServer())
      .post('/api/knowledge/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: 'ERR-5002 session cache', limit: 3, threshold: 0.2 })
      .expect(201);
    expect(searchRes.body.length).toBeGreaterThan(0);
    expect(searchRes.body[0].content).toContain('ERR-5002');

    // 4. Customer A chats with grounded RAG -> Customer B blocked (403 IDOR)
    const convRes = await request(app.getHttpServer())
      .post('/api/conversations')
      .set('Authorization', `Bearer ${custAToken}`)
      .send({ initialMessage: 'What is your 30-day return policy?' })
      .expect(201);
    conversationId = convRes.body.id as string;
    expect(convRes.body.messages.some((m: any) => m.sender === 'AI')).toBe(true);

    await request(app.getHttpServer())
      .get(`/api/conversations/${conversationId}`)
      .set('Authorization', `Bearer ${custBToken}`)
      .expect(403);

    // 5. Escalation + Redis Idempotency-Key + Agent Claim/Reply/Resolve + CSAT
    const idemKey = `ci-e2e-${runSuffix}`;
    const ticketRes = await request(app.getHttpServer())
      .post('/api/tickets')
      .set('Authorization', `Bearer ${custAToken}`)
      .set('Idempotency-Key', idemKey)
      .send({
        conversationId,
        subject: 'E2E Escalation',
        description: 'Need agent follow-up',
        category: 'refund_return',
      })
      .expect(201);
    const ticketId = ticketRes.body.id as string;

    const replayRes = await request(app.getHttpServer())
      .post('/api/tickets')
      .set('Authorization', `Bearer ${custAToken}`)
      .set('Idempotency-Key', idemKey)
      .send({
        conversationId,
        subject: 'E2E Escalation',
        description: 'Need agent follow-up',
        category: 'refund_return',
      })
      .expect(201);
    expect(replayRes.headers['x-idempotency-replayed']).toBe('true');

    const claimRes = await request(app.getHttpServer())
      .patch(`/api/tickets/${ticketId}/claim`)
      .set('Authorization', `Bearer ${agentToken}`)
      .expect(200);
    expect(claimRes.body.status).toBe('IN_PROGRESS');
    expect(claimRes.body.conversation?.messages?.length).toBeGreaterThan(0);

    await request(app.getHttpServer())
      .post(`/api/tickets/${ticketId}/reply`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ content: 'Helping you with this ticket now.' })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/tickets/${ticketId}/resolve`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ resolutionNotes: 'Resolved in E2E suite.' })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/tickets/${ticketId}/feedback`)
      .set('Authorization', `Bearer ${custAToken}`)
      .send({ rating: 5, comment: 'Great support!' })
      .expect(201);

    // 6. Admin Analytics aggregates real Postgres rows
    const analyticsRes = await request(app.getHttpServer())
      .get('/api/analytics/overview')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(analyticsRes.body.intentBreakdown).toHaveLength(9);
    expect(analyticsRes.body.summary.totalTickets).toBeGreaterThanOrEqual(1);
  });
});
