-- Phase 8: Purchase Request (PR) Module
-- Stores purchase requests with item lines, remarks, and sign-off table.
-- Only users in the "Purchase" department and Admin can access PRs.

-- Number counter for PR series (PR-2026-00626 etc.)
-- The counter is per year, gap-free, collision-free via INSERT ... ON CONFLICT.
-- Starting at 625 so the first created PR gets 626.
INSERT INTO number_counters (series, year, last_value) VALUES ('PR', 2026, 625)
ON CONFLICT (series, year) DO NOTHING;

-- Create the Purchase department
INSERT INTO departments (name, is_active) VALUES ('Purchase', TRUE)
ON CONFLICT (name) DO UPDATE SET is_active = TRUE;

-- Purchase Requests header table
CREATE TABLE purchase_requests (
  id                 SERIAL PRIMARY KEY,
  pr_number          TEXT NOT NULL UNIQUE,          -- PR-2026-00626
  pr_date            DATE NOT NULL DEFAULT CURRENT_DATE,
  remarks            TEXT,
  status             TEXT NOT NULL DEFAULT 'Draft',  -- Draft, Submitted, Approved, Rejected, Cancelled
  created_by         INTEGER NOT NULL REFERENCES employees(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  version            INTEGER NOT NULL DEFAULT 1,
  deleted_at         TIMESTAMPTZ,
  deleted_by         INTEGER REFERENCES employees(id)
);

COMMENT ON TABLE purchase_requests IS 'Purchase Request headers. Number series starts at 626.';

-- Purchase Request items (line items)
CREATE TABLE purchase_request_items (
  id                 SERIAL PRIMARY KEY,
  pr_id              INTEGER NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
  sr_no              INTEGER NOT NULL,               -- Auto: 1, 2, 3...
  item_description   TEXT NOT NULL,
  vendor             TEXT,
  supplier           TEXT,
  qty                NUMERIC(12, 3) NOT NULL CHECK (qty > 0),
  uom                TEXT NOT NULL,                  -- Unit of Measure
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_purchase_request_items_pr_id ON purchase_request_items(pr_id);

COMMENT ON TABLE purchase_request_items IS 'Line items for a Purchase Request. Sr. No. is auto-assigned per PR.';

-- Sign-off table (Requested By, Verified By, Approved By)
CREATE TABLE purchase_request_signoffs (
  id                 SERIAL PRIMARY KEY,
  pr_id              INTEGER NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
  role               TEXT NOT NULL,                  -- 'Requested By', 'Verified By', 'Approved By'
  name               TEXT,
  designation        TEXT,
  signature          TEXT,                           -- Base64 encoded signature image or text
  signed_at          TIMESTAMPTZ,
  signed_by          INTEGER REFERENCES employees(id)
);

CREATE UNIQUE INDEX uq_purchase_request_signoffs_pr_role ON purchase_request_signoffs(pr_id, role);

COMMENT ON TABLE purchase_request_signoffs IS 'Sign-off table with Requested By (auto-filled), Verified By, and Approved By.';

-- Audit module and actions for PR (added to shared/audit.ts, recorded here for reference)
-- Module: 'pr'
-- Actions: 'pr.created', 'pr.updated', 'pr.deleted', 'pr.submitted', 'pr.approved', 'pr.rejected'

-- Updated at trigger for purchase_requests
CREATE OR REPLACE FUNCTION set_updated_at_pr() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_purchase_requests_updated_at ON purchase_requests;
CREATE TRIGGER trg_purchase_requests_updated_at BEFORE UPDATE ON purchase_requests FOR EACH ROW EXECUTE FUNCTION set_updated_at_pr();

-- Updated at trigger for purchase_request_items
CREATE OR REPLACE FUNCTION set_updated_at_pr_items() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_purchase_request_items_updated_at ON purchase_request_items;
CREATE TRIGGER trg_purchase_request_items_updated_at BEFORE UPDATE ON purchase_request_items FOR EACH ROW EXECUTE FUNCTION set_updated_at_pr_items();