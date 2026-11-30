import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand, HeadBucketCommand } from '@aws-sdk/client-s3';

/** Resolves the document directory, using process.env override for testing. */
function getDocumentDir(): string {
  return path.resolve(process.env.DOCUMENT_DIR ?? config.DOCUMENT_DIR);
}

export interface FileMeta {
  contentType: string;
  contentLength: number;
}

/** Storage driver interface. */
export interface StorageDriver {
  /** Upload a file. Returns the object key used. */
  put(key: string, body: Uint8Array | ReadableStream, meta: FileMeta): Promise<string>;
  /** Get a file as a readable stream. Returns null if not found. */
  get(key: string): Promise<ReadableStream | null>;
  /** Delete a file. No-op if not found. */
  delete(key: string): Promise<void>;
  /** Check if a file exists. */
  exists(key: string): Promise<boolean>;
  /** Health check: verify the storage is reachable. */
  healthCheck(): Promise<{ ok: boolean; error?: string }>;
}

/** Validates a file name component (no path separators, no traversal). */
export function validateFileName(name: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(name);
}

/** Builds an object key from kind and file name. */
export function buildKey(kind: string, fileName: string): string {
  if (!validateFileName(fileName)) {
    throw new Error(`Invalid file name: ${fileName}`);
  }
  return `${kind}/${fileName}`;
}

/** Local storage driver (current behavior). */
export function createLocalDriver(): StorageDriver {
  return {
    async put(key: string, body: Uint8Array | ReadableStream, _meta: FileMeta): Promise<string> {
      const fullPath = path.join(getDocumentDir(), key);
      const dir = path.dirname(fullPath);
      await fs.mkdir(dir, { recursive: true });

      if (body instanceof Uint8Array) {
        await fs.writeFile(fullPath, body);
      } else {
        const chunks: Uint8Array[] = [];
        for await (const chunk of body) {
          chunks.push(chunk);
        }
        await fs.writeFile(fullPath, Buffer.concat(chunks));
      }
      return key;
    },

    async get(key: string): Promise<ReadableStream | null> {
      const fullPath = path.join(getDocumentDir(), key);
      try {
        await fs.access(fullPath, fs.constants.R_OK);
      } catch {
        // Fallback: check for file directly under DOCUMENT_DIR (legacy company-server layout)
        // e.g., DOCUMENT_DIR/fileName instead of DOCUMENT_DIR/trf-documents/fileName
        const fileName = path.basename(key);
        const legacyPath = path.join(getDocumentDir(), fileName);
        try {
          await fs.access(legacyPath, fs.constants.R_OK);
          const fileHandle = await fs.open(legacyPath, 'r');
          const stream = fileHandle.createReadStream();
          return stream as unknown as ReadableStream;
        } catch {
          return null;
        }
      }
      const fileHandle = await fs.open(fullPath, 'r');
      const stream = fileHandle.createReadStream();
      return stream as unknown as ReadableStream;
    },

    async delete(key: string): Promise<void> {
      const fullPath = path.join(getDocumentDir(), key);
      await fs.rm(fullPath, { force: true }).catch(() => undefined);
    },

    async exists(key: string): Promise<boolean> {
      const fullPath = path.join(getDocumentDir(), key);
      try {
        await fs.access(fullPath, fs.constants.R_OK);
        return true;
      } catch {
        // Fallback: check for file directly under DOCUMENT_DIR (legacy company-server layout)
        const fileName = path.basename(key);
        const legacyPath = path.join(getDocumentDir(), fileName);
        try {
          await fs.access(legacyPath, fs.constants.R_OK);
          return true;
        } catch {
          return false;
        }
      }
    },

    async healthCheck(): Promise<{ ok: boolean; error?: string }> {
      try {
        await fs.mkdir(getDocumentDir(), { recursive: true });
        const testFile = path.join(getDocumentDir(), '.health-check');
        await fs.writeFile(testFile, 'ok');
        await fs.rm(testFile, { force: true });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    },
  };
}

/** S3 storage driver (Neon Object Storage, Cloudflare R2, AWS S3, etc.). */
export function createS3Driver(): StorageDriver {
  const client = new S3Client({
    endpoint: config.S3_ENDPOINT!,
    region: config.S3_REGION!,
    credentials: {
      accessKeyId: config.S3_ACCESS_KEY_ID!,
      secretAccessKey: config.S3_SECRET_ACCESS_KEY!,
    },
    forcePathStyle: config.S3_FORCE_PATH_STYLE,
  });

  return {
    async put(key: string, body: Uint8Array | ReadableStream, meta: FileMeta): Promise<string> {
      const command = new PutObjectCommand({
        Bucket: config.S3_BUCKET,
        Key: key,
        Body: body instanceof Uint8Array ? body : body,
        ContentType: meta.contentType,
        ContentLength: meta.contentLength,
      });
      await client.send(command);
      return key;
    },

    async get(key: string): Promise<ReadableStream | null> {
      const command = new GetObjectCommand({
        Bucket: config.S3_BUCKET,
        Key: key,
      });
      try {
        const response = await client.send(command);
        return response.Body as ReadableStream;
      } catch (err) {
        if ((err as any).name === 'NotFound' || (err as any).Code === 'NoSuchKey') {
          return null;
        }
        throw err;
      }
    },

    async delete(key: string): Promise<void> {
      const command = new DeleteObjectCommand({
        Bucket: config.S3_BUCKET,
        Key: key,
      });
      await client.send(command).catch(() => undefined);
    },

    async exists(key: string): Promise<boolean> {
      const command = new HeadObjectCommand({
        Bucket: config.S3_BUCKET,
        Key: key,
      });
      try {
        await client.send(command);
        return true;
      } catch (err) {
        if ((err as any).name === 'NotFound' || (err as any).Code === 'NoSuchKey') {
          return false;
        }
        throw err;
      }
    },

    async healthCheck(): Promise<{ ok: boolean; error?: string }> {
      try {
        const command = new HeadBucketCommand({
          Bucket: config.S3_BUCKET,
        });
        await client.send(command);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    },
  };
}

/** Factory function to create the configured driver. */
export async function createStorageDriver(): Promise<StorageDriver> {
  if (config.STORAGE_DRIVER === 's3') {
    return createS3Driver();
  }
  return createLocalDriver();
}