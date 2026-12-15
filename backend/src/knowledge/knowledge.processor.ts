import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job, Queue, Worker, ConnectionOptions } from 'bullmq';
import * as fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { Prisma, ProcessingStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../common/redis/redis.service';
import { TextExtractorService } from './services/text-extractor.service';
import { TextChunkerService } from './services/text-chunker.service';
import { EmbeddingService } from './services/embedding.service';

export const KNOWLEDGE_INGESTION_QUEUE = 'knowledge-ingestion';
export const INGEST_DOCUMENT_JOB = 'ingest-document';
export const DEFAULT_INGEST_ATTEMPTS = 3;
const CHUNK_INSERT_BATCH_SIZE = 50;
const INGEST_TX_TIMEOUT_MS = 30000;

export interface KnowledgeIngestionJobData {
  documentId: string;
  filePath: string;
  originalFilename: string;
  mimetype: string;
}

@Injectable()
export class KnowledgeProcessor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KnowledgeProcessor.name);
  private queue: Queue<KnowledgeIngestionJobData> | null = null;
  private worker: Worker<KnowledgeIngestionJobData> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly textExtractor: TextExtractorService,
    private readonly textChunker: TextChunkerService,
    private readonly embeddingService: EmbeddingService,
    @Optional() private readonly redisService?: RedisService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    const redisUrl =
      this.configService?.get<string>('REDIS_URL') ?? process.env.REDIS_URL;
    const isTestEnv =
      (this.configService?.get<string>('NODE_ENV') ?? process.env.NODE_ENV) === 'test';
    const allowRedisInTest =
      (this.configService?.get<string>('ENABLE_REDIS_IN_TEST') ??
        process.env.ENABLE_REDIS_IN_TEST) === 'true';

    if ((isTestEnv && !allowRedisInTest) || !redisUrl) {
      this.logger.log(
        'BullMQ worker not started (REDIS_URL unconfigured or test mode); using async in-process fallback',
      );
      return;
    }

    const connection = this.buildConnectionOptions(redisUrl);
    this.queue = new Queue<KnowledgeIngestionJobData>(KNOWLEDGE_INGESTION_QUEUE, {
      connection,
      defaultJobOptions: {
        attempts: DEFAULT_INGEST_ATTEMPTS,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: 50,
        removeOnFail: 100,
      },
    });
    this.queue.on('error', (err) => {
      this.logger.warn(`BullMQ queue Redis error: ${err.message}`);
    });

    this.worker = new Worker<KnowledgeIngestionJobData>(
      KNOWLEDGE_INGESTION_QUEUE,
      async (job: Job<KnowledgeIngestionJobData>) => {
        const maxAttempts = job.opts.attempts ?? DEFAULT_INGEST_ATTEMPTS;
        const willRetry = job.attemptsMade + 1 < maxAttempts;
        await this.processDocument(job.data, { markFailedOnThrow: !willRetry });
      },
      {
        connection,
        concurrency: 2,
      },
    );

    this.worker.on('error', (err) => {
      this.logger.warn(`BullMQ worker Redis error: ${err.message}`);
    });

    this.worker.on('completed', (job) => {
      this.logger.log(`BullMQ job ${job.id} completed for document ${job.data.documentId}`);
    });

    this.worker.on('failed', (job, err) => {
      this.logger.error(
        `BullMQ job ${job?.id ?? 'unknown'} failed (attempt ${job?.attemptsMade ?? 0}): ${err.message}`,
      );
    });

    this.logger.log(`BullMQ worker initialized for queue "${KNOWLEDGE_INGESTION_QUEUE}"`);
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled([
      this.worker?.close(),
      this.queue?.close(),
    ]);
    this.worker = null;
    this.queue = null;
  }

  private buildConnectionOptions(redisUrl: string): ConnectionOptions {
    const parsed = new URL(redisUrl);
    const dbSegment = parsed.pathname.replace('/', '');
    const db = dbSegment ? Number(dbSegment) : undefined;
    return {
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 6379,
      username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      db: Number.isFinite(db) ? db : undefined,
      maxRetriesPerRequest: null,
      ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
    };
  }

  async enqueueDocument(
    jobData: KnowledgeIngestionJobData,
  ): Promise<'queued' | 'background_fallback'> {
    if (this.queue && this.redisService?.isReady()) {
      await this.queue.add(INGEST_DOCUMENT_JOB, jobData, {
        jobId: jobData.documentId,
        attempts: DEFAULT_INGEST_ATTEMPTS,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
      });
      this.logger.log(`Enqueued document ${jobData.documentId} to BullMQ`);
      return 'queued';
    }

    setImmediate(() => {
      void this.processDocument(jobData, { markFailedOnThrow: true }).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `Fallback background ingestion failed for ${jobData.documentId}: ${message}`,
        );
      });
    });
    return 'background_fallback';
  }

  async processDocument(
    jobData: KnowledgeIngestionJobData,
    options: { markFailedOnThrow?: boolean } = {},
  ) {
    const markFailedOnThrow = options.markFailedOnThrow ?? true;
    const { documentId, filePath, originalFilename, mimetype } = jobData;

    const existing = await this.prisma.knowledgeDocument.findUnique({
      where: { id: documentId },
      select: { id: true },
    });
    if (!existing) {
      this.logger.warn(`Skipping ingestion: document ${documentId} no longer exists`);
      return null;
    }

    await this.prisma.knowledgeDocument.update({
      where: { id: documentId },
      data: {
        processingStatus: ProcessingStatus.PROCESSING,
        processingError: null,
      },
    });

    try {
      const fileBuffer = await fs.promises.readFile(filePath);

      const extracted = await this.textExtractor.extractText(
        fileBuffer,
        originalFilename,
        mimetype,
      );

      const chunks = this.textChunker.chunkDocument(extracted);
      if (chunks.length === 0) {
        throw new Error('No text content could be extracted from the document');
      }

      const embeddings = await this.embeddingService.generateBatchEmbeddings(
        chunks.map((c) => c.content),
      );

      if (embeddings.length !== chunks.length) {
        throw new Error(
          `Embedding count mismatch: expected ${chunks.length}, received ${embeddings.length}`,
        );
      }

      for (let i = 0; i < chunks.length; i++) {
        const embedding = embeddings[i];
        if (!Array.isArray(embedding) || embedding.length !== this.embeddingService.dimension) {
          throw new Error(
            `Invalid embedding dimension for chunk ${chunks[i].chunkIndex}: expected ${this.embeddingService.dimension}, got ${embedding?.length ?? 0}`,
          );
        }
      }

      const updatedDoc = await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`
            DELETE FROM "document_chunks" WHERE "documentId" = ${documentId}::uuid;
          `;

          for (let offset = 0; offset < chunks.length; offset += CHUNK_INSERT_BATCH_SIZE) {
            const batchEnd = Math.min(offset + CHUNK_INSERT_BATCH_SIZE, chunks.length);
            const valueTuples: Prisma.Sql[] = [];

            const embeddingProvider =
              this.embeddingService.activeProviderName ?? 'mock';
            const embeddingModel =
              this.embeddingService.activeModelName ?? 'unknown';

            for (let i = offset; i < batchEnd; i++) {
              const chunk = chunks[i];
              const embedding = embeddings[i];
              const chunkId = uuidv4();
              const vectorStr = `[${embedding.join(',')}]`;
              const enrichedMetadata = {
                ...chunk.metadata,
                embeddingProvider,
                embeddingModel,
              };

              valueTuples.push(
                Prisma.sql`(
                  ${chunkId}::uuid,
                  ${documentId}::uuid,
                  ${chunk.chunkIndex},
                  ${chunk.content},
                  ${chunk.pageNumber},
                  ${vectorStr}::vector,
                  ${JSON.stringify(enrichedMetadata)}::jsonb,
                  NOW()
                )`,
              );
            }

            await tx.$executeRaw`
              INSERT INTO "document_chunks" (
                "id", "documentId", "chunkIndex", "content", "pageNumber", "embedding", "metadata", "createdAt"
              ) VALUES ${Prisma.join(valueTuples)};
            `;
          }

          return tx.knowledgeDocument.update({
            where: { id: documentId },
            data: {
              processingStatus: ProcessingStatus.COMPLETED,
              processingError: null,
            },
            include: {
              _count: { select: { chunks: true } },
            },
          });
        },
        { timeout: INGEST_TX_TIMEOUT_MS },
      );

      this.cleanupDiskFile(filePath);
      this.logger.log(
        `Successfully ingested document ${documentId}: ${chunks.length} chunks indexed with vectors`,
      );

      return updatedDoc;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      this.logger.error(`Document processing failed for ${documentId}: ${errorMessage}`);

      if (markFailedOnThrow) {
        this.cleanupDiskFile(filePath);
        await this.prisma.knowledgeDocument.update({
          where: { id: documentId },
          data: {
            processingStatus: ProcessingStatus.FAILED,
            processingError: errorMessage,
          },
        });
      }

      throw err;
    }
  }

  private cleanupDiskFile(filePath: string): void {
    if (!fs.existsSync(filePath)) {
      return;
    }
    try {
      fs.unlinkSync(filePath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to clean up file ${filePath}: ${message}`);
    }
  }
}
