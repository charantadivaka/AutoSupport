import { Module } from '@nestjs/common';
import { AiService } from './ai.service';
import { AiController } from './ai.controller';
import { GeminiAiProvider } from './providers/gemini.provider';
import { OpenAiProvider } from './providers/openai.provider';
import { AnthropicAiProvider } from './providers/anthropic.provider';
import { MockAiProvider } from './providers/mock.provider';
import { EvaluationController } from './eval/evaluation.controller';
import { EvaluationService } from './eval/evaluation.service';
import { GuardrailsModule } from '../common/guardrails/guardrails.module';

@Module({
  imports: [GuardrailsModule],
  controllers: [AiController, EvaluationController],
  providers: [
    AiService,
    GeminiAiProvider,
    OpenAiProvider,
    AnthropicAiProvider,
    MockAiProvider,
    EvaluationService,
  ],
  exports: [AiService, EvaluationService],
})
export class AiModule {}
