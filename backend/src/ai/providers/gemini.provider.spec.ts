import { ConfigService } from '@nestjs/config';
import { buildGeminiContents, GeminiAiProvider } from './gemini.provider';

const mockGenerateContent = jest.fn();

jest.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: jest.fn().mockImplementation(() => ({
    getGenerativeModel: jest.fn().mockReturnValue({
      generateContent: mockGenerateContent,
    }),
  })),
}));

describe('buildGeminiContents', () => {
  it('drops leading model turns and merges adjacent same-role turns', () => {
    const contents = buildGeminiContents(
      [
        { role: 'assistant', content: 'Welcome!' },
        { role: 'customer', content: 'First question' },
        { role: 'customer', content: 'Follow up' },
        { role: 'assistant', content: 'AI reply' },
        { role: 'agent', content: 'Agent note' },
      ],
      'Latest customer message',
    );

    expect(contents).toEqual([
      { role: 'user', parts: [{ text: 'First question\n\nFollow up' }] },
      { role: 'model', parts: [{ text: 'AI reply\n\nAgent note' }] },
      { role: 'user', parts: [{ text: 'Latest customer message' }] },
    ]);
  });

  it('merges trailing customer history turn with final user prompt', () => {
    const contents = buildGeminiContents(
      [{ role: 'customer', content: 'Previous unanswered message' }],
      'New message',
    );

    expect(contents).toEqual([
      {
        role: 'user',
        parts: [{ text: 'Previous unanswered message\n\nNew message' }],
      },
    ]);
  });
});

describe('GeminiAiProvider', () => {
  const configService = {
    get: jest.fn((key: string) => {
      if (key === 'GEMINI_API_KEY') return 'AIza-valid-gemini-key-123456';
      if (key === 'CHAT_MODEL') return 'gemini-1.5-flash';
      return undefined;
    }),
  } as unknown as ConfigService;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('parses fenced JSON classification and records usageMetadata tokens in generateResponse', async () => {
    const provider = new GeminiAiProvider(configService);

    mockGenerateContent
      .mockResolvedValueOnce({
        response: {
          text: () =>
            '```json\n{"intent":"refund_return","urgency":"medium","requiresEscalation":false,"confidenceScore":0.9,"reasoning":"Return query"}\n```',
        },
      })
      .mockResolvedValueOnce({
        response: {
          text: () => 'You can return items within 30 days.',
          usageMetadata: {
            promptTokenCount: 25,
            candidatesTokenCount: 10,
            totalTokenCount: 35,
          },
        },
      });

    const res = await provider.generateResponse('What is your return policy?', [
      { role: 'assistant', content: 'Hi there' },
      { role: 'customer', content: 'I bought headphones' },
    ]);

    expect(res.classification.intent).toBe('refund_return');
    expect(res.content).toBe('You can return items within 30 days.');
    expect(res.tokensUsed).toEqual({ prompt: 25, completion: 10, total: 35 });

    const secondCallArg = mockGenerateContent.mock.calls[1][0];
    expect(secondCallArg.contents[0].role).toBe('user');
  });

  it('throws clear error when Gemini returns malformed JSON', async () => {
    const provider = new GeminiAiProvider(configService);
    mockGenerateContent.mockResolvedValueOnce({
      response: { text: () => 'not-json' },
    });

    await expect(provider.classifyIntent('hello')).rejects.toThrow(/Invalid JSON/);
  });

  it('defaults to gemini-1.5-flash when CHAT_MODEL is non-Gemini and forwards AbortSignal', async () => {
    const nonGeminiConfig = {
      get: jest.fn((key: string) => {
        if (key === 'GEMINI_API_KEY') return 'AIza-valid-gemini-key-123456';
        if (key === 'CHAT_MODEL') return 'gpt-4o-mini';
        return undefined;
      }),
    } as unknown as ConfigService;

    const provider = new GeminiAiProvider(nonGeminiConfig);
    const controller = new AbortController();

    mockGenerateContent.mockResolvedValueOnce({
      response: {
        text: () =>
          '{"intent":"general_faq","urgency":"low","requiresEscalation":false,"confidenceScore":0.9,"reasoning":"FAQ"}',
      },
    });

    await provider.classifyIntent('What are your hours?', undefined, {
      signal: controller.signal,
    });

    expect(mockGenerateContent).toHaveBeenCalledWith(expect.any(String), {
      signal: controller.signal,
    });
  });
});
