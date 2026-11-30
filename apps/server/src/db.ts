import { Pool, PoolClient, types } from 'pg';
import { config } from './config.js';

// A PostgreSQL DATE is a calendar day with no time and no zone. node-pg would
// hand it back as a local-midnight Date, and any toISOString() call would then
// move it one day earlier east of Greenwich (for example in India). Keep the
// plain YYYY-MM-DD text so every consumer formats the day it was given.
types.setTypeParser(1082, (value: string) => value);

export const pool = new Pool({
  host: config.DATABASE_HOST,
  port: config.DATABASE_PORT,
  database: config.DATABASE_NAME,
  user: config.DATABASE_USER,
  password: config.DATABASE_PASSWORD,
  max: config.DATABASE_POOL_MAX,
  connectionTimeoutMillis: config.DATABASE_CONNECT_TIMEOUT_MS,
  idleTimeoutMillis: 30000,
  ...(config.DATABASE_SSL ? { ssl: { rejectUnauthorized: true } } : {}),
});

// An idle client error must not crash the process.
pool.on('error', (err) => console.error('Unexpected PostgreSQL pool error', err.message));

/** Run several statements atomically. Rolls back on any error. */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function isDatabaseReachable(): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}
