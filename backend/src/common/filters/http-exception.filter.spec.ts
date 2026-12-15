import { ArgumentsHost, HttpException, HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AllExceptionsFilter } from './http-exception.filter';

describe('AllExceptionsFilter', () => {
  let filter: AllExceptionsFilter;

  beforeEach(() => {
    filter = new AllExceptionsFilter();
  });

  const makeHost = (overrides: { headersSent?: boolean; writableEnded?: boolean } = {}) => {
    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    const end = jest.fn();
    const response = {
      headersSent: overrides.headersSent ?? false,
      writableEnded: overrides.writableEnded ?? false,
      status,
      end,
    };
    const request = {
      url: '/api/test',
      method: 'POST',
      requestId: 'req-123',
    };
    const host = {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => request,
      }),
    } as unknown as ArgumentsHost;

    return { host, response, status, json, end };
  };

  it('maps HttpException status and payload', () => {
    const { host, status, json } = makeHost();
    filter.catch(new HttpException('Forbidden resource', HttpStatus.FORBIDDEN), host);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 403,
        error: 'Forbidden resource',
        requestId: 'req-123',
      }),
    );
  });

  it('maps Prisma P2002 unique constraint to 409 Conflict', () => {
    const { host, status, json } = makeHost();
    const err = new Prisma.PrismaClientKnownRequestError('Unique failed', {
      code: 'P2002',
      clientVersion: '6.3.0',
    });

    filter.catch(err, host);

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 409,
        error: 'A record with the provided unique value already exists',
      }),
    );
  });

  it('maps Prisma P2003 foreign key and P2025 not found errors to 400 and 404', () => {
    const fkHost = makeHost();
    filter.catch(
      new Prisma.PrismaClientKnownRequestError('FK failed', {
        code: 'P2003',
        clientVersion: '6.3.0',
      }),
      fkHost.host,
    );
    expect(fkHost.status).toHaveBeenCalledWith(400);

    const notFoundHost = makeHost();
    filter.catch(
      new Prisma.PrismaClientKnownRequestError('Not found', {
        code: 'P2025',
        clientVersion: '6.3.0',
      }),
      notFoundHost.host,
    );
    expect(notFoundHost.status).toHaveBeenCalledWith(404);
  });

  it('does not write JSON when headersSent is already true (e.g. active SSE stream)', () => {
    const { host, status, json, end } = makeHost({
      headersSent: true,
      writableEnded: false,
    });

    filter.catch(new Error('stream interrupted'), host);

    expect(status).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(1);
  });
});
