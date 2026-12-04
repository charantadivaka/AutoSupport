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

  it('throws in production when secrets are weak, identical, or REDIS_URL is missing', () => {
    expect(() =>
      validateEnvironment({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
        JWT_SECRET: 'short-secret',
        JWT_REFRESH_SECRET: 'b9f8c7e6d5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f1',
        REDIS_URL: 'redis://localhost:6379',
      }),
    ).toThrow(/JWT_SECRET in production/);

    expect(() =>
      validateEnvironment({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
        JWT_SECRET: 'a9f8c7e6d5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0',
        JWT_REFRESH_SECRET: 'a9f8c7e6d5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0',
        REDIS_URL: 'redis://localhost:6379',
      }),
    ).toThrow(/independent/);

    expect(() =>
      validateEnvironment({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
        JWT_SECRET: 'a9f8c7e6d5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0',
        JWT_REFRESH_SECRET: 'b9f8c7e6d5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f1',
      }),
    ).toThrow(/REDIS_URL/);
  });

  it('returns the validated config when required secrets and REDIS_URL are provided', () => {
    delete process.env.DATABASE_URL;
    delete process.env.JWT_SECRET;
    delete process.env.JWT_REFRESH_SECRET;
    const config = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
      JWT_SECRET: 'a9f8c7e6d5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0',
      JWT_REFRESH_SECRET: 'b9f8c7e6d5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f1',
      REDIS_URL: 'redis://localhost:6379',
      LLM_PROVIDER: 'mock',
      PORT: '4000',
    };

    expect(validateEnvironment(config)).toBe(config);
  });
});
