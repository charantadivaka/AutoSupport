import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { ProcessingStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { EmbeddingService } from './services/embedding.service';
import { KnowledgeProcessor } from './knowledge.processor';
import { assertSafeUpload } from './services/file-upload.validator';
import {
  PaginationQueryDto,
  buildPaginatedResponse,
  normalizePagination,
} from '../common/dto/pagination-query.dto';

export interface RetrievedChunk {
  id: string;
  documentId: string;
  chunkIndex: number;
  content: string;
  pageNumber: number | null;
  similarityScore: number;
  vectorScore?: number;
  keywordScore?: number;
  rrfScore?: number;
  documentTitle: string;
  originalFilename: string;
}

const RRF_K = 60;

export function fuseHybridRanks(
  vectorRanked: Array<{ id: string; score: number }>,
  keywordRanked: Array<{ id: string; score: number }>,
  k = RRF_K,
): Map<string, { rrfScore: number; vectorScore: number; keywordScore: number }> {
  const fused = new Map<
    string,
    { rrfScore: number; vectorScore: number; keywordScore: number }
  >();

  vectorRanked.forEach((item, idx) => {
    const rank = idx + 1;
    const prev = fused.get(item.id) ?? { rrfScore: 0, vectorScore: 0, keywordScore: 0 };
    fused.set(item.id, {
      ...prev,
      vectorScore: item.score,
      rrfScore: prev.rrfScore + 1 / (k + rank),
    });
  });

  keywordRanked.forEach((item, idx) => {
    const rank = idx + 1;
    const prev = fused.get(item.id) ?? { rrfScore: 0, vectorScore: 0, keywordScore: 0 };
    fused.set(item.id, {
      ...prev,
      keywordScore: item.score,
      rrfScore: prev.rrfScore + 1 / (k + rank),
    });
  });

  return fused;
}

@Injectable()
export class KnowledgeService {
  private readonly logger = new Logger(KnowledgeService.name);
  private readonly uploadDir = path.join(process.cwd(), 'uploads');

  constructor(
    private readonly prisma: PrismaService,
    private readonly embeddingService: EmbeddingService,
    private readonly knowledgeProcessor: KnowledgeProcessor,
  ) {
    if (!fs.existsSync(this.uploadDir)) {
      fs.mkdirSync(this.uploadDir, { recursive: true });
    }
  }

  async uploadDocument(
    file: Express.Multer.File,
    title: string,
    adminId: string,
  ) {
    assertSafeUpload(file);

    const fileId = uuidv4();
    const safeFilename = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = path.join(this.uploadDir, `${fileId}_${safeFilename}`);

    // Persist file buffer to local disk storage for worker processing
    await fs.promises.writeFile(storagePath, file.buffer);

    // 1. Create KnowledgeDocument record in PENDING status
    const document = await this.prisma.knowledgeDocument.create({
      data: {
        id: fileId,
        title: title ? title.trim() : file.originalname,
        originalFilename: file.originalname,
        filePath: storagePath,
        processingStatus: ProcessingStatus.PENDING,
        createdBy: adminId,
      },
      include: {
        _count: { select: { chunks: true } },
      },
    });

    try {
      const dispatchMode = await this.knowledgeProcessor.enqueueDocument({
        documentId: document.id,
        filePath: storagePath,
        originalFilename: file.originalname,
        mimetype: file.mimetype,
      });

      this.logger.log(
        `Document ${document.id} accepted (${ProcessingStatus.PENDING}) via ${dispatchMode}`,
      );
      return document;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to enqueue document ${document.id}: ${message}`);

      if (fs.existsSync(storagePath)) {
        try {
          fs.unlinkSync(storagePath);
        } catch (unlinkErr) {
          const unlinkMessage =
            unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr);
          this.logger.warn(`Failed to clean up file ${storagePath}: ${unlinkMessage}`);
        }
      }

      await this.prisma.knowledgeDocument.update({
        where: { id: document.id },
        data: {
          processingStatus: ProcessingStatus.FAILED,
          processingError: message,
        },
      });

      throw new BadRequestException(`Failed to queue document ingestion: ${message}`);
    }
  }

  async searchSimilarChunks(
    query: string,
    limit = 4,
    threshold = 0.5,
  ): Promise<RetrievedChunk[]> {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return [];
    }

    const queryEmbedding = await this.embeddingService.generateEmbedding(trimmedQuery);
    const vectorStr = `[${queryEmbedding.join(',')}]`;
    const candidateLimit = Math.max(limit * 5, 20);
    const vectorCandidateLimit = Math.max(limit * 6, 30);

    try {
      // Hybrid Search: query HNSW index directly on document_chunks, fuse with GIN tsvector via RRF,
      // then enforce document completion status and threshold in the outer join.
      const rawResults: any[] = await this.prisma.$queryRaw`
        WITH vector_candidates AS (
          SELECT
            dc.id,
            (1 - (dc.embedding <=> ${vectorStr}::vector))::float AS vector_score,
            ROW_NUMBER() OVER (ORDER BY dc.embedding <=> ${vectorStr}::vector ASC) AS vector_rank
          FROM "document_chunks" dc
          WHERE dc.embedding IS NOT NULL
          ORDER BY dc.embedding <=> ${vectorStr}::vector ASC
          LIMIT ${vectorCandidateLimit}
        ),
        tsq AS (
          SELECT websearch_to_tsquery('english', ${trimmedQuery}) AS q
        ),
        keyword_candidates AS (
          SELECT
            dc.id,
            ts_rank_cd(to_tsvector('english', dc.content), tsq.q)::float AS keyword_score,
            ROW_NUMBER() OVER (
              ORDER BY ts_rank_cd(to_tsvector('english', dc.content), tsq.q) DESC
            ) AS keyword_rank
          FROM "document_chunks" dc
          JOIN "knowledge_documents" kd ON dc."documentId" = kd.id
          CROSS JOIN tsq
          WHERE kd."processingStatus" = 'COMPLETED'
            AND to_tsvector('english', dc.content) @@ tsq.q
          ORDER BY keyword_score DESC
          LIMIT ${candidateLimit}
        ),
        fused AS (
          SELECT
            COALESCE(vc.id, kc.id) AS id,
            COALESCE(vc.vector_score, 0)::float AS vector_score,
            COALESCE(kc.keyword_score, 0)::float AS keyword_score,
            (
              COALESCE(1.0 / (${RRF_K}::float + vc.vector_rank), 0.0) +
              COALESCE(1.0 / (${RRF_K}::float + kc.keyword_rank), 0.0)
            )::float AS rrf_score
          FROM vector_candidates vc
          FULL OUTER JOIN keyword_candidates kc ON vc.id = kc.id
        ),
        scored AS (
          SELECT
            dc.id,
            dc."documentId",
            dc."chunkIndex",
            dc.content,
            dc."pageNumber",
            (
              CASE
                WHEN dc.embedding IS NOT NULL
                THEN GREATEST(0.0, (1 - (dc.embedding <=> ${vectorStr}::vector))::float)
                ELSE 0.0
              END
            )::float AS "vectorScore",
            f.keyword_score::float AS "keywordScore",
            LEAST(
              0.99,
              GREATEST(
                0.0,
                (
                  CASE
                    WHEN dc.embedding IS NOT NULL
                    THEN GREATEST(0.0, (1 - (dc.embedding <=> ${vectorStr}::vector))::float)
                    ELSE 0.0
                  END
                ) + LEAST(0.30, f.keyword_score * 0.35)
              )
            )::float AS "similarityScore",
            f.rrf_score AS "rrfScore",
            dc.metadata->>'embeddingProvider' AS "embeddingProvider",
            kd.title AS "documentTitle",
            kd."originalFilename"
          FROM fused f
          JOIN "document_chunks" dc ON f.id = dc.id
          JOIN "knowledge_documents" kd ON dc."documentId" = kd.id
          WHERE kd."processingStatus" = 'COMPLETED'
        )
        SELECT *
        FROM scored
        WHERE "similarityScore" >= ${threshold}
        ORDER BY "rrfScore" DESC, "similarityScore" DESC
        LIMIT ${limit};
      `;

      const activeEmbeddingProvider = this.embeddingService.activeProviderName;
      if (
        activeEmbeddingProvider &&
        rawResults.some(
          (r) => r.embeddingProvider && r.embeddingProvider !== activeEmbeddingProvider,
        )
      ) {
        this.logger.warn(
          `Embedding provider mismatch detected during retrieval (active=${activeEmbeddingProvider}); consider re-indexing mismatched knowledge documents.`,
        );
      }

      return rawResults.map((r) => ({
        id: r.id,
        documentId: r.documentId,
        chunkIndex: r.chunkIndex,
        content: r.content,
        pageNumber: r.pageNumber,
        similarityScore: Number(Number(r.similarityScore).toFixed(4)),
        ...(r.vectorScore !== undefined && r.vectorScore !== null
          ? { vectorScore: Number(Number(r.vectorScore).toFixed(4)) }
          : {}),
        ...(r.keywordScore !== undefined && r.keywordScore !== null
          ? { keywordScore: Number(Number(r.keywordScore).toFixed(4)) }
          : {}),
        ...(r.rrfScore !== undefined && r.rrfScore !== null
          ? { rrfScore: Number(Number(r.rrfScore).toFixed(6)) }
          : {}),
        documentTitle: r.documentTitle,
        originalFilename: r.originalFilename,
      }));
    } catch (err: any) {
      this.logger.warn(
        `Hybrid pgvector/tsvector query failed: ${err.message}. Using in-memory keyword RRF fallback.`,
      );

      // In-memory fallback retrieval
      const chunks = await this.prisma.documentChunk.findMany({
        where: {
          document: { processingStatus: ProcessingStatus.COMPLETED },
        },
        include: {
          document: { select: { title: true, originalFilename: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 500,
      });

      const queryTerms = Array.from(
        new Set(
          trimmedQuery
            .toLowerCase()
            .split(/\s+/)
            .filter((w) => w.length > 2),
        ),
      );

      const keywordScored = chunks
        .map((c) => {
          const text = c.content.toLowerCase();
          let matchCount = 0;
          for (const term of queryTerms) {
            if (text.includes(term)) matchCount++;
          }
          const score = queryTerms.length > 0 ? matchCount / queryTerms.length : 0;
          return { chunk: c, matchCount, score };
        })
        .filter((entry) => entry.matchCount > 0 && entry.score >= threshold)
        .sort((a, b) => b.score - a.score);

      const fusedMap = fuseHybridRanks(
        [],
        keywordScored.map((e) => ({ id: e.chunk.id, score: e.score })),
      );

      return keywordScored
        .map(({ chunk, score }) => {
          const rrf = fusedMap.get(chunk.id);
          return {
            id: chunk.id,
            documentId: chunk.documentId,
            chunkIndex: chunk.chunkIndex,
            content: chunk.content,
            pageNumber: chunk.pageNumber,
            similarityScore: Number(score.toFixed(4)),
            keywordScore: Number(score.toFixed(4)),
            rrfScore: rrf ? Number(rrf.rrfScore.toFixed(6)) : undefined,
            documentTitle: chunk.document.title,
            originalFilename: chunk.document.originalFilename,
          };
        })
        .sort((a, b) => (b.rrfScore ?? 0) - (a.rrfScore ?? 0))
        .slice(0, limit);
    }
  }

  async findAllDocuments(query?: PaginationQueryDto) {
    const { page, limit, skip } = normalizePagination(query);

    const [data, total] = await Promise.all([
      this.prisma.knowledgeDocument.findMany({
        include: {
          creator: { select: { id: true, name: true, email: true } },
          _count: { select: { chunks: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.knowledgeDocument.count(),
    ]);

    return buildPaginatedResponse(data, total, page, limit);
  }

  async findOneDocument(id: string) {
    const document = await this.prisma.knowledgeDocument.findUnique({
      where: { id },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        chunks: {
          orderBy: { chunkIndex: 'asc' },
          select: {
            id: true,
            chunkIndex: true,
            content: true,
            pageNumber: true,
            metadata: true,
            createdAt: true,
          },
        },
      },
    });

    if (!document) {
      throw new NotFoundException(`Knowledge document ${id} not found`);
    }

    return document;
  }

  async deleteDocument(id: string) {
    const doc = await this.prisma.knowledgeDocument.findUnique({ where: { id } });
    if (!doc) {
      throw new NotFoundException(`Knowledge document ${id} not found`);
    }

    // Delete file from disk if exists
    if (doc.filePath && fs.existsSync(doc.filePath)) {
      try {
        fs.unlinkSync(doc.filePath);
      } catch (err: any) {
        this.logger.warn(`Could not remove file ${doc.filePath}: ${err.message}`);
      }
    }

    // Delete record (cascade deletes document_chunks and message_sources)
    await this.prisma.knowledgeDocument.delete({ where: { id } });
    this.logger.log(`Deleted document ${id} and all associated vector chunks`);
    return { message: 'Document and associated vector chunks deleted successfully' };
  }
}
