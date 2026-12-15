import { Injectable, Logger } from '@nestjs/common';
import { ExtractedDocument } from './text-extractor.service';

export interface TextChunk {
  chunkIndex: number;
  content: string;
  pageNumber: number;
  metadata: {
    characterCount: number;
    tokenEstimate: number;
    sectionHeading?: string;
  };
}

@Injectable()
export class TextChunkerService {
  private readonly logger = new Logger(TextChunkerService.name);

  chunkDocument(
    doc: ExtractedDocument,
    chunkSize = 800,
    chunkOverlap = 150,
  ): TextChunk[] {
    const safeChunkSize = Math.max(50, chunkSize);
    const maxSafeOverlap = Math.floor((safeChunkSize - 1) / 2);
    const safeOverlap = Math.max(0, Math.min(chunkOverlap, maxSafeOverlap));
    const chunks: TextChunk[] = [];
    let globalIndex = 0;

    for (const page of doc.pages) {
      const pageText = page.text.trim();
      if (!pageText) continue;

      // If page fits in one chunk, emit directly
      if (pageText.length <= safeChunkSize) {
        chunks.push({
          chunkIndex: globalIndex++,
          content: pageText,
          pageNumber: page.pageNumber,
          metadata: {
            characterCount: pageText.length,
            tokenEstimate: Math.ceil(pageText.length / 4),
          },
        });
        continue;
      }

      // Paragraph / sentence-aware sliding window chunker
      let start = 0;
      while (start < pageText.length) {
        let end = Math.min(start + safeChunkSize, pageText.length);

        if (end < pageText.length) {
          const naturalBoundary = this.findNaturalBreak(
            pageText,
            end,
            start,
            safeChunkSize,
          );
          if (naturalBoundary > start + Math.floor(safeChunkSize * 0.5)) {
            end = naturalBoundary;
          }
        }

        const chunkText = pageText.slice(start, end).trim();
        if (chunkText.length > 0) {
          chunks.push({
            chunkIndex: globalIndex++,
            content: chunkText,
            pageNumber: page.pageNumber,
            metadata: {
              characterCount: chunkText.length,
              tokenEstimate: Math.ceil(chunkText.length / 4),
            },
          });
        }

        if (end >= pageText.length) break;
        start = Math.max(start + 1, end - safeOverlap);
      }
    }

    this.logger.log(`Chunked document into ${chunks.length} semantic chunks`);
    return chunks;
  }

  private findNaturalBreak(
    text: string,
    preferredEnd: number,
    minStart: number,
    chunkSize: number,
  ): number {
    const minBreakPos = minStart + Math.floor(chunkSize * 0.5);

    const paragraphIdx = text.lastIndexOf('\n\n', preferredEnd - 2);
    if (paragraphIdx >= minBreakPos) return paragraphIdx + 2;

    const sentenceIdx = text.lastIndexOf('. ', preferredEnd - 2);
    if (sentenceIdx >= minBreakPos) return sentenceIdx + 2;

    const newlineIdx = text.lastIndexOf('\n', preferredEnd - 1);
    if (newlineIdx >= minBreakPos) return newlineIdx + 1;

    const spaceIdx = text.lastIndexOf(' ', preferredEnd - 1);
    if (spaceIdx >= minBreakPos) return spaceIdx + 1;

    return preferredEnd;
  }
}
