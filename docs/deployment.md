# Deploying the TRF Management System

Two separate installations: one **server** that owns the database and the API,
and one **desktop client** on each PC. No PC runs PostgreSQL.

```
  ┌──────────────────────┐        HTTPS        ┌────────────────────────────┐
  │  Desktop client      │  ─────────────────▶  │  API server                │
  │  (per PC, Electron)  │                      │  Node.js + Express         │
  │  no database, no     │                      │                            │
  │  credentials on disk │                      │  PostgreSQL (same machine) │
  └──────────────────────┘                      └────────────────────────────┘
```

The client stores only the server address. Tokens live in the Electron main
process's memory and are never written to disk.

## 1. Preparing the database

```sql
CREATE USER trf_app WITH PASSWORD 'a-long-password';
CREATE DATABASE trf_system OWNER trf_app;
REVOKE ALL ON DATABASE trf_system FROM PUBLIC;
```

`REVOKE` matters: by default a new database is readable by any PostgreSQL role on
the machine, which is not what a lab system needs.

## 2. Installing the server

```bash
git clone <repository> trf-system
cd trf-system
npm install
cp apps/server/.env.example apps/server/.env
```

Edit `apps/server/.env`:

| Variable | Notes |
| --- | --- |
| `DATABASE_HOST` / `PORT` / `NAME` / `USER` / `PASSWORD` | The values from step 1. |
| `JWT_SECRET` | **Generate, do not type.** `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`. Minimum 32 characters. Rotating it signs every employee out. |
| `LOG_DIR` | Where the daily log files go. Default `./logs`. |
| `LOG_LEVEL` | `info` normally; `debug` only while investigating. |
| `API_HOST` / `API_PORT` | Default `0.0.0.0:4000`. |
| `BACKUP_DIR` | Where `npm run backup` writes. Default `./backups`. |
| `DOCUMENT_DIR` | Where generated TRF PDFs and uploaded result PDFs are stored. **Set this to an absolute path** (e.g. `C:\trf-data\documents`) so the backup and the service account always resolve the same folder. It is part of the backup (see step 6). |

`apps/server/.env` holds the database password and the token secret. It is in
`.gitignore`. Its permissions should allow only the service account to read it.

## 3. Creating the first administrator

```bash
npm run seed:admin -w @trf/server
```

This runs only when no active administrator exists, marks the password as
"must change at first sign-in", and never runs on server start. **Remove
`ADMIN_PASSWORD` from `.env` afterwards**; leaving it there means the first
password stays written down for the life of the installation.

## 4. Building and running

```bash
npm run build:shared
npm run build -w @trf/server
npm start -w @trf/server
```

Migrations are applied automatically on start, and each is recorded in
`schema_migrations`. Running `npm run migrate -w @trf/server` on its own applies
them without starting the server.

### Running it as a service

Any supervisor works. The important settings are: restart on failure, and
restart on the exit code 1 that a fatal error produces.

**Windows (NSSM):**
```powershell
nssm install TRFApi "C:\Program Files\nodejs\node.exe" `
  "C:\trf-system\apps\server\dist\index.js"
nssm set TRFApi AppDirectory C:\trf-system\apps\server
nssm set TRFApi AppStdout C:\trf-system\logs\service.log
nssm set TRFApi Start SERVICE_AUTO_START
```

**Linux (systemd):** run `node dist/index.js` from `apps/server` as a service
account, with `EnvironmentFile` pointing at the `.env`.

## 5. Health checks

| Endpoint | Answers | Use it for |
| --- | --- | --- |
| `GET /api/health/live` | 200 whenever the process is running | A restart policy. |
| `GET /api/health/ready` | 200 only when PostgreSQL is reachable **and** migrations are applied | A load balancer or an installer check. |
| `GET /api/health` | 200 when PostgreSQL is reachable | The client's connection screen. |

None of them need a token. A server that cannot reach PostgreSQL returns **503**,
not a cheerful 200 — a health check that passes on a broken database is worse
than no check.

## 6. Backups

```bash
npm run backup -w @trf/server
```

This runs `pg_dump` in custom format and keeps 30 days of copies. Verify one:

```bash
# What should be there before you need it
npm run backup:counts -w @trf/server
```

**The documents are part of the backup.** Generated TRF PDFs and uploaded result
PDFs live on disk under `DOCUMENT_DIR`, not in the database, so after a successful
dump the backup also copies `DOCUMENT_DIR` into a `<database>-<timestamp>-documents`
folder beside the dump. Both the dumps and the document folders are kept for 30
days and pruned together. If `DOCUMENT_DIR` does not exist yet (nothing generated),
the copy is skipped. A failure to copy the documents marks the run as failed, so an
incomplete backup is never reported as a clean one.

To check a dump is really restorable:

```powershell
& "C:\Program Files\PostgreSQL\16\bin\pg_restore.exe" --list <file>.dump
```

**The tool version must match the server.** A dump written by a newer `pg_dump`
uses a newer archive format that the server's own `pg_restore` refuses
("unsupported version in file header"). The backup script detects the server's
version and picks the matching `pg_dump`, and says which one it used. If it
reports that no matching tool exists, install the PostgreSQL client tools for
the server's version.

To restore:

```powershell
createdb -h localhost -U trf_app trf_system_restored
pg_restore -h localhost -U trf_app -d trf_system_restored --no-owner <file>.dump
```

Then restore the documents that belong to that dump: copy the matching
`<database>-<timestamp>-documents` folder's contents back into `DOCUMENT_DIR`
(the timestamp matches the `.dump` file). Keep the documents and the database from
the **same** backup, or the PDFs will not line up with the rows.

Restore into a **new** database and check it before putting it into service.
Restoring over a live database overwrites it.

Schedule the backup with Task Scheduler (daily, off-hours) or cron. A backup that
has never been restored is an assumption, not a backup.

## 7. Using Neon (hosted PostgreSQL)

Neon is a serverless PostgreSQL provider that works well for this system. A few
differences from a self-hosted database:

| Aspect | Self-hosted | Neon |
| --- | --- | --- |
| Connection | Direct (host:port) | Pooled (`-pooler` host) **or** direct (non-pooler host) |
| SSL | Optional (`DATABASE_SSL=false`) | **Required** (`DATABASE_SSL=true`) |
| Scale-to-zero | Never | After 5 min idle; first query after wake adds ~1–2 s latency |
| Migrations | Direct connection | **Must use the non-pooled host** (see below) |
| Backups (`pg_dump`) | Works on any connection | **Must use the non-pooled host**; `PGSSLMODE=require` is set automatically |

### Neon configuration in `.env`

```bash
# Use the DIRECT (non-pooled) connection string for migrations, backups, and the server
DATABASE_HOST=ep-xxx.us-east-1.aws.neon.tech   # NOT the -pooler host
DATABASE_PORT=5432
DATABASE_NAME=neondb
DATABASE_USER=neondb_owner
DATABASE_PASSWORD=...
DATABASE_SSL=true
# Give the connection a few extra seconds for a cold start after scale-to-zero
DATABASE_CONNECT_TIMEOUT_MS=10000
```

**Why the direct host?** Migrations and `pg_dump` backups use features that only
work on a direct connection. Migrations use `pg_advisory_lock`, which the pooled
host (`-pooler`) terminates; a `pg_dump` through pgbouncer may produce an
incomplete dump. The migration script and the backup script both refuse to run
on a pooled host with a clear error. The server's normal connection pool works
fine with either host; the direct host is the safer default.

**Render (where `pg_dump` is usually not installed):** On Render, `pg_dump` is
typically not available, so `npm run backup` will not run there. Neon's
point-in-time restore is the backup for a Render deployment — check how many days
of history your Neon plan keeps. The server still uses `DATABASE_MIGRATE_HOST`
for migrations and the advisory lock.

### Important notes

- **Connection pooling:** The server's internal pool (`max: 10` by default) is
  independent of Neon's pooler. You can point `DATABASE_HOST` at the `-pooler`
  host for normal traffic if you want, but the direct host avoids the extra
  hop. The direct host is recommended.
- **`DATABASE_MIGRATE_HOST` (optional):** Set this to the direct (non-pooler)
  host when `DATABASE_HOST` is the pooled host. It is used for migrations, the
  advisory lock, and `pg_dump` backups. If unset, it falls back to
  `DATABASE_HOST` — so if `DATABASE_HOST` is pooled, both migrations and backups
  will refuse to run until you set `DATABASE_MIGRATE_HOST` to the direct host.
- **Scale-to-zero latency:** After 5 minutes of inactivity, Neon pauses the
  compute. The first query after a pause takes ~1–2 seconds while it wakes.
  `DATABASE_CONNECT_TIMEOUT_MS=10000` covers this. The client's health check
  (`/api/health`) will return 503 until the database is ready — that is
  intentional.
- **Certificate verification:** `DATABASE_SSL=true` enables TLS with
  `rejectUnauthorized: true`. Neon presents a valid public certificate, so no
  additional CA setup is needed.
- **Backups:** `npm run backup` uses `DATABASE_MIGRATE_HOST ?? DATABASE_HOST` as
  the `--host` argument to `pg_dump`. When `DATABASE_SSL=true`, the script
  automatically passes `PGSSLMODE=require`. If the effective host is still
  pooled, the backup refuses to run with a clear error telling you to set
  `DATABASE_MIGRATE_HOST`.

## 8. Neon Object Storage (S3-compatible)

The TRF system can store generated PDF documents (TRF PDFs and ARD result PDFs)
in an S3-compatible object store instead of the local filesystem. This is
required when running on Neon (hosted PostgreSQL) because the server is
stateless and the local disk is ephemeral.

### When to use it

- **Required:** Running the server on a platform without persistent local disk
  (e.g., Neon, Fly.io, Railway, containerized deployments).
- **Optional but recommended:** Any production deployment where you want durable,
  replicated document storage separate from the database server.

### Setting up a Neon Object Storage bucket

1. In the Neon console, go to **Storage** → **Create bucket**.
2. Choose **Private** (never use `public_read` — PDFs contain sensitive data).
3. Region: **Singapore (ap-southeast-1)** for lowest latency to Neon Postgres.
4. Note the bucket name, endpoint URL, access key ID, and secret access key.

> **The bucket must be Private.** PDFs contain confidential test data; a
> public-read bucket would expose every uploaded result to anyone with the URL.

### Server configuration (`.env`)

```bash
# Use S3-compatible storage (Neon Object Storage, Cloudflare R2, AWS S3, etc.)
STORAGE_DRIVER=s3
S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com   # Neon Object Storage endpoint
S3_REGION=ap-southeast-1
S3_BUCKET=trf-documents   # MUST match the real bucket name you created in the Neon console
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
# Force path-style addressing (required for Neon Object Storage)
S3_FORCE_PATH_STYLE=true
```

The server validates these at startup and fails with a clear message if any are
missing when `STORAGE_DRIVER=s3`. Keys are never logged.

> **`S3_BUCKET` must match the real bucket name.** If it does not, every
> `put`/`get`/`exists` call targets a bucket that does not exist and the server
> will report storage as unavailable. Double-check the bucket name in the Neon
> console before starting the server.

### Migrating existing files

If you are switching from local storage to S3, run the migration script to
upload all existing PDFs to the bucket:

```bash
npm run migrate:files -w @trf/server
```

This script:
- Enumerates all files referenced in the database (`ard_assignment_results` + `trf_documents`)
- Uploads each local file to the bucket under the same key (`ard-results/<name>` or `trf-documents/<name>`)
- Verifies by comparing file sizes
- Lists files in the database with no local file, and local files not in the database
- Is idempotent (skips already-uploaded files)
- **Never deletes local files** — you can verify the migration before removing them
- Prints a summary

For a dry run (no changes):

```bash
npm run migrate:files -w @trf/server -- --dry-run
```

### Backups

**The PDFs must be included in backups alongside the database.** The database
stores only the file names and metadata; the actual PDF content lives in the
bucket. A database-only backup would lose all generated documents.

Options for backing up the bucket:
1. **Neon Object Storage built-in replication:** Enable cross-region replication
   to a second bucket in another region.
2. **Periodic sync to server disk:** Run a scheduled job that syncs the bucket
   to a local directory, then include that directory in the normal `npm run backup`.
3. **Third-party backup tools:** Use tools like `rclone` or `aws s3 sync` to
   mirror the bucket to another S3-compatible store or local NAS.

### Cost estimate

Neon Object Storage pricing (Singapore region):
- **Storage:** ~$0.023 per GB-month
- **Requests:** Free (Class A and Class B operations)
- **Data transfer out:** ~$0.09 per GB (first 10 TB/month)

For a typical lab generating ~1 GB of PDFs per month, expect **~$0.023/month**
for storage plus negligible request costs. The cost scales linearly with data.

### Health check

When `STORAGE_DRIVER=s3`, the `/api/health/ready` endpoint also verifies the
bucket is reachable with a cheap HEAD request. If the bucket is unreachable,
the endpoint returns `503` with `storage: "unavailable"` and a `storageError`
field describing the problem.

## 9. Logs

`LOG_DIR` holds one file per day: `api-YYYY-MM-DD.log`, with 30 days kept and
older files removed automatically. Passwords, tokens and `Authorization` headers
are redacted before anything is written.

## 10. Upgrading

```bash
git pull
npm install
npm run build:shared
npm run build -w @trf/server
```

Then restart the service. Migrations apply on start. Take a backup first — this
is the one step where a mistake is not undoable with git.

The desktop client is installed per PC from the installer; see
`docs/installer.md`. Employees upgrade by running the new installer.

## 11. Troubleshooting

**Client says "Company server is unavailable."**
The client could not reach the API at all. From the PC, open
`http://<server>:4000/api/health/live`. No response means the service is stopped,
the port is blocked, or the address in Settings is wrong.

**Client signs in, then immediately signs out.**
The access token is being rejected immediately. `JWT_SECRET` almost certainly
changed, or the server and client are pointed at different databases. Every
employee is signed out when the secret changes; that is intended.

**"Invalid server configuration" on start.**
A required variable in `apps/server/.env` is missing. The message names it.

**Server starts but every request reports "degraded".**
PostgreSQL is not reachable: check `DATABASE_HOST`/`PORT`/`PASSWORD`, and that
PostgreSQL accepts connections from this machine.

**Two administrators, or none can be signed in.**
`npm run seed:admin` does nothing when an active administrator already exists. An
administrator must reset the other account's password under Employees.

**Log files are not appearing.**
`LOG_DIR` must be writable by the service account. Check the service account has
write permission on that folder.

**A restore finishes but the data is stale.**
Check the file's name for its timestamp and confirm it is the backup you meant.
Copies older than 30 days are deleted automatically.

## What is not covered here

- TLS termination. Run the API behind a reverse proxy that terminates TLS if the
  server is not on a trusted internal network.
- Multi-server deployment. The token counter and the audit trail assume one
  database.
- Automated backup verification. Schedule the `pg_restore --list` check above.
