import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { retryTransient, withTimeout } from '../../common/utils/retry';

export type EmbeddingProviderName = 'openai' | 'gemini' | 'mock';

@Injectable()
export class EmbeddingService {
  private readonly logger = new Logger(EmbeddingService.name);
  readonly dimension = 1536;
  readonly activeProviderName: EmbeddingProviderName;
  readonly activeModelName: string;

  private openAiClient: OpenAI | null = null;
  private geminiClient: GoogleGenerativeAI | null = null;
  private readonly openAiModel: string;
  private readonly geminiModel: string;
  private readonly timeoutMs: number;
  private readonly retryAttempts: number;

  constructor(private readonly configService: ConfigService) {
    const configured = (
      this.configService.get<string>('EMBEDDING_PROVIDER') ||
      this.configService.get<string>('LLM_PROVIDER') ||
      'mock'
    )
      .trim()
      .toLowerCase();

    const envModel = this.configService.get<string>('EMBEDDING_MODEL')?.trim();
    this.openAiModel =
      envModel && envModel.startsWith('text-embedding-3')
        ? envModel
        : 'text-embedding-3-small';
    this.geminiModel =
      envModel && !envModel.startsWith('text-embedding-3')
        ? envModel
        : 'text-embedding-004';

    this.timeoutMs = Number(this.configService.get('LLM_TIMEOUT_MS') || 20000);
    this.retryAttempts = Math.max(
      1,
      Number(this.configService.get('LLM_RETRY_ATTEMPTS') || 2),
    );

    const openaiKey = this.configService.get<string>('OPENAI_API_KEY');
    const geminiKey = this.configService.get<string>('GEMINI_API_KEY');

    if (
      configured === 'openai' &&
      openaiKey &&
      !openaiKey.includes('placeholder') &&
      openaiKey.length > 10
    ) {
      this.openAiClient = new OpenAI({
        apiKey: openaiKey,
        timeout: this.timeoutMs,
        maxRetries: 0,
      });
      this.activeProviderName = 'openai';
      this.activeModelName = this.openAiModel;
      this.logger.log(
        `Embedding provider initialized: openai (${this.openAiModel}, ${this.dimension} dims)`,
      );
    } else if (
      configured === 'gemini' &&
      geminiKey &&
      !geminiKey.includes('placeholder') &&
      geminiKey.length > 10
    ) {
      this.geminiClient = new GoogleGenerativeAI(geminiKey);
      this.activeProviderName = 'gemini';
      this.activeModelName = this.geminiModel;
      this.logger.log(
        `Embedding provider initialized: gemini (${this.geminiModel}, zero-padded to ${this.dimension} dims)`,
      );
    } else {
      this.activeProviderName = 'mock';
      this.activeModelName = 'deterministic-hash-1536';
      if (configured !== 'mock') {
        this.logger.warn(
          `Embedding provider "${configured}" has no valid API key configured; using deterministic mock embeddings.`,
        );
      } else {
        this.logger.log(
          `Embedding provider initialized: mock (${this.dimension} dims)`,
        );
      }
    }
  }

  private normalizeText(text: string): string {
    return text.replace(/\n+/g, ' ').trim();
  }

  private callWithRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
    return retryTransient(() => withTimeout(fn(), this.timeoutMs, label), {
      attempts: this.retryAttempts,
      delayMs: 400,
      label,
    });
  }

  async generateEmbedding(text: string): Promise<number[]> {
    const cleanText = this.normalizeText(text);

    if (this.activeProviderName === 'openai' && this.openAiClient) {
      const response = await this.callWithRetry('openai.embedding', () =>
        this.openAiClient!.embeddings.create({
          model: this.openAiModel,
          input: cleanText,
          dimensions: this.dimension,
        }),
      );
      return response.data[0].embedding;
    }

    if (this.activeProviderName === 'gemini' && this.geminiClient) {
      const model = this.geminiClient.getGenerativeModel({
        model: this.geminiModel,
      });
      const res = await this.callWithRetry('gemini.embedding', () =>
        model.embedContent(cleanText),
      );
      return this.padOrProjectVector(res.embedding.values, this.dimension);
    }

    return this.generateDeterministicVector(cleanText, this.dimension);
  }

  async generateBatchEmbeddings(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }

    const cleaned = texts.map((t) => this.normalizeText(t));

    if (this.activeProviderName === 'openai' && this.openAiClient) {
      const batchSize = 50;
      const results: number[][] = [];
      for (let i = 0; i < cleaned.length; i += batchSize) {
        const slice = cleaned.slice(i, i + batchSize);
        const response = await this.callWithRetry('openai.embeddings.batch', () =>
          this.openAiClient!.embeddings.create({
            model: this.openAiModel,
            input: slice,
            dimensions: this.dimension,
          }),
        );
        const ordered = [...response.data].sort((a, b) => a.index - b.index);
        for (const item of ordered) {
          results.push(item.embedding);
        }
      }
      return results;
    }

    if (this.activeProviderName === 'gemini' && this.geminiClient) {
      const concurrency = 5;
      const results: number[][] = [];
      for (let i = 0; i < cleaned.length; i += concurrency) {
        const slice = cleaned.slice(i, i + concurrency);
        const batchVecs = await Promise.all(
          slice.map((item) => this.generateEmbedding(item)),
        );
        results.push(...batchVecs);
      }
      return results;
    }

    return cleaned.map((item) =>
      this.generateDeterministicVector(item, this.dimension),
    );
  }

  private padOrProjectVector(vector: number[], targetDim: number): number[] {
    if (vector.length >= targetDim) {
      return this.l2Normalize(vector.slice(0, targetDim));
    }
    const result = new Array(targetDim).fill(0);
    for (let i = 0; i < vector.length; i++) {
      result[i] = vector[i];
    }
    return this.l2Normalize(result);
  }

  /**
   * Generates a 1536-dimensional L2-normalized unit vector based on text token hashes.
   * Used only when activeProviderName === 'mock' so real semantic vector spaces
   * are never polluted by incompatible hash vectors.
   */
  generateDeterministicVector(text: string, dim: number): number[] {
    const vector = new Array(dim).fill(0);
    const words = text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .split(/\s+/)
      .filter((w) => w.length > 2);

    if (words.length === 0) {
      vector[0] = 1;
      return vector;
    }

    for (const word of words) {
      let hash = 0;
      for (let i = 0; i < word.length; i++) {
        hash = (hash << 5) - hash + word.charCodeAt(i);
        hash |= 0;
      }

      const index = Math.abs(hash) % dim;
      const weight = 1 + word.length / 10;
      vector[index] += weight;

      const index2 = Math.abs(hash * 31 + 17) % dim;
      vector[index2] += weight * 0.5;
    }

    return this.l2Normalize(vector);
  }

  private l2Normalize(vector: number[]): number[] {
    const norm = Math.sqrt(vector.reduce((sum, val) => sum + val * val, 0));
    if (norm === 0) return vector;
    return vector.map((v) => Number((v / norm).toFixed(6)));
  }
}
