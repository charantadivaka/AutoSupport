import { RetrievedChunk } from '../../knowledge/knowledge.service';

export const MIN_EVIDENCE_SIMILARITY = 0.45;

export interface EvidenceCheckResult {
  sufficient: boolean;
  topScore: number;
  reason?: string;
}

/**
 * Verifies whether retrieved knowledge-base chunks meet the minimum evidence
 * threshold before allowing the LLM to generate a customer-facing answer.
 */
export function assessEvidenceSufficiency(
  chunks: RetrievedChunk[],
  minScore = MIN_EVIDENCE_SIMILARITY,
): EvidenceCheckResult {
  if (!chunks || chunks.length === 0) {
    return {
      sufficient: false,
      topScore: 0,
      reason: 'No matching knowledge base chunks were retrieved.',
    };
  }

  const topScore = Math.max(
    ...chunks.map((c) =>
      Number.isFinite(c.similarityScore) ? c.similarityScore : 0,
    ),
  );

  if (topScore < minScore) {
    return {
      sufficient: false,
      topScore,
      reason: `Top similarity score (${topScore.toFixed(4)}) is below minimum threshold (${minScore}).`,
    };
  }

  return { sufficient: true, topScore };
}

/**
 * Extracts valid, unique 1-based [Evidence N] references from an LLM response
 * and maps them back to the actual retrieved chunks. Out-of-range or fabricated
 * references are discarded so only verified citations reach message_sources.
 */
export function selectVerifiedCitedChunks(
  responseContent: string,
  retrievedChunks: RetrievedChunk[],
): RetrievedChunk[] {
  if (!responseContent || retrievedChunks.length === 0) {
    return [];
  }

  const citedIndices = new Set<number>();
  const singlePattern = /\[Evidence\s+(\d+)\]/gi;
  let match: RegExpExecArray | null;

  while ((match = singlePattern.exec(responseContent)) !== null) {
    const oneBased = Number(match[1]);
    if (Number.isInteger(oneBased) && oneBased >= 1 && oneBased <= retrievedChunks.length) {
      citedIndices.add(oneBased - 1);
    }
  }

  return Array.from(citedIndices)
    .sort((a, b) => a - b)
    .map((idx) => retrievedChunks[idx]);
}

/**
 * Removes out-of-range or fabricated [Evidence N] markers from an LLM response
 * while preserving valid 1-based references within [1..totalRetrieved].
 */
export function sanitizeEvidenceCitations(
  responseContent: string,
  totalRetrieved: number,
): string {
  if (!responseContent) {
    return responseContent;
  }

  return responseContent
    .replace(/\s*\[Evidence\s+(\d+)\]/gi, (fullMatch, numStr: string) => {
      const oneBased = Number(numStr);
      if (
        Number.isInteger(oneBased) &&
        oneBased >= 1 &&
        oneBased <= totalRetrieved
      ) {
        return fullMatch;
      }
      return '';
    })
    .replace(/\s{2,}/g, ' ')
    .trim();
}
