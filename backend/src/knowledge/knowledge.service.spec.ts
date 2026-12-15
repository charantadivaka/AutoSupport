import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ProcessingStatus } from '@prisma/client';
import * as fs from 'fs';
import { KnowledgeService, fuseHybridRanks } from './knowledge.service';
import { KnowledgeProcessor } from './knowledge.processor';
import { PrismaService } from '../prisma/prisma.service';
import { EmbeddingService } from './services/embedding.service';

describe('KnowledgeService', () => {
  let service: KnowledgeService;
  let prisma: PrismaService;
  let knowledgeProcessor: KnowledgeProcessor;
  let embeddingService: EmbeddingService;

  const mockAdminId = 'admin-uuid-1';
  const mockDoc = {
    id: 'doc-123',
    title: 'Return Policy',
    originalFilename: 'policy.txt',
    filePath: 'uploads/policy.txt',
    processingStatus: ProcessingStatus.PENDING,
    createdBy: mockAdminId,
    createdAt: new Date(),
    updatedAt: new Date(),
    _count: { chunks: 0 },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        KnowledgeService,
        {
          provide: PrismaService,
          useValue: {
            knowledgeDocument: {
              create: jest.fn(),
              findMany: jest.fn(),
              findUnique: jest.fn(),
              update: jest.fn(),
              delete: jest.fn(),
              count: jest.fn().mockResolvedValue(1),
            },
            documentChunk: {
              create: jest.fn(),
              findMany: jest.fn(),
            },
            $executeRaw: jest.fn().mockResolvedValue(1),
            $queryRaw: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: KnowledgeProcessor,
          useValue: {
            enqueueDocument: jest.fn().mockResolvedValue('queued'),
          },
        },
        {
          provide: EmbeddingService,
          useValue: {
            dimension: 1536,
            generateEmbedding: jest.fn().mockResolvedValue(new Array(1536).fill(0.01)),
          },
        },
      ],
    }).compile();

    service = module.get<KnowledgeService>(KnowledgeService);
    prisma = module.get<PrismaService>(PrismaService);
    knowledgeProcessor = module.get<KnowledgeProcessor>(KnowledgeProcessor);
    embeddingService = module.get<EmbeddingService>(EmbeddingService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('uploadDocument', () => {
    it('should create PENDING document and enqueue async ingestion job', async () => {
      const mockFile: Express.Multer.File = {
        fieldname: 'file',
        originalname: 'policy.txt',
        encoding: '7bit',
        mimetype: 'text/plain',
        size: 1024,
        buffer: Buffer.from('All items can be returned within 30 days for a full refund.'),
        stream: null as any,
        destination: '',
        filename: '',
        path: '',
      };

      const writeSpy = jest.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
      (prisma.knowledgeDocument.create as jest.Mock).mockResolvedValue(mockDoc);

      const result = await service.uploadDocument(mockFile, 'Return Policy', mockAdminId);

      expect(writeSpy).toHaveBeenCalled();
      expect(prisma.knowledgeDocument.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            processingStatus: ProcessingStatus.PENDING,
          }),
        }),
      );
      expect(knowledgeProcessor.enqueueDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          originalFilename: 'policy.txt',
          mimetype: 'text/plain',
        }),
      );
      expect(result.processingStatus).toBe(ProcessingStatus.PENDING);
      writeSpy.mockRestore();
    });

    it('should mark document FAILED if enqueueing throws', async () => {
      const mockFile: Express.Multer.File = {
        fieldname: 'file',
        originalname: 'policy.txt',
        encoding: '7bit',
        mimetype: 'text/plain',
        size: 1024,
        buffer: Buffer.from('All items can be returned within 30 days for a full refund.'),
        stream: null as any,
        destination: '',
        filename: '',
        path: '',
      };

      const writeSpy = jest.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
      (prisma.knowledgeDocument.create as jest.Mock).mockResolvedValue(mockDoc);
      (knowledgeProcessor.enqueueDocument as jest.Mock).mockRejectedValueOnce(
        new Error('Redis queue unavailable'),
      );

      await expect(
        service.uploadDocument(mockFile, 'Return Policy', mockAdminId),
      ).rejects.toThrow(BadRequestException);

      expect(prisma.knowledgeDocument.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            processingStatus: ProcessingStatus.FAILED,
            processingError: 'Redis queue unavailable',
          }),
        }),
      );
      writeSpy.mockRestore();
    });

    it('should reject files exceeding 10MB', async () => {
      const largeFile: Express.Multer.File = {
        fieldname: 'file',
        originalname: 'huge.pdf',
        encoding: '7bit',
        mimetype: 'application/pdf',
        size: 15 * 1024 * 1024, // 15MB
        buffer: Buffer.alloc(100),
        stream: null as any,
        destination: '',
        filename: '',
        path: '',
      };

      await expect(
        service.uploadDocument(largeFile, 'Huge Document', mockAdminId),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('searchSimilarChunks', () => {
    it('should call embedding service and return pgvector matches', async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          id: 'chunk-1',
          documentId: 'doc-123',
          chunkIndex: 0,
          content: '30-day return policy',
          pageNumber: 1,
          similarityScore: '0.8950',
          documentTitle: 'Return Policy',
          originalFilename: 'policy.txt',
        },
      ]);

      const results = await service.searchSimilarChunks('refund policy', 2, 0.5);

      expect(embeddingService.generateEmbedding).toHaveBeenCalledWith('refund policy');
      expect(results).toHaveLength(1);
      expect(results[0].similarityScore).toBe(0.895);
      expect(results[0].documentTitle).toBe('Return Policy');
    });

    it('should execute hybrid pgvector + tsvector RRF SQL query without bypassing threshold', async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          id: 'chunk-hybrid',
          documentId: 'doc-123',
          chunkIndex: 0,
          content: 'Error ERR-5002 requires cache reset.',
          pageNumber: 2,
          similarityScore: '0.8420',
          vectorScore: '0.7500',
          keywordScore: '0.2629',
          rrfScore: '0.032787',
          documentTitle: 'Troubleshooting Guide',
          originalFilename: 'troubleshooting.pdf',
        },
      ]);

      const results = await service.searchSimilarChunks('error ERR-5002', 4, 0.5);

      expect(embeddingService.generateEmbedding).toHaveBeenCalledWith('error ERR-5002');
      const sqlCallArgs = (prisma.$queryRaw as jest.Mock).mock.calls[0];
      const sqlText = Array.isArray(sqlCallArgs[0]) ? sqlCallArgs[0].join(' ') : String(sqlCallArgs[0]);
      expect(sqlText).toContain('websearch_to_tsquery');
      expect(sqlText).toContain('ts_rank_cd');
      expect(sqlText).toContain('<=>');
      expect(sqlText).toContain('WHERE "similarityScore" >=');
      expect(sqlText).not.toContain('OR f.keyword_score > 0');
      expect(results[0].vectorScore).toBe(0.75);
      expect(results[0].keywordScore).toBe(0.2629);
      expect(results[0].rrfScore).toBeCloseTo(0.032787, 6);
    });

    it('should enforce threshold in keyword RRF fallback and filter weak single-word matches', async () => {
      (prisma.$queryRaw as jest.Mock)
        .mockRejectedValueOnce(new Error('pgvector unavailable'))
        .mockRejectedValueOnce(new Error('pgvector unavailable'));
      (prisma.documentChunk.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'chunk-weak',
          documentId: 'doc-1',
          chunkIndex: 0,
          content: 'Error troubleshooting overview.',
          pageNumber: 1,
          document: { title: 'Guide', originalFilename: 'guide.txt' },
        },
        {
          id: 'chunk-exact',
          documentId: 'doc-1',
          chunkIndex: 1,
          content: 'Error ERR-5002 occurs during TLS handshake reset.',
          pageNumber: 2,
          document: { title: 'Guide', originalFilename: 'guide.txt' },
        },
      ]);

      // At threshold 0.5, chunk-weak (1/3 terms = 0.3333) is excluded while chunk-exact (3/3 = 1.0) passes
      const strictResults = await service.searchSimilarChunks('error err-5002 reset', 2, 0.5);
      expect(strictResults).toHaveLength(1);
      expect(strictResults[0].id).toBe('chunk-exact');
      expect(strictResults[0].similarityScore).toBe(1);

      // At threshold 0.3, both appear ranked by RRF with honest term-overlap scores
      const looseResults = await service.searchSimilarChunks('error err-5002 reset', 2, 0.3);
      expect(looseResults).toHaveLength(2);
      expect(looseResults[0].id).toBe('chunk-exact');
      expect(looseResults[1].similarityScore).toBeCloseTo(0.3333, 4);
      expect(looseResults[0].rrfScore).toBeGreaterThan(looseResults[1].rrfScore ?? 0);
    });

    it('should reject unrelated queries sharing a single incidental word in fallback when below RAG threshold', async () => {
      (prisma.$queryRaw as jest.Mock).mockRejectedValueOnce(new Error('pgvector unavailable'));
      (prisma.documentChunk.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'chunk-policy',
          documentId: 'doc-1',
          chunkIndex: 0,
          content: 'Standard returns and refunds are processed within 5 business days.',
          pageNumber: 1,
          document: { title: 'Return Policy', originalFilename: 'policy.txt' },
        },
      ]);

      const results = await service.searchSimilarChunks(
        'Can I get a refund for Mars spaceship rocket fuel?',
        4,
        0.45,
      );
      expect(results).toEqual([]);
    });
  });

  describe('fuseHybridRanks (RRF)', () => {
    it('boosts documents appearing in both vector and keyword rankings', () => {
      const fused = fuseHybridRanks(
        [
          { id: 'vec-only-1', score: 0.91 },
          { id: 'both', score: 0.78 },
        ],
        [
          { id: 'kw-only-1', score: 0.85 },
          { id: 'both', score: 0.72 },
        ],
      );

      expect(fused.get('both')!.rrfScore).toBeGreaterThan(fused.get('vec-only-1')!.rrfScore);
      expect(fused.get('both')!.rrfScore).toBeGreaterThan(fused.get('kw-only-1')!.rrfScore);
    });
  });

  describe('findAllDocuments', () => {
    it('returns paginated knowledge documents and total count', async () => {
      (prisma.knowledgeDocument.findMany as jest.Mock).mockResolvedValue([mockDoc]);
      (prisma.knowledgeDocument.count as jest.Mock).mockResolvedValue(1);

      const res = await service.findAllDocuments({ page: 1, limit: 10 });

      expect(prisma.knowledgeDocument.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 0,
          take: 10,
        }),
      );
      expect(res.data).toHaveLength(1);
      expect(res.meta.total).toBe(1);
      expect(res.meta.totalPages).toBe(1);
    });
  });

  describe('deleteDocument', () => {
    it('should throw NotFoundException if document does not exist', async () => {
      (prisma.knowledgeDocument.findUnique as jest.Mock).mockResolvedValue(null);

      await expect(service.deleteDocument('non-existent')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should delete document and cascade chunks', async () => {
      (prisma.knowledgeDocument.findUnique as jest.Mock).mockResolvedValue(mockDoc);
      (prisma.knowledgeDocument.delete as jest.Mock).mockResolvedValue(mockDoc);

      const result = await service.deleteDocument(mockDoc.id);
      expect(prisma.knowledgeDocument.delete).toHaveBeenCalledWith({
        where: { id: mockDoc.id },
      });
      expect(result.message).toContain('deleted successfully');
    });
  });
});
