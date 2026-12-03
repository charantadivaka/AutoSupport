import { validateEnvironment } from './env.validation';

describe('validateEnvironment', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.SKIP_ENV_VALIDATION;
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('skips validation in test environment', () => {
    process.env.NODE_ENV = 'test';
    delete process.env.DATABASE_URL;
    delete process.env.JWT_SECRET;
    expect(() => validateEnvironment()).not.toThrow();
  });

  it('skips validation when SKIP_ENV_VALIDATION is true', () => {
    expect(() =>
      validateEnvironment({
        NODE_ENV: 'production',
        SKIP_ENV_VALIDATION: 'true',
      }),
    ).not.toThrow();
  });

  it('throws when required variables are missing outside test mode', () => {
    delete process.env.DATABASE_URL;
    delete process.env.JWT_SECRET;
    expect(() =>
      validateEnvironment({
        NODE_ENV: 'development',
      }),
    ).toThrow(/Required environment variables are not set/);
  });

  it('throws in production when JWT_SECRET is too short or uses an insecure pattern', () => {
    expect(() =>
      validateEnvironment({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
        JWT_SECRET: 'short-secret',
      }),
    ).toThrow(/JWT_SECRET in production/);

    expect(() =>
      validateEnvironment({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
        JWT_SECRET: 'replace-with-a-very-long-secret-string-over-32-chars',
      }),
    ).toThrow(/JWT_SECRET in production/);
  });

  it('returns the validated config when DATABASE_URL and a strong JWT_SECRET are provided', () => {
    delete process.env.DATABASE_URL;
    delete process.env.JWT_SECRET;
    const config = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
      JWT_SECRET: 'a9f8c7e6d5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0',
      LLM_PROVIDER: 'mock',
      PORT: '4000',
    };

    expect(validateEnvironment(config)).toBe(config);
  });
});
