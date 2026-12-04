BEGIN;

CREATE TABLE IF NOT EXISTS core.order_schedule_drafts (
  branch_id varchar(5) NOT NULL,
  payment_date date NOT NULL,
  draft jsonb NOT NULL,
  PRIMARY KEY (branch_id, payment_date)
);

ALTER TABLE core.order_schedule_drafts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS order_schedule_branch ON core.order_schedule_drafts;
CREATE POLICY order_schedule_branch ON core.order_schedule_drafts
  FOR ALL TO medguard_branch
  USING (branch_id = auth.current_branch_id())
  WITH CHECK (branch_id = auth.current_branch_id());

GRANT SELECT, INSERT, UPDATE ON core.order_schedule_drafts TO medguard_branch;

COMMIT;
