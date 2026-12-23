import crypto from 'node:crypto';
import { config } from '../config.js';
import { buildLogger } from './logger.js';

const ZOHO_AUTH_URL = 'https://accounts.zoho.in/oauth/v2/token';
const ZOHO_API_BASE = 'https://mail.zoho.in/api';
const ZOHO_AUTHORIZE_URL = 'https://accounts.zoho.in/oauth/v2/auth';

const REQUIRED_SCOPES = [
  'ZohoMail.accounts.READ',
  'ZohoMail.messages.CREATE',
  'ZohoMail.attachments.CREATE',
];

let loggerInstance: ReturnType<typeof buildLogger> | null = null;
function getLogger() {
  if (!loggerInstance) loggerInstance = buildLogger();
  return loggerInstance;
}

/** Derives a 32-byte encryption key from the base64-encoded env var. */
function getEncryptionKey(): Buffer {
  const b64 = config.ZOHO_ENCRYPTION_KEY;
  if (!b64) {
    throw new Error('ZOHO_ENCRYPTION_KEY not set. Generate with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"');
  }
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) {
    throw new Error('ZOHO_ENCRYPTION_KEY must decode to exactly 32 bytes');
  }
  return key;
}

/** Encrypts a token using AES-256-GCM. Returns base64(iv + ciphertext + authTag). */
export function encryptToken(plaintext: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12); // 96-bit IV for GCM
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, ciphertext, authTag]).toString('base64');
}

/** Decrypts a token encrypted with encryptToken. */
export function decryptToken(encrypted: string): string {
  const key = getEncryptionKey();
  const data = Buffer.from(encrypted, 'base64');
  if (data.length < 12 + 16) { // IV (12) + authTag (16) minimum
    throw new Error('Invalid encrypted token format');
  }
  const iv = data.subarray(0, 12);
  const authTag = data.subarray(data.length - 16);
  const ciphertext = data.subarray(12, data.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}

export interface ZohoTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date; // When the access token expires
  scopes: string[];
  accountId: string; // Zoho's account ID (organization ID)
  email: string; // The connected email address
}

export interface ZohoAccountInfo {
  accountId: string;
  email: string;
  displayName: string;
}

/** Exchange authorization code for tokens. */
export async function exchangeCodeForTokens(code: string): Promise<ZohoTokens> {
  if (!config.ZOHO_CLIENT_ID || !config.ZOHO_CLIENT_SECRET || !config.ZOHO_REDIRECT_URI) {
    throw new Error('Zoho OAuth not configured. Set ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REDIRECT_URI');
  }

  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: config.ZOHO_CLIENT_ID,
    client_secret: config.ZOHO_CLIENT_SECRET,
    redirect_uri: config.ZOHO_REDIRECT_URI,
    code,
  });

  const res = await fetch(ZOHO_AUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });

  const data = await res.json() as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
    error_description?: string;
  };

  if (!res.ok || !data.access_token) {
    getLogger().error({ err: data }, 'Zoho token exchange failed');
    throw new Error(data.error_description ?? data.error ?? 'Failed to exchange code for tokens');
  }

  const expiresAt = new Date(Date.now() + (data.expires_in ?? 3600) * 1000);
  const scopes = data.scope?.split(',').map(s => s.trim()) ?? REQUIRED_SCOPES;

  // Fetch account info to get the account ID and email
  const accountInfo = await getAccountInfo(data.access_token);
  
  // Verify the email matches the employee's email (checked at caller level)
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? '',
    expiresAt,
    scopes,
    accountId: accountInfo.accountId,
    email: accountInfo.email,
  };
}

/** Refresh access token using refresh token. */
export async function refreshAccessToken(refreshToken: string): Promise<{ accessToken: string; expiresAt: Date }> {
  if (!config.ZOHO_CLIENT_ID || !config.ZOHO_CLIENT_SECRET) {
    throw new Error('Zoho OAuth not configured');
  }

  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: config.ZOHO_CLIENT_ID,
    client_secret: config.ZOHO_CLIENT_SECRET,
    refresh_token: refreshToken,
  });

  const res = await fetch(ZOHO_AUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });

  const data = await res.json() as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!res.ok || !data.access_token) {
    getLogger().error({ err: data }, 'Zoho token refresh failed');
    throw new Error(data.error_description ?? data.error ?? 'Failed to refresh access token');
  }

  return {
    accessToken: data.access_token,
    expiresAt: new Date(Date.now() + (data.expires_in ?? 3600) * 1000),
  };
}

/** Get account info (account ID and email) using access token. */
export async function getAccountInfo(accessToken: string): Promise<ZohoAccountInfo> {
  const res = await fetch(`${ZOHO_API_BASE}/accounts`, {
    headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
  });

  const data = await res.json() as {
    data?: Array<{ accountId: string; emailAddress: string; displayName: string }>;
    error?: { message: string; code: string };
  };

  if (!res.ok || !data.data?.[0]) {
    getLogger().error({ err: data }, 'Failed to fetch Zoho account info');
    throw new Error(data.error?.message ?? 'Failed to fetch Zoho account info');
  }

  const account = data.data[0];
  return {
    accountId: account.accountId,
    email: account.emailAddress,
    displayName: account.displayName,
  };
}

/** Build the authorization URL for the desktop app to open. */
export function buildAuthUrl(state: string): string {
  if (!config.ZOHO_CLIENT_ID || !config.ZOHO_REDIRECT_URI) {
    throw new Error('Zoho OAuth not configured');
  }
  const params = new URLSearchParams({
    client_id: config.ZOHO_CLIENT_ID,
    scope: REQUIRED_SCOPES.join(','),
    response_type: 'code',
    redirect_uri: config.ZOHO_REDIRECT_URI,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  return `${ZOHO_AUTHORIZE_URL}?${params.toString()}`;
}

/** Revoke tokens on Zoho (best effort). */
export async function revokeTokens(accessToken: string): Promise<void> {
  try {
    await fetch(`${ZOHO_AUTH_URL}?token=${accessToken}`, { method: 'POST' });
  } catch {
    // Ignore revocation errors; we'll mark revoked locally anyway
  }
}

/** Send an email via Zoho Mail API with optional PDF attachment. */
export interface SendMailOptions {
  accessToken: string;
  accountId: string;
  from: string; // Must match the connected email
  to: string;
  cc?: string;
  subject: string;
  html: string;
  text?: string;
  attachments?: Array<{
    fileName: string;
    content: Buffer;
    mimeType: string;
  }>;
}

export async function sendMail(options: SendMailOptions): Promise<{ messageId: string }> {
  const { accessToken, accountId, ...mail } = options;
  
  // Build multipart form data for Zoho Mail API
  const boundary = `----WebKitFormBoundary${crypto.randomBytes(16).toString('hex')}`;
  const parts: Buffer[] = [];

  // JSON part
  const jsonPart = {
    fromAddress: mail.from,
    toAddress: mail.to.split(',').map(e => e.trim()),
    ccAddress: mail.cc ? mail.cc.split(',').map(e => e.trim()) : [],
    subject: mail.subject,
    content: mail.html,
    mailFormat: 'html',
    textContent: mail.text ?? mail.html.replace(/<[^>]*>/g, ''),
  };
  
  parts.push(Buffer.from(`--${boundary}\r\n`));
  parts.push(Buffer.from(`Content-Type: application/json\r\n\r\n`));
  parts.push(Buffer.from(JSON.stringify(jsonPart) + '\r\n'));

  // Attachment parts
  if (mail.attachments) {
    for (const att of mail.attachments) {
      parts.push(Buffer.from(`--${boundary}\r\n`));
      parts.push(Buffer.from(`Content-Type: ${att.mimeType}\r\n`));
      parts.push(Buffer.from(`Content-Disposition: attachment; filename="${att.fileName}"\r\n\r\n`));
      parts.push(att.content);
      parts.push(Buffer.from('\r\n'));
    }
  }

  parts.push(Buffer.from(`--${boundary}--\r\n`));
  const body = Buffer.concat(parts);

  const res = await fetch(`${ZOHO_API_BASE}/accounts/${accountId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Zoho-oauthtoken ${accessToken}`,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    },
    body,
  });

  const data = await res.json() as {
    data?: { messageId: string };
    error?: { message: string; code: string };
  };

  if (!res.ok || !data.data?.messageId) {
    getLogger().error({ err: data }, 'Zoho send mail failed');
    throw new Error(data.error?.message ?? 'Failed to send email via Zoho');
  }

  return { messageId: data.data.messageId };
}

import { QueryRunner } from './pr-email.js';

interface ZohoMailboxRow {
  access_token_enc: string;
  refresh_token_enc: string;
  token_expires_at: Date;
  scopes: string[];
  zoho_account_id: string;
  email: string;
}

/** Get a valid access token for an employee, refreshing if needed. */
export async function getValidAccessToken(
  client: QueryRunner,
  employeeId: number
): Promise<{ accessToken: string; accountId: string; email: string }> {
  const result = await client.query(
    `SELECT access_token_enc, refresh_token_enc, token_expires_at, scopes, zoho_account_id, email
     FROM zoho_mailboxes WHERE employee_id = $1 AND is_active = TRUE`,
    [employeeId],
  );

  const row = result.rows[0] as unknown as ZohoMailboxRow | undefined;
  if (!row) {
    throw new Error('Zoho mailbox not connected for this user');
  }

  let accessToken = decryptToken(row.access_token_enc);
  const expiresAt = new Date(row.token_expires_at);

  // Refresh if expired or expiring within 5 minutes
  if (expiresAt.getTime() - Date.now() < 5 * 60 * 1000) {
    const refreshToken = decryptToken(row.refresh_token_enc);
    const refreshed = await refreshAccessToken(refreshToken);
    accessToken = refreshed.accessToken;
    
    // Update stored tokens
    const newAccessTokenEnc = encryptToken(refreshed.accessToken);
    await client.query(
      `UPDATE zoho_mailboxes SET access_token_enc = $1, token_expires_at = $2, last_sync_at = now() WHERE employee_id = $3`,
      [newAccessTokenEnc, refreshed.expiresAt, employeeId],
    );
  }

  return { accessToken, accountId: row.zoho_account_id, email: row.email };
}