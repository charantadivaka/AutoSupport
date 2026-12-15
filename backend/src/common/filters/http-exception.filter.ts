import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Request, Response } from 'express';

const PRISMA_ERROR_MAP: Record<
  string,
  { status: HttpStatus; message: string }
> = {
  P2002: {
    status: HttpStatus.CONFLICT,
    message: 'A record with the provided unique value already exists',
  },
  P2003: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Referenced record does not exist',
  },
  P2023: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Invalid identifier format',
  },
  P2025: {
    status: HttpStatus.NOT_FOUND,
    message: 'Requested record was not found',
  },
};

function resolvePrismaHttpError(
  exception: unknown,
): { status: HttpStatus; message: string } | null {
  if (
    exception instanceof Prisma.PrismaClientKnownRequestError ||
    (exception &&
      typeof exception === 'object' &&
      (exception as { name?: string }).name ===
        'PrismaClientKnownRequestError' &&
      typeof (exception as { code?: unknown }).code === 'string')
  ) {
    const known = exception as {
      code: string;
      meta?: { code?: string };
    };
    if (known.code === 'P2010' && known.meta?.code === '22P02') {
      return {
        status: HttpStatus.BAD_REQUEST,
        message: 'Invalid identifier format',
      };
    }
    return PRISMA_ERROR_MAP[known.code] ?? null;
  }

  if (
    exception instanceof Prisma.PrismaClientValidationError ||
    (exception &&
      typeof exception === 'object' &&
      (exception as { name?: string }).name === 'PrismaClientValidationError')
  ) {
    return {
      status: HttpStatus.BAD_REQUEST,
      message: 'Invalid request parameters',
    };
  }

  return null;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const isHttpException = exception instanceof HttpException;
    const prismaError = !isHttpException
      ? resolvePrismaHttpError(exception)
      : null;

    const status = isHttpException
      ? exception.getStatus()
      : prismaError
      ? prismaError.status
      : HttpStatus.INTERNAL_SERVER_ERROR;

    const message = isHttpException
      ? exception.getResponse()
      : prismaError
      ? prismaError.message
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
      if (!prismaError) {
        logPayload.stack = exception.stack;
      }
    } else if (!isHttpException && exception !== undefined) {
      logPayload.exceptionDetail = String(exception);
    }

    this.logger.error(logPayload);

    if (response.headersSent) {
      if (!response.writableEnded) {
        response.end();
      }
      return;
    }

    response.status(status).json({
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: request.url,
      requestId,
      error:
        typeof message === 'string'
          ? message
          : (message as any).message || message,
    });
  }
}
