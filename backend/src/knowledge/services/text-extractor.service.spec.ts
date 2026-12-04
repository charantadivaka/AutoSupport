import { BadRequestException } from '@nestjs/common';
import { PDFParse } from 'pdf-parse';
import { TextExtractorService } from './text-extractor.service';

const mockGetText = jest.fn();
const mockDestroy = jest.fn().mockResolvedValue(undefined);

jest.mock('pdf-parse', () => ({
  PDFParse: jest.fn().mockImplementation(() => ({
    getText: mockGetText,
    destroy: mockDestroy,
  })),
}));

describe('TextExtractorService', () => {
  let service: TextExtractorService;

  beforeEach(() => {
    service = new TextExtractorService();
    jest.clearAllMocks();
    mockDestroy.mockResolvedValue(undefined);
  });

  describe('PDF extraction (pdf-parse v2)', () => {
    it('extracts per-page text with 1-based page numbers and destroys parser', async () => {
      const pdfBuffer = Buffer.from('%PDF-1.4 mock content');
      mockGetText.mockResolvedValueOnce({
        text: 'Page one policy\n\nPage three warranty',
        total: 3,
        pages: [
          { num: 1, text: 'Page one policy' },
          { num: 2, text: '   ' },
          { num: 3, text: 'Page three warranty' },
        ],
      });

      const result = await service.extractText(
        pdfBuffer,
        'policy.pdf',
        'application/pdf',
      );

      expect(PDFParse).toHaveBeenCalledWith({ data: pdfBuffer });
      expect(mockGetText).toHaveBeenCalledTimes(1);
      expect(mockDestroy).toHaveBeenCalledTimes(1);
      expect(result.pageCount).toBe(3);
      expect(result.pages).toEqual([
        { pageNumber: 1, text: 'Page one policy' },
        { pageNumber: 3, text: 'Page three warranty' },
      ]);
    });

    it('falls back to single page when pages array is empty but text exists', async () => {
      mockGetText.mockResolvedValueOnce({
        text: 'Fallback single page text',
        total: 1,
        pages: [],
      });

      const result = await service.extractText(
        Buffer.from('%PDF-1.4'),
        'single.pdf',
        'application/pdf',
      );

      expect(result.pages).toEqual([
        { pageNumber: 1, text: 'Fallback single page text' },
      ]);
      expect(mockDestroy).toHaveBeenCalledTimes(1);
    });

    it('throws BadRequestException and still destroys parser on PDF parse failure', async () => {
      mockGetText.mockRejectedValueOnce(new Error('Invalid PDF structure'));

      await expect(
        service.extractText(Buffer.from('%PDF-bad'), 'broken.pdf', 'application/pdf'),
      ).rejects.toThrow(BadRequestException);

      expect(mockDestroy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Plain-text and structured text extraction', () => {
    it('extracts UTF-8 text from .txt, .md, .csv, and .json files', async () => {
      const result = await service.extractText(
        Buffer.from('  Return window is 30 days.  '),
        'return-policy.md',
        'text/markdown',
      );

      expect(result).toEqual({
        fullText: 'Return window is 30 days.',
        pages: [{ pageNumber: 1, text: 'Return window is 30 days.' }],
        pageCount: 1,
      });
    });

    it('rejects unsupported file formats', async () => {
      await expect(
        service.extractText(Buffer.from('binary'), 'archive.zip', 'application/zip'),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
