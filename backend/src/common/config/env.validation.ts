/**
 * env.validation.ts
 * -----------------
 * Fail-fast startup validation for required environment variables.
 *
 * Architecture note for interviews:
 *   We intentionally use a lightweight custom validator rather than a full
 *   Joi schema here to avoid adding a heavy dependency for a simple check.
 *   The principle is "fail loudly on startup" - if JWT_SECRET is missing,
 *   we want the process to crash with a clear error message BEFORE it binds
 *   to a port and starts accepting requests with broken auth.
 *
 *   This mirrors the Twelve-Factor App methodology (Config as Environment).
 */

interface EnvSpec {
  key: string;
  description: string;
  required: boolean;
  defaultValue?: string;
}

const ENV_SPECS: EnvSpec[] = [
  {
    key: 'DATABASE_URL',
    description: 'PostgreSQL connection string (required for Prisma ORM)',
    required: true,
  },
  {
    key: 'JWT_SECRET',
    description: 'HS256 signing secret for JWT session tokens',
    required: true,
  },
  {
    key: 'NODE_ENV',
    description: 'Runtime environment (development | production | test)',
    required: false,
    defaultValue: 'development',
  },
  {
    key: 'LLM_PROVIDER',
    description: 'Active AI provider (gemini | openai | anthropic | mock)',
    required: false,
    defaultValue: 'mock',
  },
  {
    key: 'PORT',
    description: 'HTTP port the NestJS server binds to',
    required: false,
    defaultValue: '4000',
  },
];

/**
 * Validates required environment variables at application startup.
 * Accepts a config object (from NestJS ConfigModule after loading .env files)
 * and falls back to process.env when called directly.
 * Throws an Error if any required variable is absent or insecure in production.
 * Logs warnings for optional variables using fallback defaults.
 */
export function validateEnvironment(
  config: Record<string, unknown> = process.env,
): Record<string, unknown> {
  const getVar = (key: string): string | undefined => {
    const raw = config[key] ?? process.env[key];
    if (raw === undefined || raw === null) {
      return undefined;
    }
    const str = String(raw).trim();
    return str.length > 0 ? str : undefined;
  };

  const nodeEnv = getVar('NODE_ENV') || 'development';
  const skipValidation = getVar('SKIP_ENV_VALIDATION');

  if (nodeEnv === 'test' || skipValidation === 'true') {
    return config;
  }

  const missing: string[] = [];
  const warnings: string[] = [];

  for (const spec of ENV_SPECS) {
    const value = getVar(spec.key);

    if (!value) {
      if (spec.required) {
        missing.push(`  - ${spec.key}: ${spec.description}`);
      } else {
        warnings.push(
          `  - ${spec.key} not set; defaulting to "${spec.defaultValue}" (${spec.description})`,
        );
      }
    }
  }

  if (warnings.length > 0) {
    console.warn('\n[ENV] Optional environment variables missing (using defaults):');
    warnings.forEach((w) => console.warn(w));
  }

  if (missing.length > 0) {
    const message =
      '[ENV] FATAL: Required environment variables are not set:\n' +
      missing.join('\n') +
      '\n[ENV] Copy .env.example to .env.local or .env and fill in the required values.';
    console.error(`\n${message}\n`);
    throw new Error(message);
  }

  const jwtSecret = getVar('JWT_SECRET') || '';
  // Bug #16 fix: Catch known insecure dev-secret patterns in production
  const INSECURE_JWT_PATTERNS = [
    'replace-with',
    'dev-insecure',
    'dev-secret',
    'insecure-secret',
    'your-secret',
    'change-me',
    'example',
    'default',
    'placeholder',
    'autosupport-production-secure-jwt-secret',
  ];
  const isInsecureJwt =
    jwtSecret.length < 32 ||
    INSECURE_JWT_PATTERNS.some((p) => jwtSecret.toLowerCase().includes(p));

  if (nodeEnv === 'production') {
    if (isInsecureJwt) {
      const message =
        '[ENV] FATAL: JWT_SECRET in production must be a random string of at least 32 characters that does not contain common insecure patterns.';
      console.error(`\n${message}\n`);
      throw new Error(message);
    }
  } else if (isInsecureJwt) {
    console.warn(
      '\n[ENV] WARNING: JWT_SECRET appears insecure (too short or a known placeholder). Set a strong random secret before deploying to production.\n',
    );
  }

  return config;
}
