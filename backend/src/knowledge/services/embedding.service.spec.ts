import { ConfigService } from '@nestjs/config';
import { EmbeddingService } from './embedding.service';

const mockOpenAiEmbeddingsCreate = jest.fn();
const mockGeminiEmbedContent = jest.fn();

jest.mock('openai', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    embeddings: {
      create: mockOpenAiEmbeddingsCreate,
    },
  })),
}));

jest.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: jest.fn().mockImplementation(() => ({
    getGenerativeModel: jest.fn().mockReturnValue({
      embedContent: mockGeminiEmbedContent,
    }),
  })),
}));

function makeConfig(values: Record<string, string | undefined>): ConfigService {
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

describe('EmbeddingService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('uses mock deterministic embeddings when LLM_PROVIDER=mock even if API keys exist', async () => {
    const service = new EmbeddingService(
      makeConfig({
        LLM_PROVIDER: 'mock',
        OPENAI_API_KEY: 'sk-real-looking-key-123456',
        GEMINI_API_KEY: 'AIza-real-looking-key-123456',
      }),
    );

    expect(service.activeProviderName).toBe('mock');
    const vec = await service.generateEmbedding('30 day return policy');
    expect(vec).toHaveLength(1536);
    expect(mockOpenAiEmbeddingsCreate).not.toHaveBeenCalled();
    expect(mockGeminiEmbedContent).not.toHaveBeenCalled();

    const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0));
    expect(norm).toBeCloseTo(1, 3);
  });

  it('selects Gemini when LLM_PROVIDER=gemini, zero-pads 768->1536, and retries transient errors', async () => {
    const service = new EmbeddingService(
      makeConfig({
        LLM_PROVIDER: 'gemini',
        OPENAI_API_KEY: 'sk-also-present-123456',
        GEMINI_API_KEY: 'AIza-valid-gemini-key-123456',
        LLM_RETRY_ATTEMPTS: '2',
      }),
    );

    expect(service.activeProviderName).toBe('gemini');
    const raw768 = new Array(768).fill(0.5);

    mockGeminiEmbedContent
      .mockRejectedValueOnce({ status: 429, message: 'rate limit' })
      .mockResolvedValueOnce({ embedding: { values: raw768 } });

    const vec = await service.generateEmbedding('return policy');
    expect(mockOpenAiEmbeddingsCreate).not.toHaveBeenCalled();
    expect(mockGeminiEmbedContent).toHaveBeenCalledTimes(2);
    expect(vec).toHaveLength(1536);
    expect(vec[800]).toBe(0);
  });

  it('throws instead of falling back to incompatible hash vectors when Gemini fails permanently', async () => {
    const service = new EmbeddingService(
      makeConfig({
        LLM_PROVIDER: 'gemini',
        GEMINI_API_KEY: 'AIza-valid-gemini-key-123456',
        LLM_RETRY_ATTEMPTS: '1',
      }),
    );

    mockGeminiEmbedContent.mockRejectedValueOnce({
      status: 400,
      message: 'invalid request',
    });

    await expect(service.generateEmbedding('test')).rejects.toEqual({
      status: 400,
      message: 'invalid request',
    });
  });

  it('batches embeddings via OpenAI when LLM_PROVIDER=openai', async () => {
    const service = new EmbeddingService(
      makeConfig({
        LLM_PROVIDER: 'openai',
        OPENAI_API_KEY: 'sk-valid-openai-key-123456',
        EMBEDDING_MODEL: 'text-embedding-004', // Gemini default should be ignored for OpenAI
      }),
    );

    expect(service.activeProviderName).toBe('openai');
    const v1 = new Array(1536).fill(0.1);
    const v2 = new Array(1536).fill(0.2);

    mockOpenAiEmbeddingsCreate.mockResolvedValueOnce({
      data: [
        { index: 1, embedding: v2 },
        { index: 0, embedding: v1 },
      ],
    });

    const result = await service.generateBatchEmbeddings(['first', 'second']);
    expect(mockOpenAiEmbeddingsCreate).toHaveBeenCalledWith({
      model: 'text-embedding-3-small',
      input: ['first', 'second'],
      dimensions: 1536,
    });
    expect(result).toEqual([v1, v2]);
  });
});
