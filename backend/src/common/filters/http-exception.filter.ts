import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const isHttpException = exception instanceof HttpException;
    const status = isHttpException
      ? exception.getStatus()
      : HttpStatus.INTERNAL_SERVER_ERROR;

    const message = isHttpException
      ? exception.getResponse()
      : 'Internal server error';

    const requestId = (request as Request & { requestId?: string }).requestId;

    const logPayload: Record<string, unknown> = {
      event: 'http_exception',
      statusCode: status,
      path: request.url,
      method: request.method,
      requestId,
      error:
        typeof message === 'string'
          ? message
          : (message as { message?: string }).message || 'request_failed',
    };

    if (!isHttpException && exception instanceof Error) {
      logPayload.exceptionName = exception.name;
      logPayload.exceptionMessage = exception.message;
      logPayload.stack = exception.stack;
    } else if (!isHttpException && exception !== undefined) {
      logPayload.exceptionDetail = String(exception);
    }

    this.logger.error(logPayload);

    response.status(status).json({
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: request.url,
      requestId,
      error: typeof message === 'string' ? message : (message as any).message || message,
    });
  }
}
