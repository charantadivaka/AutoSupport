import { Writable } from 'stream';
import { StructuredLogger } from './structured-logger';

describe('StructuredLogger', () => {
  it('redacts sensitive fields in structured object logs and JSON log strings', () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });

    const logger = new StructuredLogger(stream);

    logger.log({
      event: 'login_attempt',
      password: 'super-secret-password',
      apiKey: 'sk-secret-123',
      nested: { token: 'jwt-secret-token' },
      email: 'user@example.com',
    });

    logger.warn(
      JSON.stringify({
        event: 'http_request',
        accessToken: 'bearer-abc',
        safeField: 'visible',
      }),
    );

    expect(lines).toHaveLength(2);

    const first = JSON.parse(lines[0]);
    expect(first.password).toBe('[REDACTED]');
    expect(first.apiKey).toBe('[REDACTED]');
    expect(first.nested.token).toBe('[REDACTED]');
    expect(first.email).toBe('user@example.com');

    const second = JSON.parse(lines[1]);
    expect(second.accessToken).toBe('[REDACTED]');
    expect(second.safeField).toBe('visible');
  });
});
