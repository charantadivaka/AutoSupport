import {
  extractJsonObject,
  parseConversationSynopsis,
  parseIntentClassification,
} from './llm-json.parser';

describe('llm-json.parser', () => {
  describe('extractJsonObject', () => {
    it('strips markdown code fences and parses valid JSON', () => {
      const obj = extractJsonObject('```json\n{"intent":"refund_return"}\n```');
      expect(obj).toEqual({ intent: 'refund_return' });
    });

    it('throws on malformed JSON or empty strings', () => {
      expect(() => extractJsonObject('')).toThrow();
      expect(() => extractJsonObject('not valid json')).toThrow(/Invalid JSON/);
    });
  });

  describe('parseIntentClassification', () => {
    it('validates and clamps fields safely', () => {
      const result = parseIntentClassification(
        JSON.stringify({
          intent: 'billing_payment',
          urgency: 'URGENT',
          requiresEscalation: true,
          confidenceScore: 1.5,
          reasoning: 'Double charge reported.',
        }),
      );

      expect(result).toEqual({
        intent: 'billing_payment',
        urgency: 'urgent',
        requiresEscalation: true,
        confidenceScore: 1,
        reasoning: 'Double charge reported.',
        suggestedAction: undefined,
      });
    });

    it('normalizes unknown intents and invalid urgencies to safe defaults', () => {
      const result = parseIntentClassification(
        JSON.stringify({
          intent: 'invented_category',
          urgency: 'critical',
          confidenceScore: 'NaN',
          reasoning: '',
        }),
      );

      expect(result.intent).toBe('unknown');
      expect(result.urgency).toBe('medium');
      expect(result.requiresEscalation).toBe(false);
      expect(result.confidenceScore).toBe(0.5);
    });
  });

  describe('parseConversationSynopsis', () => {
    it('parses valid synopsis and defaults invalid sentiment to neutral', () => {
      const synopsis = parseConversationSynopsis(
        '```json\n{"summary":"Order delayed","sentiment":"angry","suggestedAction":"Check tracking"}\n```',
      );

      expect(synopsis).toEqual({
        summary: 'Order delayed',
        sentiment: 'neutral',
        suggestedAction: 'Check tracking',
      });
    });
  });
});
