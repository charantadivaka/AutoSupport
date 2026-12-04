import { ConfigService } from '@nestjs/config';
import {
  AnthropicAiProvider,
  buildAnthropicMessages,
} from './anthropic.provider';

const mockMessagesCreate = jest.fn();

jest.mock('@anthropic-ai/sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    messages: {
      create: mockMessagesCreate,
    },
  })),
}));

describe('buildAnthropicMessages', () => {
  it('strips leading assistant turns and merges adjacent same-role turns', () => {
    const turns = buildAnthropicMessages(
      [
        { role: 'assistant', content: 'Welcome!' },
        { role: 'customer', content: 'First message' },
        { role: 'customer', content: 'Second message' },
        { role: 'assistant', content: 'AI answer' },
        { role: 'agent', content: 'Agent reply' },
      ],
      'Final user message',
    );

    expect(turns).toEqual([
      { role: 'user', content: 'First message\n\nSecond message' },
      { role: 'assistant', content: 'AI answer\n\nAgent reply' },
      { role: 'user', content: 'Final user message' },
    ]);
  });
});

describe('AnthropicAiProvider', () => {
  const makeConfig = (overrides: Record<string, string | undefined> = {}) =>
    ({
      get: jest.fn((key: string) => {
        if (key in overrides) return overrides[key];
        if (key === 'ANTHROPIC_API_KEY') return 'sk-ant-valid-test-key-123456';
        if (key === 'CHAT_MODEL') return 'claude-3-5-sonnet-latest';
        return undefined;
      }),
    }) as unknown as ConfigService;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('defaults to claude-3-5-haiku-latest when CHAT_MODEL is a non-Claude model', async () => {
    const provider = new AnthropicAiProvider(
      makeConfig({ CHAT_MODEL: 'gemini-1.5-flash' }),
    );
    expect(provider.isAvailable()).toBe(true);

    mockMessagesCreate
      .mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: '{"intent":"refund_return","urgency":"low","requiresEscalation":false,"confidenceScore":0.95,"reasoning":"Return question"}',
          },
        ],
      })
      .mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: 'Items can be returned within 30 days [Evidence 1].',
          },
        ],
        usage: { input_tokens: 40, output_tokens: 12 },
      });

    const res = await provider.generateResponse(
      'Can I return my item?',
      [{ role: 'assistant', content: 'Hello!' }],
      '[Evidence 1] Return within 30 days.',
    );

    expect(res.modelUsed).toBe('claude-3-5-haiku-latest');
    expect(res.classification.intent).toBe('refund_return');
    expect(res.content).toContain('[Evidence 1]');
    expect(res.tokensUsed).toEqual({ prompt: 40, completion: 12, total: 52 });
  });

  it('uses configured claude model and parses generateSynopsis JSON', async () => {
    const provider = new AnthropicAiProvider(makeConfig());

    mockMessagesCreate.mockResolvedValueOnce({
      content: [
        {
          type: 'text',
          text: '{"summary":"Customer requested a refund for damaged item.","sentiment":"frustrated","suggestedAction":"Approve replacement"}',
        },
      ],
    });

    const synopsis = await provider.generateSynopsis([
      { role: 'customer', content: 'My order arrived broken!' },
    ]);

    expect(mockMessagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'claude-3-5-sonnet-latest' }),
    );
    expect(synopsis).toEqual({
      summary: 'Customer requested a refund for damaged item.',
      sentiment: 'frustrated',
      suggestedAction: 'Approve replacement',
    });
  });

  it('reports unavailable when ANTHROPIC_API_KEY is missing or placeholder', async () => {
    const provider = new AnthropicAiProvider(
      makeConfig({ ANTHROPIC_API_KEY: 'placeholder' }),
    );
    expect(provider.isAvailable()).toBe(false);
    await expect(provider.classifyIntent('hello')).rejects.toThrow(
      'Anthropic client is not initialized',
    );
  });
});
