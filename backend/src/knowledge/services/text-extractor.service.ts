import { Injectable, BadRequestException, Logger } from '@nestjs/common';

export interface ExtractedPage {
  pageNumber: number;
  text: string;
}

export interface ExtractedDocument {
  fullText: string;
  pages: ExtractedPage[];
  pageCount: number;
}

@Injectable()
export class TextExtractorService {
  private readonly logger = new Logger(TextExtractorService.name);

  async extractText(
    buffer: Buffer,
    filename: string,
    mimetype: string,
  ): Promise<ExtractedDocument> {
    const lowerFilename = filename.toLowerCase();

    // 1. PDF File Extraction (pdf-parse v2 class-based API, lazy-loaded to avoid eager native canvas init)
    if (mimetype === 'application/pdf' || lowerFilename.endsWith('.pdf')) {
      const { PDFParse } = await import('pdf-parse');
      const parser = new PDFParse({ data: buffer });
      try {
        const result = await parser.getText();
        const fullText = (result.text || '').trim();
        const pageCount = result.total || result.pages?.length || 1;

        const pages: ExtractedPage[] = [];
        if (Array.isArray(result.pages)) {
          for (let i = 0; i < result.pages.length; i++) {
            const page = result.pages[i];
            const pageText = (page?.text || '').trim();
            if (pageText) {
              pages.push({
                pageNumber: page.num || i + 1,
                text: pageText,
              });
            }
          }
        }

        if (pages.length === 0 && fullText) {
          pages.push({ pageNumber: 1, text: fullText });
        }

        this.logger.log(
          `Extracted PDF ${filename}: ${fullText.length} characters across ${pages.length} non-empty pages (total: ${pageCount})`,
        );

        return { fullText, pages, pageCount };
      } catch (err: any) {
        this.logger.error(`Failed to parse PDF ${filename}: ${err.message}`);
        throw new BadRequestException(`Failed to extract text from PDF file: ${err.message}`);
      } finally {
        await parser.destroy().catch(() => undefined);
      }
    }

    // 2. Plain Text / Markdown / CSV / JSON Extraction
    if (
      mimetype.startsWith('text/') ||
      lowerFilename.endsWith('.txt') ||
      lowerFilename.endsWith('.md') ||
      lowerFilename.endsWith('.json') ||
      lowerFilename.endsWith('.csv')
    ) {
      const fullText = buffer.toString('utf-8').trim();
      return {
        fullText,
        pages: [{ pageNumber: 1, text: fullText }],
        pageCount: 1,
      };
    }

    throw new BadRequestException(
      `Unsupported file format: ${filename}. Please upload a PDF, Markdown (.md), Plain Text (.txt), CSV, or JSON file.`,
    );
  }
}
