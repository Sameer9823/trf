import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migratePool } from './db.js';
import { config } from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');
const LOCK_KEY = 727401; // advisory lock so two servers never migrate at once

/** Detect if the host is a Neon pooled connection (contains '-pooler'). */
function isPooledNeonHost(host: string): boolean {
  return host.includes('-pooler');
}

export async function runMigrations(): Promise<string[]> {
  // Determine the host that will be used for migrations.
  const migrateHost = config.DATABASE_MIGRATE_HOST ?? config.DATABASE_HOST;
  
  // Refuse to run migrations on a pooled Neon connection - advisory locks don't work through pgbouncer.
  // Only refuse if there's no separate migrate host configured (i.e., both are pooled).
  if (isPooledNeonHost(migrateHost)) {
    throw new Error(
      `Refusing to run migrations on a pooled Neon host (${migrateHost}). ` +
      `Migrations require a direct (non-pooled) connection because they use pg_advisory_lock, ` +
      `which only works on a direct connection. ` +
      `Set DATABASE_MIGRATE_HOST to the direct connection host from your Neon dashboard ` +
      `(the one without '-pooler' in the hostname), or use a non-pooled DATABASE_HOST.`
    );
  }

  const client = await migratePool.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
        console.log(`Applied migration ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    client.release();
  }
  return applied;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runMigrations()
    .then((a) => { console.log(a.length ? `Done. ${a.length} migration(s) applied.` : 'Database is up to date.'); return migratePool.end(); })
    .catch((e) => { console.error(e.message); process.exit(1); });
}