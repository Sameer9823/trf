-- Phase 9: Zoho Mail Integration for Purchase Requests
-- Stores encrypted Zoho OAuth tokens, PR email status, and approval tokens.

-- Encryption key for Zoho refresh tokens (set via env ZOHO_ENCRYPTION_KEY)
-- The key is not stored in the database; it's derived from the env var at runtime.

-- Zoho OAuth tokens per employee (one mailbox per employee)
CREATE TABLE zoho_mailboxes (
  id                 SERIAL PRIMARY KEY,
  employee_id        INTEGER NOT NULL UNIQUE REFERENCES employees(id) ON DELETE CASCADE,
  zoho_account_id    TEXT NOT NULL,              -- Zoho's account ID (e.g., "1234567890")
  email              TEXT NOT NULL,              -- Must match employee's email in TRF
  access_token_enc   TEXT NOT NULL,              -- Encrypted access token
  refresh_token_enc  TEXT NOT NULL,              -- Encrypted refresh token
  token_expires_at   TIMESTAMPTZ NOT NULL,       -- When access token expires
  scopes             TEXT[] NOT NULL DEFAULT '{}', -- Granted scopes
  connected_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_sync_at       TIMESTAMPTZ,
  is_active          BOOLEAN NOT NULL DEFAULT TRUE,
  revoked_at         TIMESTAMPTZ,                -- Set when user disconnects or Zoho revokes
  revoked_reason     TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_zoho_mailboxes_employee ON zoho_mailboxes(employee_id);
CREATE INDEX idx_zoho_mailboxes_active ON zoho_mailboxes(is_active) WHERE is_active = TRUE;

COMMENT ON TABLE zoho_mailboxes IS 'Encrypted Zoho OAuth tokens per employee. Refresh tokens never leave the server.';

-- Updated at trigger for zoho_mailboxes
CREATE OR REPLACE FUNCTION set_updated_at_zoho_mailboxes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_zoho_mailboxes_updated_at ON zoho_mailboxes;
CREATE TRIGGER trg_zoho_mailboxes_updated_at BEFORE UPDATE ON zoho_mailboxes FOR EACH ROW EXECUTE FUNCTION set_updated_at_zoho_mailboxes();

-- PR email status tracking (for Resend, audit, etc.)
CREATE TABLE pr_emails (
  id                 SERIAL PRIMARY KEY,
  pr_id              INTEGER NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
  stage              TEXT NOT NULL,              -- 'submit', 'gm_approve', 'director_approve', 'final_approve', 'reject'
  from_employee_id   INTEGER NOT NULL REFERENCES employees(id), -- Who sent it
  to_email           TEXT NOT NULL,
  cc_email           TEXT,
  subject            TEXT NOT NULL,
  message            TEXT,                       -- Plain text version
  html_message       TEXT,                       -- HTML version
  pdf_attached       BOOLEAN NOT NULL DEFAULT FALSE,
  zoho_message_id    TEXT,                       -- Zoho's message ID on success
  status             TEXT NOT NULL DEFAULT 'pending', -- 'pending', 'sent', 'failed', 'resending'
  error_message      TEXT,
  attempts           INTEGER NOT NULL DEFAULT 0,
  last_attempt_at    TIMESTAMPTZ,
  sent_at            TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_pr_emails_pr ON pr_emails(pr_id);
CREATE INDEX idx_pr_emails_status ON pr_emails(status);

COMMENT ON TABLE pr_emails IS 'Email send history for PRs. Allows Resend on failure.';

-- Updated at trigger for pr_emails
CREATE OR REPLACE FUNCTION set_updated_at_pr_emails() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_pr_emails_updated_at ON pr_emails;
CREATE TRIGGER trg_pr_emails_updated_at BEFORE UPDATE ON pr_emails FOR EACH ROW EXECUTE FUNCTION set_updated_at_pr_emails();

-- Approval tokens for email-based approve/reject (single-use, hashed, time-limited)
CREATE TABLE pr_approval_tokens (
  id                 SERIAL PRIMARY KEY,
  pr_id              INTEGER NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
  stage              TEXT NOT NULL,              -- 'gm_approve', 'director_approve', 'final_approve'
  approver_employee_id INTEGER NOT NULL REFERENCES employees(id), -- Who can use this token
  action             TEXT NOT NULL,              -- 'approve' or 'reject'
  token_hash         TEXT NOT NULL,              -- SHA-256 of the random token
  expires_at         TIMESTAMPTZ NOT NULL,       -- 72 hours from creation
  used_at            TIMESTAMPTZ,                -- When the token was used
  used_by_ip         TEXT,                       -- IP that used it (for audit)
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_pr_approval_tokens_pr_stage_approver ON pr_approval_tokens(pr_id, stage, approver_employee_id, action) WHERE used_at IS NULL;
CREATE INDEX idx_pr_approval_tokens_hash ON pr_approval_tokens(token_hash);

COMMENT ON TABLE pr_approval_tokens IS 'Single-use approval tokens for email-based approve/reject. Hashed like refresh tokens.';

-- Add email status columns to purchase_requests
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS email_status TEXT DEFAULT 'none'; -- 'none', 'pending', 'sent', 'failed'
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS last_email_error TEXT;
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS gm_approver_id INTEGER REFERENCES employees(id);
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS director_approver_id INTEGER REFERENCES employees(id);
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS final_approver_id INTEGER REFERENCES employees(id);
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS gm_approved_at TIMESTAMPTZ;
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS director_approved_at TIMESTAMPTZ;
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS final_approved_at TIMESTAMPTZ;
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ;
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS rejection_reason TEXT;

-- Audit actions for PR mail (reference)
-- Module: 'pr'
-- Actions: 'pr.mail_sent', 'pr.mail_failed', 'pr.mail_resent', 'pr.approved_via_email', 'pr.rejected_via_email', 'zoho.connected', 'zoho.disconnected'