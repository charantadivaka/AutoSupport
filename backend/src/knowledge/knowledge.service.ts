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

export interface RetrievedChunk {
  id: string;
  documentId: string;
  chunkIndex: number;
  content: string;
  pageNumber: number | null;
  similarityScore: number;
  documentTitle: string;
  originalFilename: string;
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
    const queryEmbedding = await this.embeddingService.generateEmbedding(query);
    const vectorStr = `[${queryEmbedding.join(',')}]`;

    try {
      // Execute pgvector cosine similarity search using <=> cosine distance operator
      const rawResults: any[] = await this.prisma.$queryRaw`
        SELECT 
          dc.id,
          dc."documentId",
          dc."chunkIndex",
          dc.content,
          dc."pageNumber",
          1 - (dc.embedding <=> ${vectorStr}::vector) AS "similarityScore",
          kd.title AS "documentTitle",
          kd."originalFilename"
        FROM "document_chunks" dc
        JOIN "knowledge_documents" kd ON dc."documentId" = kd.id
        WHERE dc.embedding IS NOT NULL
          AND kd."processingStatus" = 'COMPLETED'
          AND (1 - (dc.embedding <=> ${vectorStr}::vector)) >= ${threshold}
        ORDER BY dc.embedding <=> ${vectorStr}::vector ASC
        LIMIT ${limit};
      `;

      return rawResults.map((r) => ({
        id: r.id,
        documentId: r.documentId,
        chunkIndex: r.chunkIndex,
        content: r.content,
        pageNumber: r.pageNumber,
        similarityScore: Number(Number(r.similarityScore).toFixed(4)),
        documentTitle: r.documentTitle,
        originalFilename: r.originalFilename,
      }));
    } catch (err: any) {
      this.logger.warn(
        `pgvector raw query failed: ${err.message}. Using in-memory fallback retrieval for testing.`,
      );

      // In-memory fallback retrieval
      const chunks = await this.prisma.documentChunk.findMany({
        where: {
          document: { processingStatus: ProcessingStatus.COMPLETED },
        },
        include: {
          document: { select: { title: true, originalFilename: true } },
        },
        take: 20,
      });

      const matched: RetrievedChunk[] = [];
      const queryWords = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);

      for (const c of chunks) {
        const text = c.content.toLowerCase();
        let matchCount = 0;
        for (const w of queryWords) {
          if (text.includes(w)) matchCount++;
        }

        const score = queryWords.length > 0 ? matchCount / queryWords.length : 0;
        if (score >= threshold || matchCount > 0) {
          matched.push({
            id: c.id,
            documentId: c.documentId,
            chunkIndex: c.chunkIndex,
            content: c.content,
            pageNumber: c.pageNumber,
            similarityScore: Number((0.7 + score * 0.25).toFixed(4)),
            documentTitle: c.document.title,
            originalFilename: c.document.originalFilename,
          });
        }
      }

      return matched
        .sort((a, b) => b.similarityScore - a.similarityScore)
        .slice(0, limit);
    }
  }

  async findAllDocuments() {
    return this.prisma.knowledgeDocument.findMany({
      include: {
        creator: { select: { id: true, name: true, email: true } },
        _count: { select: { chunks: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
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
