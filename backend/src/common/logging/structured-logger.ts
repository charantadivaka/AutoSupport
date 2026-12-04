import { LoggerService } from '@nestjs/common';
import pino, { DestinationStream, Logger as PinoLogger } from 'pino';

/**
 * Nest LoggerService backed by pino JSON logs.
 *
 * Passes structured objects directly into pino (instead of pre-stringifying them)
 * so pino's redact rules scrub passwords, tokens, cookies, and API keys before
 * they reach log streams.
 */
export class StructuredLogger implements LoggerService {
  private readonly logger: PinoLogger;

  constructor(destination?: DestinationStream) {
    this.logger = pino(
      {
        level:
          process.env.LOG_LEVEL ||
          (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
        redact: {
          paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            'password',
            'passwordHash',
            'apiKey',
            'token',
            'accessToken',
            'refreshToken',
            'authorization',
            'secret',
            '*.password',
            '*.passwordHash',
            '*.token',
            '*.accessToken',
            '*.refreshToken',
            '*.apiKey',
            '*.authorization',
            '*.secret',
          ],
          censor: '[REDACTED]',
        },
        base: {
          service: 'ai-customer-support-backend',
        },
      },
      destination,
    );
  }

  log(message: unknown, ...optionalParams: unknown[]) {
    const { payload, text } = this.formatLogArgs(message, optionalParams[0]);
    this.logger.info(payload, text);
  }

  error(message: unknown, ...optionalParams: unknown[]) {
    // NestJS Logger passes either (msg, stack, context) or (msg, context)
    const hasTrace = optionalParams.length >= 2;
    const trace = hasTrace ? optionalParams[0] : undefined;
    const context = hasTrace ? optionalParams[1] : optionalParams[0];
    const { payload, text } = this.formatLogArgs(message, context, trace);
    this.logger.error(payload, text);
  }

  warn(message: unknown, ...optionalParams: unknown[]) {
    const { payload, text } = this.formatLogArgs(message, optionalParams[0]);
    this.logger.warn(payload, text);
  }

  debug?(message: unknown, ...optionalParams: unknown[]) {
    const { payload, text } = this.formatLogArgs(message, optionalParams[0]);
    this.logger.debug(payload, text);
  }

  verbose?(message: unknown, ...optionalParams: unknown[]) {
    const { payload, text } = this.formatLogArgs(message, optionalParams[0]);
    this.logger.trace(payload, text);
  }

  private formatLogArgs(
    message: unknown,
    context?: unknown,
    trace?: unknown,
  ): { payload: Record<string, unknown>; text: string } {
    const payload: Record<string, unknown> = {};
    if (context !== undefined) {
      payload.context = context;
    }
    if (trace !== undefined) {
      payload.trace = trace;
    }

    if (message instanceof Error) {
      payload.err = { name: message.name, message: message.message, stack: message.stack };
      return { payload, text: message.message };
    }

    if (message !== null && typeof message === 'object' && !Array.isArray(message)) {
      Object.assign(payload, message as Record<string, unknown>);
      return { payload, text: typeof (message as any).event === 'string' ? (message as any).event : 'structured_log' };
    }

    if (typeof message === 'string') {
      const trimmed = message.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            Object.assign(payload, parsed as Record<string, unknown>);
            return {
              payload,
              text: typeof parsed.event === 'string' ? parsed.event : 'structured_log',
            };
          }
        } catch {
          // Fall through to plain string logging
        }
      }
      return { payload, text: message };
    }

    return { payload, text: String(message) };
  }
}
