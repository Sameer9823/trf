-- Phase 7: Employee of the Month table.
-- Stores the final winner for each month, decided lazily on first request after month ends.
-- The snapshot (name, designation, department) is captured at decision time so past
-- winners remain unchanged even if the employee later changes designation or department.

CREATE TABLE employee_of_month (
  month              TEXT NOT NULL PRIMARY KEY, -- YYYY-MM format
  employee_id        INTEGER NOT NULL,          -- 0 means no eligible employee this month
  employee_name      TEXT NOT NULL,             -- snapshot at decision time
  designation        TEXT NOT NULL,             -- snapshot at decision time
  department         TEXT NOT NULL,             -- snapshot at decision time
  decided_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE employee_of_month IS 'Stores the Employee of the Month winner for each month. employee_id = 0 means no eligible employee. The employee_name, designation, department are snapshots at decision time.';