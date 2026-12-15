import { Test, TestingModule } from '@nestjs/testing';
import { ProcessingStatus } from '@prisma/client';
import * as fs from 'fs';
import {
  INGEST_DOCUMENT_JOB,
  KnowledgeProcessor,
} from './knowledge.processor';
import { PrismaService } from '../prisma/prisma.service';
import { TextExtractorService } from './services/text-extractor.service';
import { TextChunkerService } from './services/text-chunker.service';
import { EmbeddingService } from './services/embedding.service';
import { RedisService } from '../common/redis/redis.service';

describe('KnowledgeProcessor', () => {
  let processor: KnowledgeProcessor;
  let prisma: any;
  let textExtractor: TextExtractorService;
  let embeddingService: EmbeddingService;

  const jobData = {
    documentId: 'doc-123',
    filePath: 'uploads/doc-123_policy.txt',
    originalFilename: 'policy.txt',
    mimetype: 'text/plain',
  };

  beforeEach(async () => {
    const prismaMock: any = {
      knowledgeDocument: {
        findUnique: jest.fn().mockResolvedValue({ id: 'doc-123' }),
        update: jest.fn().mockResolvedValue({
          id: 'doc-123',
          processingStatus: ProcessingStatus.COMPLETED,
          _count: { chunks: 1 },
        }),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
    };
    prismaMock.$transaction = jest.fn((cb: (tx: any) => any) => cb(prismaMock));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        KnowledgeProcessor,
        TextChunkerService,
        { provide: PrismaService, useValue: prismaMock },
        {
          provide: TextExtractorService,
          useValue: {
            extractText: jest.fn().mockResolvedValue({
              fullText: 'All items can be returned within 30 days for a full refund.',
              pages: [{ pageNumber: 1, text: 'All items can be returned within 30 days for a full refund.' }],
              pageCount: 1,
            }),
          },
        },
        {
          provide: EmbeddingService,
          useValue: {
            dimension: 1536,
            activeProviderName: 'openai',
            activeModelName: 'text-embedding-3-small',
            generateBatchEmbeddings: jest
              .fn()
              .mockImplementation((texts: string[]) =>
                Promise.resolve(texts.map(() => new Array(1536).fill(0.01))),
              ),
          },
        },
        {
          provide: RedisService,
          useValue: { isReady: () => false },
        },
      ],
    }).compile();

    processor = module.get<KnowledgeProcessor>(KnowledgeProcessor);
    prisma = module.get<PrismaService>(PrismaService);
    textExtractor = module.get<TextExtractorService>(TextExtractorService);
    embeddingService = module.get<EmbeddingService>(EmbeddingService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('transitions document PROCESSING -> COMPLETED with vectorized chunks and cleans up disk file', async () => {
    jest
      .spyOn(fs.promises, 'readFile')
      .mockResolvedValue(Buffer.from('All items can be returned within 30 days for a full refund.'));
    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => undefined);

    const result = await processor.processDocument(jobData);

    expect(prisma.knowledgeDocument.update).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: { id: 'doc-123' },
        data: { processingStatus: ProcessingStatus.PROCESSING, processingError: null },
      }),
    );
    expect(textExtractor.extractText).toHaveBeenCalled();
    expect(embeddingService.generateBatchEmbeddings).toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 30000,
    });
    expect(unlinkSpy).toHaveBeenCalledWith(jobData.filePath);
    expect(result?.processingStatus).toBe(ProcessingStatus.COMPLETED);
    expect(
      JSON.stringify((prisma.$executeRaw as jest.Mock).mock.calls[1]),
    ).toContain('\\"embeddingProvider\\":\\"openai\\"');
    expect(
      JSON.stringify((prisma.$executeRaw as jest.Mock).mock.calls[1]),
    ).toContain('\\"embeddingModel\\":\\"text-embedding-3-small\\"');
  });

  it('batches document_chunks inserts into multi-row SQL statements', async () => {
    jest
      .spyOn(fs.promises, 'readFile')
      .mockResolvedValue(Buffer.from('multi-chunk document'));
    jest.spyOn(fs, 'existsSync').mockReturnValue(false);

    const manyPages = Array.from({ length: 120 }, (_, i) => ({
      pageNumber: i + 1,
      text: `Page ${i + 1} policy content.`,
    }));
    (textExtractor.extractText as jest.Mock).mockResolvedValueOnce({
      fullText: 'multi',
      pages: manyPages,
      pageCount: 120,
    });

    await processor.processDocument(jobData);

    // 1 DELETE + 3 batched INSERT calls (50 + 50 + 20)
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(4);
  });

  it('marks document FAILED and clears file when final attempt fails', async () => {
    jest
      .spyOn(fs.promises, 'readFile')
      .mockResolvedValue(Buffer.from('All items can be returned within 30 days for a full refund.'));
    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => undefined);
    (embeddingService.generateBatchEmbeddings as jest.Mock).mockRejectedValueOnce(
      new Error('OpenAI rate limit'),
    );

    await expect(
      processor.processDocument(jobData, { markFailedOnThrow: true }),
    ).rejects.toThrow('OpenAI rate limit');

    expect(unlinkSpy).toHaveBeenCalledWith(jobData.filePath);
    expect(prisma.knowledgeDocument.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: 'doc-123' },
        data: {
          processingStatus: ProcessingStatus.FAILED,
          processingError: 'OpenAI rate limit',
        },
      }),
    );
  });

  it('rethrows without marking FAILED when intermediate BullMQ retry remains', async () => {
    jest
      .spyOn(fs.promises, 'readFile')
      .mockResolvedValue(Buffer.from('All items can be returned within 30 days for a full refund.'));
    (embeddingService.generateBatchEmbeddings as jest.Mock).mockRejectedValueOnce(
      new Error('Transient 429'),
    );

    await expect(
      processor.processDocument(jobData, { markFailedOnThrow: false }),
    ).rejects.toThrow('Transient 429');

    expect(prisma.knowledgeDocument.update).toHaveBeenCalledTimes(1);
  });

  it('enqueues to BullMQ queue with exponential backoff when queue is active', async () => {
    const addMock = jest.fn().mockResolvedValue({ id: jobData.documentId });
    (processor as any).queue = { add: addMock };
    (processor as any).redisService = { isReady: () => true };

    const mode = await processor.enqueueDocument(jobData);

    expect(mode).toBe('queued');
    expect(addMock).toHaveBeenCalledWith(
      INGEST_DOCUMENT_JOB,
      jobData,
      expect.objectContaining({
        jobId: jobData.documentId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
      }),
    );
  });
});
