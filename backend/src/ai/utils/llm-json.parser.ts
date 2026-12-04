import {
  ConversationSynopsis,
  IntentClassificationResult,
  SupportIntent,
  UrgencyLevel,
} from '../interfaces/ai-provider.interface';

const ALLOWED_INTENTS = new Set<SupportIntent>([
  'general_faq',
  'product_info',
  'shipping_order',
  'refund_return',
  'account_issue',
  'billing_payment',
  'technical_support',
  'human_support_request',
  'unknown',
]);

const ALLOWED_URGENCIES = new Set<UrgencyLevel>([
  'low',
  'medium',
  'high',
  'urgent',
]);

const ALLOWED_SENTIMENTS = new Set<ConversationSynopsis['sentiment']>([
  'positive',
  'neutral',
  'frustrated',
  'urgent',
]);

/**
 * Extracts and parses a JSON object from LLM text, tolerating optional
 * markdown code fences (```json ... ```) or leading/trailing prose.
 */
export function extractJsonObject(raw: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'string') {
    throw new Error('Empty LLM response where JSON was expected');
  }

  const stripped = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let candidate = stripped;
  if (!candidate.startsWith('{')) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      candidate = candidate.slice(start, end + 1);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (err: any) {
    throw new Error(`Invalid JSON response from LLM: ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LLM JSON response must be a plain object');
  }

  return parsed as Record<string, unknown>;
}

export function parseIntentClassification(raw: string): IntentClassificationResult {
  const obj = extractJsonObject(raw);

  const rawIntent = typeof obj.intent === 'string' ? obj.intent.trim() : '';
  const intent: SupportIntent = ALLOWED_INTENTS.has(rawIntent as SupportIntent)
    ? (rawIntent as SupportIntent)
    : 'unknown';

  const rawUrgency = typeof obj.urgency === 'string' ? obj.urgency.trim().toLowerCase() : '';
  const urgency: UrgencyLevel = ALLOWED_URGENCIES.has(rawUrgency as UrgencyLevel)
    ? (rawUrgency as UrgencyLevel)
    : 'medium';

  const requiresEscalation =
    typeof obj.requiresEscalation === 'boolean'
      ? obj.requiresEscalation
      : intent === 'human_support_request';

  const numericConfidence = Number(obj.confidenceScore);
  const confidenceScore = Number.isFinite(numericConfidence)
    ? Math.min(1, Math.max(0, numericConfidence))
    : 0.5;

  const reasoning =
    typeof obj.reasoning === 'string' && obj.reasoning.trim().length > 0
      ? obj.reasoning.trim()
      : 'Classified by LLM provider.';

  const suggestedAction =
    typeof obj.suggestedAction === 'string' && obj.suggestedAction.trim().length > 0
      ? obj.suggestedAction.trim()
      : undefined;

  return {
    intent,
    urgency,
    requiresEscalation,
    confidenceScore,
    reasoning,
    suggestedAction,
  };
}

export function parseConversationSynopsis(raw: string): ConversationSynopsis {
  const obj = extractJsonObject(raw);

  const summary =
    typeof obj.summary === 'string' && obj.summary.trim().length > 0
      ? obj.summary.trim()
      : 'Customer support conversation escalated for human review.';

  const rawSentiment =
    typeof obj.sentiment === 'string' ? obj.sentiment.trim().toLowerCase() : '';
  const sentiment: ConversationSynopsis['sentiment'] = ALLOWED_SENTIMENTS.has(
    rawSentiment as ConversationSynopsis['sentiment'],
  )
    ? (rawSentiment as ConversationSynopsis['sentiment'])
    : 'neutral';

  const suggestedAction =
    typeof obj.suggestedAction === 'string' && obj.suggestedAction.trim().length > 0
      ? obj.suggestedAction.trim()
      : 'Review conversation transcript and follow up with customer.';

  return {
    summary,
    sentiment,
    suggestedAction,
  };
}
