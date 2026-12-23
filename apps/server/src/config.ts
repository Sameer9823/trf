import 'dotenv/config';
import { z } from 'zod';
import path from 'node:path';

function parseEmailSecure(val: string | undefined): boolean {
  if (!val) return true; // default
  const v = val.trim().toLowerCase();
  return v === 'true' || v === '1';
}

function parseBool(val: string | undefined): boolean {
  if (!val) return false; // default
  const v = val.trim().toLowerCase();
  return v === 'true' || v === '1';
}

const schema = z.object({
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().int().default(4000),
  LOG_DIR: z.string().default('./logs'),
  DATABASE_HOST: z.string().min(1),
  DATABASE_PORT: z.coerce.number().int().default(5432),
  DATABASE_NAME: z.string().min(1),
  DATABASE_USER: z.string().min(1),
  DATABASE_PASSWORD: z.string().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().default(10),
  /** Use SSL/TLS for PostgreSQL connection (e.g., for Neon). Certificate verification is ON. */
  DATABASE_SSL: z.string().optional().transform(parseBool).default('false'),
  /** Connection timeout in ms. 10000 is safer if the database may be waking up (e.g., Neon scale-to-zero). */
  DATABASE_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  /** Optional: separate host for migrations and advisory locks (direct connection).
   * If not set, falls back to DATABASE_HOST. Set to the direct (non-pooled) host
   * from your Neon dashboard (the one without '-pooler' in the hostname).
   * Render: set DATABASE_HOST to the pooled host, DATABASE_MIGRATE_HOST to the direct host. */
  DATABASE_MIGRATE_HOST: z.string().optional(),
  /** Required from Phase 2 on: signing access and refresh tokens. */
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  LOGIN_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  LOGIN_LOCK_MINUTES: z.coerce.number().int().min(1).max(120).default(15),
  /** Seeded only by the admin:seed script, never by the server on start. */
  ADMIN_USERNAME: z.string().min(1).optional(),
  ADMIN_PASSWORD: z.string().min(12).optional(),
  ADMIN_EMPLOYEE_CODE: z.string().min(1).optional(),
  ADMIN_FULL_NAME: z.string().min(1).optional(),
  ADMIN_EMAIL: z.string().email().optional(),
  /** Email configuration for Zoho SMTP (company mailbox for password resets) */
  EMAIL_HOST: z.string().default('smtp.zoho.in'),
  EMAIL_PORT: z.coerce.number().int().default(465),
  EMAIL_SECURE: z.string().optional().transform(parseEmailSecure).default('true'),
  EMAIL_USER: z.string().optional(),
  EMAIL_PASS: z.string().optional(),
  EMAIL_FROM: z.string().email().optional(),
  /** Frontend URL for password reset links */
  FRONTEND_URL: z.string().url().optional(),
  /** Directory where generated TRF PDF documents are stored (used only when STORAGE_DRIVER=local). */
  DOCUMENT_DIR: z.string().default('./storage/documents'),
  /** Allowed CORS origin for the Electron app. Defaults to a restrictive value. */
  CORS_ORIGIN: z.string().url().optional(),
  /** Storage driver: 'local' (default, uses DOCUMENT_DIR) or 's3' (uses S3-compatible bucket). */
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  /** S3-compatible endpoint (e.g., https://<account>.r2.cloudflarestorage.com). Required when STORAGE_DRIVER=s3. */
  S3_ENDPOINT: z.string().url().optional(),
  /** S3 region (e.g., ap-southeast-1). Required when STORAGE_DRIVER=s3. */
  S3_REGION: z.string().min(1).optional(),
  /** S3 bucket name. Required when STORAGE_DRIVER=s3. */
  S3_BUCKET: z.string().min(1).optional(),
  /** S3 access key ID. Required when STORAGE_DRIVER=s3. */
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  /** S3 secret access key. Required when STORAGE_DRIVER=s3. */
  S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  /** Force path-style addressing (required for Neon Object Storage). Default true. */
  S3_FORCE_PATH_STYLE: z.string().optional().transform(parseBool).default('true'),
  /** Zoho Mail OAuth (India data centre) for PR module */
  ZOHO_CLIENT_ID: z.string().optional(),
  ZOHO_CLIENT_SECRET: z.string().optional(),
  ZOHO_REDIRECT_URI: z.string().url().optional(),
  /** Base URL for approval links in emails (e.g., https://trf.company.com) */
  PUBLIC_URL: z.string().url().optional(),
  /** Encryption key for Zoho refresh tokens (32 bytes base64). Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" */
  ZOHO_ENCRYPTION_KEY: z.string().optional(),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const missing = parsed.error.issues.map((i) => `${i.path.join('.')}${i.message ? ` (${i.message})` : ''}`).join(', ');
  console.error(`Invalid server configuration. Check these variables in .env: ${missing}`);
  process.exit(1);
}

// Validate S3 settings when using S3 driver
if (parsed.data.STORAGE_DRIVER === 's3') {
  const required: (keyof typeof parsed.data)[] = ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
  const missing = required.filter((k) => !parsed.data[k]);
  if (missing.length > 0) {
    console.error(`STORAGE_DRIVER=s3 requires: ${missing.join(', ')}`);
    process.exit(1);
  }
}

export const config = parsed.data;
export const APP_VERSION = '0.2.0';

/** Absolute path to the document directory, resolved once at startup (used only for local driver). */
export const DOCUMENT_DIR = path.resolve(config.DOCUMENT_DIR);
