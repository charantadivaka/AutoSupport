import { RetrievedChunk } from '../../knowledge/knowledge.service';
import {
  assessEvidenceSufficiency,
  sanitizeEvidenceCitations,
  selectVerifiedCitedChunks,
} from './citation-verifier';

const makeChunk = (index: number, similarityScore: number): RetrievedChunk => ({
  id: `chunk-${index}`,
  documentId: 'doc-1',
  chunkIndex: index - 1,
  content: `Evidence text ${index}`,
  pageNumber: index,
  similarityScore,
  documentTitle: 'Return Policy',
  originalFilename: 'policy.pdf',
});

describe('citation-verifier', () => {
  describe('assessEvidenceSufficiency', () => {
    it('fails when no chunks are retrieved', () => {
      const res = assessEvidenceSufficiency([]);
      expect(res.sufficient).toBe(false);
      expect(res.topScore).toBe(0);
    });

    it('fails when top similarity score is below threshold', () => {
      const res = assessEvidenceSufficiency([makeChunk(1, 0.32), makeChunk(2, 0.41)], 0.45);
      expect(res.sufficient).toBe(false);
      expect(res.topScore).toBe(0.41);
    });

    it('passes when at least one chunk meets the threshold', () => {
      const res = assessEvidenceSufficiency([makeChunk(1, 0.38), makeChunk(2, 0.62)], 0.45);
      expect(res.sufficient).toBe(true);
      expect(res.topScore).toBe(0.62);
    });
  });

  describe('selectVerifiedCitedChunks', () => {
    it('returns only valid cited chunks in order, ignoring duplicates and out-of-range refs', () => {
      const chunks = [makeChunk(1, 0.9), makeChunk(2, 0.8), makeChunk(3, 0.7)];
      const content =
        'Items may be returned within 14 days [Evidence 2]. Also [evidence 2] and [Evidence 99] or [Evidence 0].';

      const cited = selectVerifiedCitedChunks(content, chunks);
      expect(cited).toHaveLength(1);
      expect(cited[0].id).toBe('chunk-2');
    });

    it('returns empty array when response makes no evidence citations', () => {
      const chunks = [makeChunk(1, 0.9)];
      expect(selectVerifiedCitedChunks('General answer without citations.', chunks)).toEqual([]);
    });
  });

  describe('sanitizeEvidenceCitations', () => {
    it('strips out-of-range [Evidence N] markers while preserving valid citations', () => {
      const cleaned = sanitizeEvidenceCitations(
        'Electronics have a 14-day window [Evidence 2]. Warranty is covered [Evidence 99] and [Evidence 0].',
        2,
      );
      expect(cleaned).toBe('Electronics have a 14-day window [Evidence 2]. Warranty is covered and.');
    });
  });
});
