import { TextChunkerService } from './text-chunker.service';
import { ExtractedDocument } from './text-extractor.service';

describe('TextChunkerService', () => {
  let service: TextChunkerService;

  beforeEach(() => {
    service = new TextChunkerService();
  });

  it('emits a single chunk when page text is within the default 800-char limit', () => {
    const text = 'Return policy allows 30-day refunds. '.repeat(20).trim(); // ~739 chars
    const doc: ExtractedDocument = {
      fullText: text,
      pages: [{ pageNumber: 1, text }],
      pageCount: 1,
    };

    const chunks = service.chunkDocument(doc);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].chunkIndex).toBe(0);
    expect(chunks[0].pageNumber).toBe(1);
    expect(chunks[0].metadata.characterCount).toBe(text.length);
    expect(chunks[0].metadata.tokenEstimate).toBe(Math.ceil(text.length / 4));
  });

  it('splits long pages into overlapping chunks with 800/150 defaults and sequential indices', () => {
    const sentence = 'All electronics carry a 14-day return window from delivery date. ';
    const page1 = sentence.repeat(25).trim(); // > 1600 chars
    const page2 = 'Page two warranty details cover hardware defects for one year.';

    const doc: ExtractedDocument = {
      fullText: `${page1}\n${page2}`,
      pages: [
        { pageNumber: 1, text: page1 },
        { pageNumber: 2, text: page2 },
      ],
      pageCount: 2,
    };

    const chunks = service.chunkDocument(doc);

    expect(chunks.length).toBeGreaterThanOrEqual(3);
    chunks.forEach((chunk, idx) => {
      expect(chunk.chunkIndex).toBe(idx);
      expect(chunk.content.length).toBeLessThanOrEqual(800);
    });

    // Page numbers are preserved across pages
    expect(chunks[0].pageNumber).toBe(1);
    expect(chunks[chunks.length - 1].pageNumber).toBe(2);
    expect(chunks[chunks.length - 1].content).toBe(page2);

    // Adjacent chunks on page 1 share overlapping text
    const endOfFirst = chunks[0].content.slice(-80);
    expect(chunks[1].content).toContain(endOfFirst.trim());
  });

  it('prefers paragraph and sentence boundaries over mid-word splits', () => {
    const para1 = 'First paragraph sentence one. '.repeat(20).trim(); // ~560 chars
    const para2 = 'Second paragraph sentence two. '.repeat(20).trim();
    const text = `${para1}\n\n${para2}`;

    const chunks = service.chunkDocument(
      { fullText: text, pages: [{ pageNumber: 1, text }], pageCount: 1 },
      800,
      150,
    );

    expect(chunks[0].content).toBe(para1);
  });

  it('clamps invalid chunkSize and chunkOverlap values without infinite loops', () => {
    const text = 'A'.repeat(250);
    const chunks = service.chunkDocument(
      { fullText: text, pages: [{ pageNumber: 1, text }], pageCount: 1 },
      10,
      999,
    );

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.length).toBeLessThanOrEqual(20);
    expect(chunks[0].content.length).toBeLessThanOrEqual(50);
  });

  it('skips blank pages', () => {
    const chunks = service.chunkDocument({
      fullText: 'Content',
      pages: [
        { pageNumber: 1, text: '   ' },
        { pageNumber: 2, text: 'Content on page two.' },
      ],
      pageCount: 2,
    });

    expect(chunks).toHaveLength(1);
    expect(chunks[0].pageNumber).toBe(2);
  });
});
