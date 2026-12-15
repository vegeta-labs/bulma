-- D5: closing. Grows chunk by chunk until the D5 pull request (PRD §4.23 onwards, §5.1; tech design §3, §8).

-- Decision R22, tech design §8.3: the people who control the company being invested in. They have no account; each gets a
-- link of their own, as the company does. Listed per deal, so no other deal's lead can change them. A change is a removal and
-- a new row: a pass never carries over to changed details.
CREATE TABLE investee_controller (
  id uuid PRIMARY KEY,
  investee_id uuid NOT NULL REFERENCES investee (id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  email text NOT NULL CHECK (length(email) BETWEEN 3 AND 320),
  kind text NOT NULL CHECK (kind IN ('owner', 'controller')),
  ownership_bps integer NOT NULL CHECK (ownership_bps BETWEEN 0 AND 10000),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'submitted', 'approved', 'returned', 'rejected')),
  return_reason text,
  -- the token itself is never stored; sending again replaces the link
  link_token_hmac text UNIQUE,
  link_expires_at timestamptz,
  last_sent_at timestamptz,
  submitted_at timestamptz,
  -- what the reviewer looked at: the person and the files
  decided_sha256 text,
  decided_by uuid REFERENCES user_account (id),
  decided_at timestamptz,
  -- the last day a pass counts (kyc_valid_years)
  expires_on date,
  added_by uuid NOT NULL REFERENCES user_account (id),
  removed_by uuid REFERENCES user_account (id),
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT controller_decided CHECK ((status IN ('approved', 'returned', 'rejected')) = (decided_at IS NOT NULL AND decided_by IS NOT NULL)),
  CONSTRAINT controller_pass_ends CHECK ((status = 'approved') = (expires_on IS NOT NULL)),
  CONSTRAINT controller_link_whole CHECK ((link_token_hmac IS NULL) = (link_expires_at IS NULL))
);
CREATE INDEX investee_controller_of ON investee_controller (investee_id) WHERE removed_at IS NULL;

-- A reviewer with no stake confirmed the list complete. Counts only while the hash is the current list's; any change to the
-- list also deletes it (added then removed brings back the confirmed list, and a reviewer must see that).
CREATE TABLE controller_list_review (
  investee_id uuid PRIMARY KEY REFERENCES investee (id),
  list_sha256 text NOT NULL CHECK (list_sha256 ~ '^[0-9a-f]{64}$'),
  confirmed_by uuid NOT NULL REFERENCES user_account (id),
  confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE stored_file DROP CONSTRAINT stored_file_scope_check;
ALTER TABLE stored_file ADD CONSTRAINT stored_file_scope_check CHECK (scope IN ('entity_kyc', 'entity_bank', 'deal_shared', 'investee_verification', 'controller_kyc'));
ALTER TABLE stored_file DROP CONSTRAINT stored_file_has_uploader;
ALTER TABLE stored_file ADD CONSTRAINT stored_file_has_uploader CHECK (uploaded_by IS NOT NULL OR scope IN ('investee_verification', 'controller_kyc'));

GRANT SELECT, INSERT ON investee_controller TO bulma_app;
GRANT UPDATE (status, return_reason, link_token_hmac, link_expires_at, last_sent_at, submitted_at, decided_sha256, decided_by, decided_at, expires_on, removed_by, removed_at)
  ON investee_controller TO bulma_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON controller_list_review TO bulma_app;

-- R-CLS-01.1, tech design §8.2: the lead's decision for someone who has not paid in full or cannot enter the allocation. Made
-- while closing is asked for; it takes effect on entering `closing` and stays for the hand-off. Taking the request back or
-- sending the deal back to `live` ends every decision, so the next request asks again. One current decision per person.
CREATE TABLE closing_decision (
  id uuid PRIMARY KEY,
  deal_id uuid NOT NULL REFERENCES deal (id),
  participation_id uuid NOT NULL REFERENCES participation (id),
  decision text NOT NULL CHECK (decision IN ('wait', 'include_received', 'exclude_refund')),
  decided_by uuid NOT NULL REFERENCES user_account (id),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  ended_why text CHECK (ended_why IN ('replaced', 'cleared')),
  CONSTRAINT closing_decision_ended CHECK ((ended_at IS NULL) = (ended_why IS NULL))
);
CREATE UNIQUE INDEX closing_decision_current ON closing_decision (participation_id) WHERE ended_at IS NULL;
CREATE INDEX closing_decision_of_deal ON closing_decision (deal_id) WHERE ended_at IS NULL;

GRANT SELECT, INSERT ON closing_decision TO bulma_app;
GRANT UPDATE (ended_at, ended_why) ON closing_decision TO bulma_app;

-- R-CLS-02, tech design §8.3 (chunk 3c): the closing task list. One list per entry into `closing`; going back to `live` or
-- cancelling ends it, and the next entry starts a new one. The pack's numbers are copied in, so a later pack does not move
-- the dates of a list already running.
CREATE TABLE closing_task_list (
  id uuid PRIMARY KEY,
  deal_id uuid NOT NULL REFERENCES deal (id),
  started_by uuid NOT NULL REFERENCES user_account (id),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- R-CLS-02.1: when the company's bank account is due
  bank_due_at timestamptz NOT NULL,
  ended_at timestamptz,
  ended_why text CHECK (ended_why IN ('returned_to_live', 'cancelled')),
  CONSTRAINT closing_task_list_ended CHECK ((ended_at IS NULL) = (ended_why IS NULL))
);
CREATE UNIQUE INDEX closing_task_list_current ON closing_task_list (deal_id) WHERE ended_at IS NULL;

CREATE TABLE closing_task (
  id uuid PRIMARY KEY,
  list_id uuid NOT NULL REFERENCES closing_task_list (id),
  stage text NOT NULL CHECK (stage IN ('amounts', 'company_papers', 'signing', 'payout', 'documents')),
  position integer NOT NULL CHECK (position BETWEEN 1 AND 5),
  waiting_on text NOT NULL CHECK (waiting_on IN ('lead', 'company', 'operator', 'investors')),
  working_days integer NOT NULL CHECK (working_days BETWEEN 1 AND 60),
  entered_at timestamptz,
  expected_by timestamptz,
  done_at timestamptz,
  done_by uuid REFERENCES user_account (id),
  note text CHECK (length(note) <= 2000),
  -- R-CLS-02 stage 4: where the payout can be followed (a bank reference)
  tracking_ref text CHECK (length(tracking_ref) BETWEEN 1 AND 200),
  UNIQUE (list_id, stage),
  UNIQUE (list_id, position),
  CONSTRAINT closing_task_entered CHECK ((entered_at IS NULL) = (expected_by IS NULL)),
  CONSTRAINT closing_task_done_after_entered CHECK (done_at IS NULL OR entered_at IS NOT NULL),
  CONSTRAINT closing_task_tracking_payout CHECK (tracking_ref IS NULL OR stage = 'payout')
);
-- one stage at a time
CREATE UNIQUE INDEX closing_task_one_current ON closing_task (list_id) WHERE entered_at IS NOT NULL AND done_at IS NULL;

GRANT SELECT, INSERT ON closing_task_list, closing_task TO bulma_app;
GRANT UPDATE (ended_at, ended_why) ON closing_task_list TO bulma_app;

-- Codex r1 #16: an ended closing decision or task list stays ended, with its time and why (a new row starts again)
CREATE FUNCTION closing_end_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.ended_at IS NOT NULL AND (NEW.ended_at, NEW.ended_why) IS DISTINCT FROM (OLD.ended_at, OLD.ended_why) THEN
    RAISE EXCEPTION 'an ended % stays ended', replace(TG_TABLE_NAME, '_', ' ') USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER closing_decision_end_once BEFORE UPDATE ON closing_decision FOR EACH ROW EXECUTE FUNCTION closing_end_once();
CREATE TRIGGER closing_task_list_end_once BEFORE UPDATE ON closing_task_list FOR EACH ROW EXECUTE FUNCTION closing_end_once();
GRANT UPDATE (entered_at, expected_by, done_at, done_by, note, tracking_ref) ON closing_task TO bulma_app;

-- R-CLS-02.1: the account the company is paid into. The lead gives it, a reviewer with no stake checks it and says how; a new
-- account replaces the old one at once, so a change is never paid before it is checked. Rows never change their details.
CREATE TABLE investee_bank_account (
  id uuid PRIMARY KEY,
  deal_id uuid NOT NULL REFERENCES deal (id),
  version integer NOT NULL CHECK (version >= 1),
  holder text NOT NULL CHECK (length(holder) BETWEEN 1 AND 200),
  account_fields jsonb NOT NULL,
  given_by uuid NOT NULL REFERENCES user_account (id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'refused', 'replaced')),
  decided_by uuid REFERENCES user_account (id),
  decided_at timestamptz,
  -- how it was checked, or why it was refused
  decision_note text CHECK (length(decision_note) BETWEEN 3 AND 2000),
  -- Codex r2 M8: when the expiry job blanked the holder, the account and the note (never by the app)
  redacted_at timestamptz,
  UNIQUE (deal_id, version),
  CONSTRAINT investee_bank_decided CHECK ((status IN ('verified', 'refused')) <= (decided_at IS NOT NULL AND decided_by IS NOT NULL AND decision_note IS NOT NULL))
);
CREATE UNIQUE INDEX investee_bank_current ON investee_bank_account (deal_id) WHERE status IN ('pending', 'verified');

GRANT SELECT, INSERT ON investee_bank_account TO bulma_app;
GRANT UPDATE (status, decided_by, decided_at, decision_note) ON investee_bank_account TO bulma_app;
-- Codex r2 M8: how an account was checked stays as it was decided; only a check made in the sandbox is made again after the
-- switch to the real mode (decision R13). An account the expiry job blanked is never paid into again (Codex r2 M7): it only
-- moves to `replaced` when the lead gives a new one. Codex r3 R3: the status moves forward only (pending to verified, refused
-- or replaced; verified to replaced); a refused or replaced account never changes again; a sandbox check made again is a
-- decision made now, in the real mode, and may verify or refuse. Codex r4 S3: an account is given waiting, with no decision; a
-- check is made again only once the instance has switched (`real_since` set), with a decision made after the switch that
-- verifies or refuses; the decision (who, when, how) changes only with a decision. A refused or replaced account so never
-- changes: no status leaves either, no decision is made on either, and the app may update no other column. Codex r5 T2: the
-- database dates each decision itself (`clock_timestamp()`, whatever time the app wrote) while it holds the instance's row
-- FOR SHARE, which the switch holds FOR UPDATE: a decision is so made either before the switch, in the sandbox, or after it,
-- never dated across it. A decision is made by writing its time (the routes write `clock_timestamp()`).
CREATE FUNCTION investee_bank_born() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'pending' OR NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL OR NEW.decision_note IS NOT NULL THEN
    RAISE EXCEPTION 'a company account is given waiting for a check' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER investee_bank_born BEFORE INSERT ON investee_bank_account FOR EACH ROW EXECUTE FUNCTION investee_bank_born();
CREATE FUNCTION investee_bank_kept() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  real_mode timestamptz;
  recheck boolean;
  decided boolean;
BEGIN
  IF current_user = 'bulma_maintenance' THEN
    RETURN NEW;
  END IF;
  real_mode := (SELECT real_since FROM instance_profile WHERE id = 1 FOR SHARE);
  recheck := coalesce(OLD.status = 'verified' AND OLD.decided_at < real_mode AND NEW.status IN ('verified', 'refused')
                      AND NEW.decided_at IS DISTINCT FROM OLD.decided_at, false);
  decided := OLD.status = 'pending' AND NEW.status IN ('verified', 'refused');
  IF decided OR recheck THEN
    NEW.decided_at := clock_timestamp();
  END IF;
  IF (OLD.redacted_at IS NOT NULL AND (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status'))
     OR (NEW.status <> OLD.status AND NOT ((OLD.status, NEW.status) IN (('pending', 'verified'), ('pending', 'refused'), ('pending', 'replaced'), ('verified', 'replaced'))
                                          OR (recheck AND NEW.status = 'refused')))
     OR ((NEW.decided_by, NEW.decided_at, NEW.decision_note) IS DISTINCT FROM (OLD.decided_by, OLD.decided_at, OLD.decision_note)
         AND NOT (decided OR recheck)) THEN
    RAISE EXCEPTION 'how a company account was checked stays as decided' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER investee_bank_kept BEFORE UPDATE ON investee_bank_account FOR EACH ROW EXECUTE FUNCTION investee_bank_kept();

-- PRD §5.7, tech design §8.1 and §8.4 (chunk 4a): each export of the allocation request. Only the latest export's result is
-- taken; a result that passed every check and can close is kept on its row as the proposal the lead confirms.
CREATE TABLE allocation_handoff (
  id text PRIMARY KEY CHECK (id ~ '^ho_[A-Za-z0-9_-]{1,77}$'),
  deal_id uuid NOT NULL REFERENCES deal (id),
  format_version text NOT NULL CHECK (format_version = 'goten.allocation-request/1'),
  payload text NOT NULL CHECK (length(payload) <= 4000000),
  input_sha256 text NOT NULL CHECK (input_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  engine_version text NOT NULL CHECK (length(engine_version) BETWEEN 1 AND 80),
  created_by uuid NOT NULL REFERENCES user_account (id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  result text CHECK (length(result) <= 4000000),
  result_input_sha256 text CHECK (result_input_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  result_by uuid REFERENCES user_account (id),
  result_at timestamptz,
  CONSTRAINT allocation_handoff_result CHECK ((result IS NULL) = (result_input_sha256 IS NULL) AND (result IS NULL) = (result_by IS NULL) AND (result IS NULL) = (result_at IS NULL))
);
CREATE INDEX allocation_handoff_of_deal ON allocation_handoff (deal_id, created_at DESC);

GRANT SELECT, INSERT ON allocation_handoff TO bulma_app;
GRANT UPDATE (result, result_input_sha256, result_by, result_at) ON allocation_handoff TO bulma_app;

-- R-CLS-04: the lead's confirmation of the final amounts. Written once; it ends only by being invalidated (chunk 4b). The
-- inputs hash covers the projection and each allocated person's identity and signature; `inputs` keeps them to say what changed.
CREATE TABLE closing_snapshot (
  id uuid PRIMARY KEY,
  deal_id uuid NOT NULL REFERENCES deal (id),
  handoff_id text NOT NULL REFERENCES allocation_handoff (id),
  projection_sha256 text NOT NULL CHECK (projection_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  inputs_sha256 text NOT NULL CHECK (inputs_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  inputs jsonb NOT NULL,
  allocation jsonb NOT NULL,
  engine_version text NOT NULL CHECK (length(engine_version) BETWEEN 1 AND 80),
  confirmed_by uuid NOT NULL REFERENCES user_account (id),
  confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  invalidated_at timestamptz,
  invalidated_why text CHECK (length(invalidated_why) BETWEEN 1 AND 2000),
  CONSTRAINT closing_snapshot_invalidated CHECK ((invalidated_at IS NULL) = (invalidated_why IS NULL))
);
CREATE UNIQUE INDEX closing_snapshot_valid ON closing_snapshot (deal_id) WHERE invalidated_at IS NULL;

GRANT SELECT, INSERT ON closing_snapshot TO bulma_app;
GRANT UPDATE (invalidated_at, invalidated_why) ON closing_snapshot TO bulma_app;
-- R-CLS-04: each allocated person's final investment and the cash this allocation uses
GRANT UPDATE (invested_minor, cash_consumed_minor) ON participation TO bulma_app;
-- R-CLS-04 (Codex r1 #17): the confirmation whose Goten result left this person out. Set in the update that ends them, so it
-- needs no history row (retention may delete those); `participation_end_once` freezes it, and only a lapse of that very
-- confirmation brings them back (clearing it with the ending). The lead's own "exclude and refund" leaves it empty.
ALTER TABLE participation ADD COLUMN excluded_snapshot_id uuid REFERENCES closing_snapshot (id);
ALTER TABLE participation ADD CONSTRAINT participation_excluded_snapshot CHECK (excluded_snapshot_id IS NULL OR outcome = 'excluded_at_close');
GRANT UPDATE (excluded_snapshot_id) ON participation TO bulma_app;

-- R-CLS-04 (Codex r1 #16): an ended confirmation stays ended, with its time; only the retention job may rewrite the reason
-- (it blanks a person's name). Otherwise the app role could clear `invalidated_at` and make an old confirmation valid again.
CREATE FUNCTION closing_snapshot_end_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.invalidated_at IS NOT NULL AND (NEW.invalidated_at IS DISTINCT FROM OLD.invalidated_at
       OR (NEW.invalidated_why IS DISTINCT FROM OLD.invalidated_why AND current_user <> 'bulma_maintenance')) THEN
    RAISE EXCEPTION 'an ended confirmation stays ended' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER closing_snapshot_end_once BEFORE UPDATE ON closing_snapshot FOR EACH ROW EXECUTE FUNCTION closing_snapshot_end_once();

-- R-CLS-04 (D5 chunk 4b): a change to anything the closing snapshot is made from marks the deal for a check before the
-- transaction commits; the server compares the inputs again and ends the confirmation in the same transaction when they
-- differ. The trigger only notes which deal (in a setting local to the transaction); the comparison is in `lib/`.
-- TG_ARGV[0] names the column that leads to the deal: `id` (deal), `deal_id`, or `participation_id`. It runs as its owner,
-- so a role that may not read the snapshots (retention, `bulma_maintenance`) still writes; only the app's pool checks.
CREATE FUNCTION closing_inputs_touched() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r jsonb := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  d uuid;
BEGIN
  IF TG_ARGV[0] = 'participation_id' THEN
    SELECT deal_id INTO d FROM participation WHERE id = (r ->> 'participation_id')::uuid;
  ELSE
    d := (r ->> TG_ARGV[0])::uuid;
  END IF;
  IF d IS NOT NULL AND EXISTS (SELECT 1 FROM closing_snapshot WHERE deal_id = d AND invalidated_at IS NULL) THEN
    PERFORM set_config('bulma.closing_recheck', coalesce(current_setting('bulma.closing_recheck', true), '') || d::text || ',', true);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER deal_closing_inputs AFTER UPDATE ON deal FOR EACH ROW EXECUTE FUNCTION closing_inputs_touched('id');
CREATE TRIGGER invitation_closing_inputs AFTER INSERT OR UPDATE ON deal_invitation FOR EACH ROW EXECUTE FUNCTION closing_inputs_touched('deal_id');
CREATE TRIGGER participation_closing_inputs AFTER INSERT OR UPDATE ON participation FOR EACH ROW EXECUTE FUNCTION closing_inputs_touched('deal_id');
CREATE TRIGGER receipt_closing_inputs AFTER INSERT OR UPDATE OR DELETE ON receipt FOR EACH ROW EXECUTE FUNCTION closing_inputs_touched('participation_id');
CREATE TRIGGER refund_closing_inputs AFTER INSERT OR UPDATE OR DELETE ON refund_payment FOR EACH ROW EXECUTE FUNCTION closing_inputs_touched('participation_id');
CREATE TRIGGER signature_closing_inputs AFTER INSERT OR UPDATE ON signature_record FOR EACH ROW EXECUTE FUNCTION closing_inputs_touched('participation_id');
CREATE TRIGGER instruction_closing_inputs AFTER INSERT ON issued_instruction FOR EACH ROW EXECUTE FUNCTION closing_inputs_touched('participation_id');
-- R-CLS-06.1: a decision made during a payout exception changes who the allocation is for (Codex r1 #3)
CREATE TRIGGER decision_closing_inputs AFTER INSERT OR UPDATE ON closing_decision FOR EACH ROW EXECUTE FUNCTION closing_inputs_touched('deal_id');

-- R-OPS-06 (D5 chunk 4c): refunds after the final amounts are confirmed (scale-back, rounding, money above D), as one batch
-- prepared by one person and approved in one step by another, only once the deal is settled (C-FEE-4). Each member is an
-- ordinary `refund_payment`; it is marked sent and recorded one by one. A batch only moves forward.
CREATE TABLE refund_batch (
  id uuid PRIMARY KEY,
  deal_id uuid NOT NULL REFERENCES deal (id),
  state text NOT NULL CHECK (state IN ('prepared', 'approved', 'cancelled')),
  prepared_by uuid NOT NULL REFERENCES user_account (id),
  prepared_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  approved_by uuid REFERENCES user_account (id),
  approved_at timestamptz,
  cancelled_by uuid REFERENCES user_account (id),
  cancelled_at timestamptz,
  CONSTRAINT refund_batch_second_person CHECK (approved_by IS NULL OR approved_by <> prepared_by),
  CONSTRAINT refund_batch_approved CHECK ((state = 'approved') = (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  -- no one cancelled it when cancelled_by is empty: the confirmation it was prepared from ended (R-CLS-04)
  CONSTRAINT refund_batch_cancelled CHECK ((state = 'cancelled') = (cancelled_at IS NOT NULL) AND (cancelled_by IS NULL OR cancelled_at IS NOT NULL))
);
CREATE UNIQUE INDEX refund_batch_one_waiting ON refund_batch (deal_id) WHERE state = 'prepared';
CREATE FUNCTION refund_batch_forward() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state <> 'prepared' OR (NEW.state = 'prepared' AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD))
      OR (to_jsonb(NEW) - ARRAY['state', 'approved_by', 'approved_at', 'cancelled_by', 'cancelled_at']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['state', 'approved_by', 'approved_at', 'cancelled_by', 'cancelled_at']) THEN
    RAISE EXCEPTION 'a refund batch only moves forward' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER refund_batch_forward BEFORE UPDATE ON refund_batch FOR EACH ROW EXECUTE FUNCTION refund_batch_forward();
ALTER TABLE refund_payment ADD COLUMN batch_id uuid REFERENCES refund_batch (id);
-- Codex r1 #10: the key of the form that recorded the refund (sent again → the same record); null for rows before D5
ALTER TABLE refund_payment ADD COLUMN submission_id uuid UNIQUE;
-- Codex r2 M5: the fingerprint of what that form sent (lib `submissionDigest`); a form sent again is compared on it, so the
-- expiry job blanking the text later changes nothing. Codex r3 m1: keyed with the instance's HMAC key (`hmac1:`), so a
-- blanked text cannot be guessed back from it; the column keeps its name
ALTER TABLE refund_payment ADD COLUMN submission_sha256 text CHECK (submission_sha256 ~ '^hmac1:[0-9a-f]{64}$');
ALTER TABLE refund_payment ADD CONSTRAINT refund_payment_submission CHECK ((submission_id IS NULL) = (submission_sha256 IS NULL));
GRANT UPDATE (submission_id, submission_sha256) ON refund_payment TO bulma_app;
CREATE INDEX refund_payment_batch ON refund_payment (batch_id) WHERE batch_id IS NOT NULL;

GRANT SELECT, INSERT ON refund_batch TO bulma_app;
GRANT UPDATE (state, approved_by, approved_at, cancelled_by, cancelled_at) ON refund_batch TO bulma_app;

-- R-CLS-06 (D5 chunk 5a): the release sheet before the company is paid. Its content is written once by the system when a
-- reviewer prepares it; another reviewer approves it; it is voided in the same transaction as whatever makes it wrong (the
-- confirmation ending, a new company account, a compliance hold, cancelling, going back to live). It only moves forward.
CREATE TABLE release_sheet (
  id uuid PRIMARY KEY,
  deal_id uuid NOT NULL REFERENCES deal (id),
  snapshot_id uuid NOT NULL REFERENCES closing_snapshot (id),
  snapshot_inputs_sha256 text NOT NULL CHECK (snapshot_inputs_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  bank_account_id uuid NOT NULL REFERENCES investee_bank_account (id),
  bank_version integer NOT NULL CHECK (bank_version > 0),
  payee text NOT NULL CHECK (length(payee) BETWEEN 1 AND 200),
  account_fields jsonb NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  deal_name text NOT NULL CHECK (length(deal_name) BETWEEN 1 AND 300),
  confirmed_by uuid NOT NULL REFERENCES user_account (id),
  confirmed_at timestamptz NOT NULL,
  unpaired_manual integer NOT NULL CHECK (unpaired_manual >= 0),
  prepared_by uuid NOT NULL REFERENCES user_account (id),
  prepared_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  approved_by uuid REFERENCES user_account (id),
  approved_at timestamptz,
  voided_at timestamptz,
  void_reason text CHECK (length(void_reason) BETWEEN 1 AND 2000),
  no_wire_note text CHECK (length(no_wire_note) BETWEEN 3 AND 2000),
  no_wire_by uuid REFERENCES user_account (id),
  -- Codex r2 M8: when the expiry job blanked the payee, the account and the note
  redacted_at timestamptz,
  CONSTRAINT release_sheet_second_person CHECK (approved_by IS NULL OR approved_by <> prepared_by),
  CONSTRAINT release_sheet_approved CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CONSTRAINT release_sheet_voided CHECK ((voided_at IS NULL) = (void_reason IS NULL)),
  CONSTRAINT release_sheet_no_wire CHECK ((no_wire_note IS NULL) = (no_wire_by IS NULL) AND (no_wire_note IS NULL OR voided_at IS NOT NULL))
);
CREATE UNIQUE INDEX release_sheet_one_open ON release_sheet (deal_id) WHERE voided_at IS NULL;
CREATE FUNCTION release_sheet_forward() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE moving text[] := ARRAY['approved_by', 'approved_at', 'voided_at', 'void_reason', 'no_wire_note', 'no_wire_by'];
BEGIN
  -- Codex r1 #18: the expiry job blanks the payee, the account and the note once the period is over (its column grants)
  IF current_user = 'bulma_maintenance' THEN
    RETURN NEW;
  END IF;
  IF OLD.voided_at IS NOT NULL OR OLD.redacted_at IS NOT NULL
      OR (OLD.approved_by IS NOT NULL AND NEW.approved_by IS DISTINCT FROM OLD.approved_by)
      OR (OLD.approved_at IS NOT NULL AND NEW.approved_at IS DISTINCT FROM OLD.approved_at)
      OR (to_jsonb(NEW) - moving) IS DISTINCT FROM (to_jsonb(OLD) - moving) THEN
    RAISE EXCEPTION 'a release sheet only moves forward' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER release_sheet_forward BEFORE UPDATE ON release_sheet FOR EACH ROW EXECUTE FUNCTION release_sheet_forward();

GRANT SELECT, INSERT ON release_sheet TO bulma_app;
GRANT UPDATE (approved_by, approved_at, voided_at, void_reason, no_wire_note, no_wire_by) ON release_sheet TO bulma_app;

-- R-CLS-06.1 (D5 chunk 5b): the payout to the company, recorded after it went out outside the software, so never refused.
-- `exception` is `none` when it settled the deal; otherwise `open` (the payout exception) until a second person, not the one who
-- recorded it, accepts it (the deal settles) or records the money coming back (the release goes again). Only moves forward.
-- Codex r1 #11 (owner 2026-11-30): what came back is recorded per payout and by amount in `payout_return`; the exception ends
-- as `returned` only once nothing is still out on any open payout, otherwise it is accepted on what stayed with the company.
CREATE TABLE disbursement (
  id uuid PRIMARY KEY,
  deal_id uuid NOT NULL REFERENCES deal (id),
  from_state text NOT NULL CHECK (from_state IN ('live', 'closing_requested', 'closing', 'cancelled', 'archived')),
  release_sheet_id uuid REFERENCES release_sheet (id),
  snapshot_id uuid REFERENCES closing_snapshot (id),
  paid_on date NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 100000000000),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  evidence text NOT NULL CHECK (length(trim(evidence)) BETWEEN 3 AND 2000),
  recorded_by uuid NOT NULL REFERENCES user_account (id),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  exception text NOT NULL CHECK (exception IN ('none', 'open', 'accepted', 'returned')),
  exception_reasons text[] NOT NULL DEFAULT '{}',
  exception_owner uuid REFERENCES user_account (id),
  resolved_by uuid REFERENCES user_account (id),
  resolved_at timestamptz,
  resolution_reason text CHECK (length(trim(resolution_reason)) BETWEEN 3 AND 2000),
  accepted_snapshot_id uuid REFERENCES closing_snapshot (id),
  -- Codex r1 #10: the form's own key; the same form sent again finds this record instead of making a second one
  submission_id uuid NOT NULL UNIQUE,
  -- Codex r2 M5: the fingerprint of what that form sent (lib `submissionDigest`), compared when it is sent again
  submission_sha256 text NOT NULL CHECK (submission_sha256 ~ '^hmac1:[0-9a-f]{64}$'),
  -- Codex r2 M8: when the expiry job blanked the evidence and the reason
  redacted_at timestamptz,
  CONSTRAINT disbursement_reasons CHECK ((exception = 'none') = (cardinality(exception_reasons) = 0)),
  -- Codex r3 R1: an ended payout has all of who, when and why; one not ended has none of them
  CONSTRAINT disbursement_resolved CHECK (
    (exception IN ('none', 'open')) = (resolved_by IS NULL) AND (resolved_by IS NULL) = (resolved_at IS NULL) AND (resolved_by IS NULL) = (resolution_reason IS NULL)
    AND (exception = 'accepted') = (accepted_snapshot_id IS NOT NULL)
  ),
  CONSTRAINT disbursement_second_person CHECK (resolved_by IS NULL OR resolved_by <> recorded_by)
);
-- a second payout during an open exception is recorded too (never refused) and is ended with the others in one decision;
-- after `settled` a further payout is a correction, which is a later version
CREATE INDEX disbursement_open ON disbursement (deal_id) WHERE exception = 'open';
CREATE FUNCTION disbursement_forward() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE moving text[] := ARRAY['exception', 'resolved_by', 'resolved_at', 'resolution_reason', 'accepted_snapshot_id'];
BEGIN
  -- Codex r1 #18: the expiry job blanks the free text once the period is over (its column grants)
  IF current_user = 'bulma_maintenance' THEN
    RETURN NEW;
  END IF;
  IF OLD.exception <> 'open' OR NEW.exception NOT IN ('accepted', 'returned') OR (to_jsonb(NEW) - moving) IS DISTINCT FROM (to_jsonb(OLD) - moving) THEN
    RAISE EXCEPTION 'a payout record only moves forward' USING ERRCODE = 'P0001';
  END IF;
  -- Codex r2 M6: ended by someone, at a time, with a reason; `returned` only once all of it came back
  IF NEW.resolved_by IS NULL OR NEW.resolved_at IS NULL OR NEW.resolution_reason IS NULL
     OR (NEW.exception = 'returned' AND (SELECT coalesce(sum(amount_minor), 0) FROM payout_return WHERE disbursement_id = NEW.id) <> NEW.amount_minor) THEN
    RAISE EXCEPTION 'a payout is ended by a second person with a reason, and as returned only once all of it came back' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER disbursement_forward BEFORE UPDATE ON disbursement FOR EACH ROW EXECUTE FUNCTION disbursement_forward();
-- Codex r3 R1: a payout is recorded as settling the deal or as an open exception; it is ended only by the update above
CREATE FUNCTION disbursement_born() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.exception NOT IN ('none', 'open') THEN
    RAISE EXCEPTION 'a payout is recorded as settling the deal or as an open exception' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER disbursement_born BEFORE INSERT ON disbursement FOR EACH ROW EXECUTE FUNCTION disbursement_born();

GRANT SELECT, INSERT ON disbursement TO bulma_app;
GRANT UPDATE (exception, resolved_by, resolved_at, resolution_reason, accepted_snapshot_id) ON disbursement TO bulma_app;

-- Codex r1 #11: money the company sent back, against one open payout, never more than is still out on it. Recorded by a second
-- person (not one who recorded any open payout of the deal, Codex r3 R2, as the route); a row never changes (the expiry job
-- blanks its free text, its grants).
CREATE TABLE payout_return (
  id uuid PRIMARY KEY,
  disbursement_id uuid NOT NULL REFERENCES disbursement (id),
  deal_id uuid NOT NULL REFERENCES deal (id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 100000000000),
  returned_on date NOT NULL,
  evidence text NOT NULL CHECK (length(trim(evidence)) BETWEEN 3 AND 2000),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 2000),
  recorded_by uuid NOT NULL REFERENCES user_account (id),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- the form's own key and the fingerprint of what it sent, as on the payout (Codex r1 #10, r2 M5)
  submission_id uuid NOT NULL UNIQUE,
  submission_sha256 text NOT NULL CHECK (submission_sha256 ~ '^hmac1:[0-9a-f]{64}$'),
  -- Codex r2 M8: when the expiry job blanked the evidence and the reason
  redacted_at timestamptz
);
CREATE INDEX payout_return_disbursement ON payout_return (disbursement_id);
CREATE FUNCTION payout_return_fits() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p disbursement%ROWTYPE;
BEGIN
  -- Codex r4 S6: money back waits for a payout of the same deal being written at the same moment, so the check below sees it
  -- (both routes hold the deal already; this is for a write made straight to the database). Writing a payout holds the deal
  -- through its key (FOR KEY SHARE), which this lock waits for.
  PERFORM 1 FROM deal WHERE id = NEW.deal_id FOR UPDATE;
  SELECT * INTO p FROM disbursement WHERE id = NEW.disbursement_id FOR UPDATE;
  IF p.exception <> 'open' OR p.deal_id <> NEW.deal_id
     OR EXISTS (SELECT 1 FROM disbursement o WHERE o.deal_id = NEW.deal_id AND o.exception = 'open' AND o.recorded_by = NEW.recorded_by)
     OR NEW.amount_minor + (SELECT coalesce(sum(amount_minor), 0) FROM payout_return WHERE disbursement_id = p.id) > p.amount_minor
     OR NEW.returned_on < p.paid_on THEN
    RAISE EXCEPTION 'money back is recorded against an open payout, by a second person, up to what is still out, on or after the day it was paid' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payout_return_fits BEFORE INSERT ON payout_return FOR EACH ROW EXECUTE FUNCTION payout_return_fits();
CREATE FUNCTION payout_return_kept() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'bulma_maintenance' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a record of money back never changes' USING ERRCODE = 'P0001';
END $$;
CREATE TRIGGER payout_return_kept BEFORE UPDATE OR DELETE ON payout_return FOR EACH ROW EXECUTE FUNCTION payout_return_kept();
GRANT SELECT, INSERT ON payout_return TO bulma_app;

-- R-CLS-06.1: on a cancelled deal a payout brought back, a second person brings back participations the cancellation ended,
-- one by one (disbursement_id, restored_by). R-CLS-04 (owner 2026-11-30): when a confirmation ends, the system brings back
-- those Goten's result of that confirmation left out (snapshot_id, no restored_by). The row keeps when the participation had
-- ended (history kept); the participation's own history is in participation_event. A row never changes.
CREATE TABLE participation_restore (
  id uuid PRIMARY KEY,
  participation_id uuid NOT NULL REFERENCES participation (id),
  deal_id uuid NOT NULL REFERENCES deal (id),
  disbursement_id uuid REFERENCES disbursement (id),
  snapshot_id uuid REFERENCES closing_snapshot (id),
  ended_at timestamptz NOT NULL,
  restored_by uuid REFERENCES user_account (id),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 2000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT restore_once UNIQUE (participation_id, ended_at),
  CONSTRAINT restore_one_cause CHECK ((disbursement_id IS NULL) <> (snapshot_id IS NULL)),
  CONSTRAINT restore_by_person CHECK ((disbursement_id IS NULL) = (restored_by IS NULL))
);
GRANT SELECT, INSERT ON participation_restore TO bulma_app;

-- an ended participation stays ended, and keeps the confirmation that left it out, but for two ways back to `active`, each
-- with its restore row for this very ending: from `deal_cancelled` while a payout on the deal is being sorted out; from
-- `excluded_at_close` once the confirmation named on the participation (Codex r1 #17) has ended
CREATE OR REPLACE FUNCTION participation_end_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.ended_at IS NOT NULL AND ((NEW.ended_at, NEW.outcome) IS DISTINCT FROM (OLD.ended_at, OLD.outcome)
       OR NEW.excluded_snapshot_id IS DISTINCT FROM OLD.excluded_snapshot_id) THEN
    IF NOT (NEW.outcome = 'active' AND NEW.ended_at IS NULL AND (
              (OLD.outcome = 'deal_cancelled'
               AND EXISTS (SELECT 1 FROM participation_restore r WHERE r.participation_id = OLD.id AND r.ended_at = OLD.ended_at AND r.disbursement_id IS NOT NULL)
               AND EXISTS (SELECT 1 FROM disbursement x WHERE x.deal_id = OLD.deal_id AND x.exception = 'open'))
           OR (OLD.outcome = 'excluded_at_close'
               AND EXISTS (SELECT 1 FROM participation_restore r JOIN closing_snapshot s ON s.id = r.snapshot_id
                            WHERE r.participation_id = OLD.id AND r.ended_at = OLD.ended_at AND s.id = OLD.excluded_snapshot_id
                              AND s.invalidated_at IS NOT NULL)))) THEN
      RAISE EXCEPTION 'an ended participation stays ended' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- an ended invitation stays ended (004), but for one way back: revoked when its last participation was left out by a
-- confirmation, and brought back with that participation in this transaction once the confirmation ended (R-CLS-04)
CREATE OR REPLACE FUNCTION invitation_end_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state <> 'active' AND (NEW.state, NEW.ended_at) IS DISTINCT FROM (OLD.state, OLD.ended_at) THEN
    IF NOT (OLD.state = 'revoked' AND NEW.state = 'active' AND NEW.ended_at IS NULL
            AND EXISTS (SELECT 1 FROM participation p JOIN participation_restore r ON r.participation_id = p.id
                         WHERE p.invitation_id = OLD.id AND p.outcome = 'active' AND r.snapshot_id IS NOT NULL
                           AND r.created_at >= now() AND OLD.ended_at >= r.ended_at)) THEN
      RAISE EXCEPTION 'an ended invitation stays ended' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF OLD.second_link_seen_at IS NOT NULL AND NEW.second_link_seen_at IS DISTINCT FROM OLD.second_link_seen_at THEN
    RAISE EXCEPTION 'a second link seen stays seen' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;

-- R-CLS-05 (D5 chunk 6a): the operator's investment certificate wording, kept like the deal sheet's: a change is a new
-- version, and the shipped wording is a placeholder the real mode does not issue from
ALTER TABLE document_template DROP CONSTRAINT document_template_kind_check;
ALTER TABLE document_template ADD CONSTRAINT document_template_kind_check CHECK (kind IN ('deal_sheet', 'certificate'));
INSERT INTO document_template (id, kind, version, body, needs_deed, is_placeholder, sha256)
SELECT gen_random_uuid(), 'certificate', 1, b, false, true, encode(sha256(convert_to(b, 'UTF8')), 'hex')
  FROM (SELECT E'PLACEHOLDER INVESTMENT CERTIFICATE. The operator replaces this text before real use.\n\nDeal: {deal_code}\nCompany: {company_name}\nInstrument: {instrument}\nInvestor: {investor_name}\nInvesting as: {entity_name}\nAmount invested: {invested}\nShares: {shares}\nShare price: {share_price}\nDate of issue: {issue_date}' AS b) t;

-- R-CLS-05: one certificate per person who invested, made from the confirmation the payout settled on. The text is kept as
-- issued, so the copy downloaded later is the one sent. A row never changes; the expiry job may delete it (chunk 6c grants).
CREATE TABLE certificate (
  id uuid PRIMARY KEY,
  participation_id uuid NOT NULL UNIQUE REFERENCES participation (id),
  deal_id uuid NOT NULL REFERENCES deal (id),
  snapshot_id uuid NOT NULL REFERENCES closing_snapshot (id),
  template_id uuid NOT NULL REFERENCES document_template (id),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 200000),
  body_sha256 text NOT NULL CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  issued_on date NOT NULL,
  issued_by uuid NOT NULL REFERENCES user_account (id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX certificate_deal ON certificate (deal_id);
CREATE TRIGGER certificate_only_new BEFORE UPDATE OR DELETE ON certificate FOR EACH ROW EXECUTE FUNCTION only_new_but_expiry();
GRANT SELECT, INSERT ON certificate TO bulma_app;

-- R-CLS-05.1: one slot per investment for the operator's tax document (status "not yet" when there is no row). Each change
-- is a new row and the newest is the slot; an arrived document stays arrived (a wrong file is replaced by another).
ALTER TABLE stored_file DROP CONSTRAINT stored_file_scope_check;
ALTER TABLE stored_file ADD CONSTRAINT stored_file_scope_check
  CHECK (scope IN ('entity_kyc', 'entity_bank', 'deal_shared', 'investee_verification', 'controller_kyc', 'tax_document'));
CREATE TABLE tax_document (
  id uuid PRIMARY KEY,
  participation_id uuid NOT NULL REFERENCES participation (id),
  deal_id uuid NOT NULL REFERENCES deal (id),
  kind text NOT NULL CHECK (kind IN ('seis3', 'eis3', 'other')),
  status text NOT NULL CHECK (status IN ('not_yet', 'expected', 'ready')),
  expected_on date,
  file_id uuid REFERENCES stored_file (id),
  set_by uuid NOT NULL REFERENCES user_account (id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT tax_document_expected CHECK ((status = 'expected') = (expected_on IS NOT NULL)),
  CONSTRAINT tax_document_file CHECK ((status = 'ready') = (file_id IS NOT NULL))
);
CREATE INDEX tax_document_slot ON tax_document (participation_id, created_at DESC);
-- as `only_new_but_expiry`, and R-DEMO-06: a retired demo run's document that names a file goes with the file
-- (`demo_remove_files`, below), as the expiry job takes a person's (the row points at the file)
CREATE FUNCTION tax_document_only_new() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- in two steps: the expiry job may not call `demo_retired_deal`, and its right is checked even when not needed
  IF TG_OP = 'DELETE' AND current_user = 'bulma_maintenance' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' AND demo_retired_deal(OLD.deal_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% on % is not allowed: this table only takes new rows', TG_OP, TG_TABLE_NAME USING ERRCODE = 'P0001';
END $$;
CREATE TRIGGER tax_document_only_new BEFORE UPDATE OR DELETE ON tax_document FOR EACH ROW EXECUTE FUNCTION tax_document_only_new();
GRANT SELECT, INSERT ON tax_document TO bulma_app;

-- R-ADM-13 (PRD v0.35, D5 chunk 6b): the company's signed investment agreement, added by a reviewer once the company is
-- paid; the newest file not removed is the one shown. Owner is the deal.
ALTER TABLE stored_file DROP CONSTRAINT stored_file_scope_check;
ALTER TABLE stored_file ADD CONSTRAINT stored_file_scope_check
  CHECK (scope IN ('entity_kyc', 'entity_bank', 'deal_shared', 'investee_verification', 'controller_kyc', 'tax_document', 'signed_agreement'));

-- R-COM-05: once the deal is closed the lead writes company updates to the investors (no filter, no single row)
ALTER TABLE message DROP CONSTRAINT message_kind_check;
ALTER TABLE message ADD CONSTRAINT message_kind_check CHECK (kind IN ('bulk', 'single', 'company_update'));

-- R-KYC-04, PRD §5.6 (D5 chunk 6c): retention once investments are held.
-- An admin records the end of holding (no exit flow in the first version); the person's clock starts from then.
GRANT UPDATE (holding_ended_at) ON participation TO bulma_app;
-- The rows of the lead's list nobody answered go this many days after the deal ends; a draft nobody changed for this many
-- months has ended for that rule. Both the operator's to set, as the other periods.
ALTER TABLE retention_config ADD COLUMN unanswered_days integer NOT NULL DEFAULT 90 CHECK (unanswered_days >= 0);
ALTER TABLE retention_config ADD COLUMN draft_idle_months integer NOT NULL DEFAULT 12 CHECK (draft_idle_months > 0);
-- the person's clock: certificates and tax documents go with the person
GRANT SELECT (id, participation_id, file_id), DELETE ON tax_document TO bulma_maintenance;
GRANT SELECT (participation_id), DELETE ON certificate TO bulma_maintenance;
GRANT SELECT (id) ON stored_file TO bulma_maintenance;
-- the deal's clock: the company's controllers have no account and go with the deal, as its contacts do
GRANT SELECT (id, investee_id, name), UPDATE (name, email, return_reason) ON investee_controller TO bulma_maintenance;
-- the unanswered rows: matched by verified address, as the lead's list does (R-PIP-03)
GRANT SELECT (email_verified_at) ON user_account TO bulma_maintenance;
GRANT SELECT (updated_at, deleted_at) ON deal TO bulma_maintenance;
GRANT SELECT (id), DELETE ON pipeline_entry TO bulma_maintenance;
-- the hand-off file names each person for Goten's bookkeeping (outside the hash): blanked with the person
GRANT SELECT (id, deal_id, payload), UPDATE (payload) ON allocation_handoff TO bulma_maintenance;
GRANT SELECT (deal_id, invalidated_why), UPDATE (invalidated_why) ON closing_snapshot TO bulma_maintenance;
-- Codex r1 #18: the company's account, the release sheet and the payout records are on the transaction clock (tech design
-- §3.1): payee, account and free text blanked, amounts, hashes and who approved kept. Codex r2 M8: each row says when it was
-- blanked (`redacted_at`) instead of the job reading its own word back from text a person may have typed. Codex r3 m4: it
-- reads only what its conditions need (account keys, whether a note is there); what it only overwrites it cannot read
GRANT SELECT (id, deal_id, status, created_at, decided_at, account_fields, decision_note, redacted_at), UPDATE (holder, account_fields, decision_note, redacted_at)
  ON investee_bank_account TO bulma_maintenance;
GRANT SELECT (id, deal_id, bank_account_id, voided_at, account_fields, no_wire_note, redacted_at), UPDATE (payee, account_fields, no_wire_note, redacted_at)
  ON release_sheet TO bulma_maintenance;
GRANT SELECT (id, deal_id, release_sheet_id, paid_on, exception, resolution_reason, redacted_at), UPDATE (evidence, resolution_reason, redacted_at)
  ON disbursement TO bulma_maintenance;
GRANT SELECT (disbursement_id, returned_on, redacted_at), UPDATE (evidence, reason, redacted_at) ON payout_return TO bulma_maintenance;
REVOKE SELECT (source_name) ON refund_payment FROM bulma_maintenance;
-- Codex r2 M8, the same for the investors' money rows of D3 and D4 (their blanking also read `Removed` back)
ALTER TABLE receipt ADD COLUMN redacted_at timestamptz;
ALTER TABLE unallocated_receipt ADD COLUMN redacted_at timestamptz;
ALTER TABLE refund_payment ADD COLUMN redacted_at timestamptz;
GRANT SELECT (redacted_at), UPDATE (redacted_at) ON receipt, unallocated_receipt, refund_payment TO bulma_maintenance;
-- Codex r3 R6: a row is blanked only by the expiry job, so none is written already marked (the app's INSERT grants cover the column)
CREATE FUNCTION born_unblanked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.redacted_at IS NOT NULL THEN
    RAISE EXCEPTION 'a row is blanked only by the expiry job' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER investee_bank_born_unblanked BEFORE INSERT ON investee_bank_account FOR EACH ROW EXECUTE FUNCTION born_unblanked();
CREATE TRIGGER release_sheet_born_unblanked BEFORE INSERT ON release_sheet FOR EACH ROW EXECUTE FUNCTION born_unblanked();
CREATE TRIGGER disbursement_born_unblanked BEFORE INSERT ON disbursement FOR EACH ROW EXECUTE FUNCTION born_unblanked();
CREATE TRIGGER payout_return_born_unblanked BEFORE INSERT ON payout_return FOR EACH ROW EXECUTE FUNCTION born_unblanked();
CREATE TRIGGER receipt_born_unblanked BEFORE INSERT ON receipt FOR EACH ROW EXECUTE FUNCTION born_unblanked();
CREATE TRIGGER unallocated_receipt_born_unblanked BEFORE INSERT ON unallocated_receipt FOR EACH ROW EXECUTE FUNCTION born_unblanked();
CREATE TRIGGER refund_payment_born_unblanked BEFORE INSERT ON refund_payment FOR EACH ROW EXECUTE FUNCTION born_unblanked();
-- Codex r4 S1: a refund that went to another account than the one it was prepared (and approved) for is recorded on the same
-- row, so one transfer leaves flight once. The prepared destination stays as approved; where the money actually went is kept
-- beside it with its evidence ('None given when recorded.' when none, and the record is an exception), only on a recorded
-- refund that was prepared
ALTER TABLE refund_payment ADD COLUMN sent_to_name text CHECK (sent_to_name IS NULL OR length(trim(sent_to_name)) BETWEEN 1 AND 200);
ALTER TABLE refund_payment ADD COLUMN sent_to_account text CHECK (sent_to_account IS NULL OR length(trim(sent_to_account)) BETWEEN 1 AND 200);
ALTER TABLE refund_payment ADD COLUMN sent_to_evidence text CHECK (sent_to_evidence IS NULL OR length(trim(sent_to_evidence)) BETWEEN 3 AND 2000);
ALTER TABLE refund_payment ADD CONSTRAINT refund_sent_to_whole
  CHECK ((sent_to_name IS NULL) = (sent_to_account IS NULL) AND (sent_to_name IS NULL) = (sent_to_evidence IS NULL));
ALTER TABLE refund_payment ADD CONSTRAINT refund_sent_to_recorded CHECK (sent_to_name IS NULL OR (state = 'recorded' AND prepared_by IS NOT NULL));
GRANT UPDATE (sent_to_name, sent_to_account, sent_to_evidence) ON refund_payment TO bulma_app;
-- Codex r5 T5: it is kept only on a refund that was already there (prepared, approved or sent) as it is recorded, never on a
-- row written already recorded; a refund recorded on its own keeps where it went in its destination
CREATE FUNCTION refund_sent_to_later() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.sent_to_name IS NOT NULL OR NEW.sent_to_account IS NOT NULL OR NEW.sent_to_evidence IS NOT NULL THEN
    RAISE EXCEPTION 'where a refund actually went is kept only on a refund already prepared' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER refund_sent_to_later BEFORE INSERT ON refund_payment FOR EACH ROW EXECUTE FUNCTION refund_sent_to_later();
-- the expiry job blanks them with the other accounts; it reads only whether they are there
GRANT SELECT (sent_to_evidence), UPDATE (sent_to_name, sent_to_account, sent_to_evidence) ON refund_payment TO bulma_maintenance;
-- a finished refund lets only the expiry job's columns change (its grants); `redacted_at` is one of them now. Codex r3 R4: only
-- for the expiry job; the app may still update `recall_evidence` on a refund being recalled, never on a finished one
CREATE OR REPLACE FUNCTION refund_payment_forward() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  blankable text[] := CASE WHEN current_user = 'bulma_maintenance'
                        THEN ARRAY['source_name', 'source_account', 'dest_name', 'dest_account', 'evidence', 'recall_evidence', 'sent_to_name',
                                   'sent_to_account', 'sent_to_evidence', 'check_note', 'redacted_at'] ELSE '{}' END;
  -- Codex r5 T1: a recorded refund with something to check is marked checked once, by the app (`refund_check_once` guards it)
  checkable text[] := CASE WHEN OLD.checked_at IS NULL THEN ARRAY['checked_by', 'checked_at', 'check_note'] ELSE '{}' END;
BEGIN
  IF OLD.state IN ('recorded', 'cancelled') AND NEW.state <> OLD.state THEN
    RAISE EXCEPTION 'a finished refund stays finished' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.state <> OLD.state AND NOT (OLD.state, NEW.state) IN (('prepared', 'approved'), ('prepared', 'recorded'), ('prepared', 'cancelled'),
      ('approved', 'sent'), ('approved', 'recorded'), ('approved', 'cancelled'), ('sent', 'recorded'), ('sent', 'cancelled')) THEN
    RAISE EXCEPTION 'a refund only moves forward' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.state = 'recorded' AND to_jsonb(NEW) - blankable - checkable - 'hold_used_minor' IS DISTINCT FROM to_jsonb(OLD) - blankable - checkable - 'hold_used_minor' THEN
    RAISE EXCEPTION 'a finished refund stays finished' USING ERRCODE = 'P0001';
  END IF;
  -- a cancelled refund occupies nothing: the money rules set its occupation to 0 just after cancelling it
  IF OLD.state = 'cancelled' AND (to_jsonb(NEW) - blankable - 'hold_used_minor' IS DISTINCT FROM to_jsonb(OLD) - blankable - 'hold_used_minor'
      OR NEW.hold_used_minor NOT IN (OLD.hold_used_minor, 0)) THEN
    RAISE EXCEPTION 'a finished refund stays finished' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.approved_by IS NOT NULL AND (NEW.approved_by, NEW.approved_at) IS DISTINCT FROM (OLD.approved_by, OLD.approved_at) THEN
    RAISE EXCEPTION 'an approval is never rewritten' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
-- Codex r5 T1: money recorded as refunded with something to check (no approval, another amount, a commitment changed or a
-- hold meanwhile, another account with no evidence) stays on the refund list and in the workbench until a reviewer other than
-- the one who recorded it marks it checked with a note (PRD R-OPS-05). Once, dated by the database; only on such a refund.
-- The note is free text: blanked with the refund's accounts, and while unchecked the refund is open work the expiry job keeps.
ALTER TABLE refund_payment ADD COLUMN checked_by uuid REFERENCES user_account (id);
ALTER TABLE refund_payment ADD COLUMN checked_at timestamptz;
ALTER TABLE refund_payment ADD COLUMN check_note text CHECK (check_note IS NULL OR length(trim(check_note)) BETWEEN 3 AND 2000);
ALTER TABLE refund_payment ADD CONSTRAINT refund_check_whole
  CHECK ((checked_by IS NULL) = (checked_at IS NULL) AND (checked_by IS NULL) = (check_note IS NULL));
ALTER TABLE refund_payment ADD CONSTRAINT refund_checked_exception CHECK (checked_by IS NULL OR (state = 'recorded' AND cardinality(exceptions) > 0));
GRANT UPDATE (checked_by, checked_at, check_note) ON refund_payment TO bulma_app;
CREATE FUNCTION refund_check_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Codex r7 V1: a refund is recorded naming who recorded it (the route always writes it), so the check is by someone else.
  -- On the step into recorded only, not as a constraint: an installed instance's older row with none must still take the
  -- expiry job's blanking; the first check below refuses it
  IF NEW.state = 'recorded' AND NEW.recorded_by IS NULL AND (TG_OP = 'INSERT' OR OLD.state <> 'recorded') THEN
    RAISE EXCEPTION 'a recorded refund names who recorded it' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.checked_by IS NOT NULL OR NEW.checked_at IS NOT NULL OR NEW.check_note IS NOT NULL THEN
      RAISE EXCEPTION 'a refund is checked only after it is recorded' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  -- a checked refund is finished for the app (`refund_payment_forward`); the expiry job writes only its own word over the note
  IF OLD.checked_at IS NOT NULL THEN
    IF NEW.check_note IS DISTINCT FROM OLD.check_note AND NEW.check_note IS DISTINCT FROM 'Removed' THEN
      RAISE EXCEPTION 'a check is never rewritten' USING ERRCODE = 'P0001';
    END IF;
  ELSIF NEW.checked_by IS NOT NULL THEN
    -- Codex r6 U1: recording and checking are never one update: only a refund already recorded with something to check is
    -- checked (read from the row as it was, not from what the update writes); its recorder stays as it was (`refund_payment_forward`)
    IF OLD.state <> 'recorded' OR cardinality(OLD.exceptions) = 0 THEN
      RAISE EXCEPTION 'a refund is checked only after it is recorded with something to check' USING ERRCODE = 'P0001';
    END IF;
    -- Codex r7 V1: no recorder is no proof someone else checked it
    IF NEW.checked_by IS NOT DISTINCT FROM OLD.recorded_by OR OLD.recorded_by IS NULL THEN
      RAISE EXCEPTION 'the person who recorded a refund does not check it' USING ERRCODE = 'P0001';
    END IF;
    -- Codex r7 V2: a refund already blanked (a sandbox one left at the switch, or its person removed) is not open work: its
    -- note would never be blanked
    IF OLD.redacted_at IS NOT NULL THEN
      RAISE EXCEPTION 'a blanked refund is not checked' USING ERRCODE = 'P0001';
    END IF;
    NEW.checked_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER refund_check_once BEFORE INSERT OR UPDATE ON refund_payment FOR EACH ROW EXECUTE FUNCTION refund_check_once();
-- the expiry job reads only whether it is still to check, and overwrites the note
GRANT SELECT (exceptions, checked_at), UPDATE (check_note) ON refund_payment TO bulma_maintenance;
-- Codex r6 U2: a refund from the sandbox is not open work after the switch (as on the refund list and the workbench): the job
-- reads when its participation was made and when the instance switched
GRANT SELECT (created_at) ON participation TO bulma_maintenance;
GRANT SELECT (id, real_since) ON instance_profile TO bulma_maintenance;
-- Codex r4 S4: why a receipt was reversed is free text a person typed: the expiry job and a person's removal blank it with
-- the payer. A reversal is possible in any state (a payment recalled by the bank), so a receipt blanked before it was reversed
-- is found again by its times (`reversed_at` after `redacted_at`), never by reading the text. The reversal stays one-way for
-- the app; the job may overwrite only the reason. Codex r5 T3: the database dates a reversal itself (it is when it was
-- recorded, not a bank date), so one recorded after the receipt was blanked is always found again; the job writes only its
-- own word over a reason (`REMOVED` in src/lib/retention.ts), never other text.
CREATE OR REPLACE FUNCTION receipt_reversal_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.reversed_at IS NOT NULL AND (NEW.reversed_at, NEW.reversed_by) IS DISTINCT FROM (OLD.reversed_at, OLD.reversed_by) THEN
    RAISE EXCEPTION 'a reversed receipt stays reversed' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.reversed_at IS NOT NULL AND NEW.reverse_reason IS DISTINCT FROM OLD.reverse_reason
     AND (current_user <> 'bulma_maintenance' OR NEW.reverse_reason IS DISTINCT FROM 'Removed') THEN
    RAISE EXCEPTION 'a reversed receipt stays reversed' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.reversed_at IS NULL AND NEW.reversed_at IS NOT NULL THEN
    NEW.reversed_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
-- Codex r6 U3: a receipt is made unreversed; a reversal is recorded only by an update, which the database dates
CREATE FUNCTION receipt_born_unreversed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reversed_at IS NOT NULL OR NEW.reversed_by IS NOT NULL OR NEW.reverse_reason IS NOT NULL THEN
    RAISE EXCEPTION 'a receipt is reversed only after it is recorded' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER receipt_born_unreversed BEFORE INSERT ON receipt FOR EACH ROW EXECUTE FUNCTION receipt_born_unreversed();
GRANT SELECT (reversed_at), UPDATE (reverse_reason) ON receipt TO bulma_maintenance;
-- Codex r4 S8: the job only overwrites the payer's name on the money rows of D4 (005 let it read them)
REVOKE SELECT (payer_name) ON receipt, unallocated_receipt FROM bulma_maintenance;

-- Codex r5 T8 (§5.6): when a person's relationship ended is kept on a row of its own. Every end of a part (an exclusion, a
-- withdrawal, a cancellation, a KYC refusal) holds its deal and then recomputes it; on the account row that update waited
-- for anyone holding the account, as a KYC decision does before it takes the deals, and the two deadlocked. The account is
-- only referenced from here (a key share). The recompute holds this row first, so two deals ending the same person's last
-- parts at once go one after the other and the second sees the first's end. Codex r7 V3: every account has its row, made
-- with the account, so a recompute only locks it and never touches the account (adding the row took the account as a key
-- share while holding the audit lock, which a password change, holding the account and then auditing, waited on).
CREATE TABLE relationship_end (
  user_id uuid PRIMARY KEY REFERENCES user_account (id),
  ended_at timestamptz
);
INSERT INTO relationship_end (user_id, ended_at) SELECT id, relationship_ended_at FROM user_account;
ALTER TABLE user_account DROP COLUMN relationship_ended_at;
CREATE FUNCTION relationship_end_born() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO relationship_end (user_id) VALUES (NEW.id);
  RETURN NULL;
END $$;
CREATE TRIGGER relationship_end_born AFTER INSERT ON user_account FOR EACH ROW EXECUTE FUNCTION relationship_end_born();
-- Codex r6 U5, r7 V3: the app dates or clears the end; it never adds a row nor moves one to someone else
GRANT SELECT, UPDATE (ended_at) ON relationship_end TO bulma_app;
GRANT SELECT ON relationship_end TO bulma_maintenance;

-- R-DEMO-06 (plan 05 §4.5, 006) for D5's records: what a retired run made is gone from the app's role here too, each row
-- judged by its deal, participation or investee as in 006 (a closing task by its list). `relationship_end` is per account,
-- as the account row itself, so it is not among them.
CREATE FUNCTION demo_retired_task_list(l uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM closing_task_list x JOIN deal d ON d.id = x.deal_id JOIN demo_run r ON r.id = d.demo_run WHERE x.id = l AND r.state = 'retired')
$$;
REVOKE ALL ON FUNCTION demo_retired_task_list(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION demo_retired_task_list(uuid) TO bulma_app;

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('investee_controller', 'demo_retired_investee(investee_id)'), ('controller_list_review', 'demo_retired_investee(investee_id)'),
    ('closing_decision', 'demo_retired_deal(deal_id)'), ('closing_task_list', 'demo_retired_deal(deal_id)'),
    ('closing_task', 'demo_retired_task_list(list_id)'), ('investee_bank_account', 'demo_retired_deal(deal_id)'),
    ('allocation_handoff', 'demo_retired_deal(deal_id)'), ('closing_snapshot', 'demo_retired_deal(deal_id)'),
    ('refund_batch', 'demo_retired_deal(deal_id)'), ('release_sheet', 'demo_retired_deal(deal_id)'),
    ('disbursement', 'demo_retired_deal(deal_id)'), ('payout_return', 'demo_retired_deal(deal_id)'),
    ('participation_restore', 'demo_retired_deal(deal_id)'), ('certificate', 'demo_retired_deal(deal_id)'),
    ('tax_document', 'demo_retired_deal(deal_id)')
  ) AS v (tbl, hidden) LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.tbl);
    EXECUTE format('CREATE POLICY rights_as_granted ON %I USING (true) WITH CHECK (true)', t.tbl);
    EXECUTE format('CREATE POLICY demo_retired_hidden ON %I AS RESTRICTIVE TO bulma_app USING (NOT %s) WITH CHECK (NOT %s)', t.tbl, t.hidden, t.hidden);
  END LOOP;
END $$;

-- and its files (006): a controller's identity papers, the investors' tax documents, the signed agreement. A tax document
-- row that names one of those files goes first (its key points at the file); the others stay, hidden, as above.
CREATE OR REPLACE FUNCTION demo_remove_files(run uuid) RETURNS SETOF text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM demo_run WHERE id = run AND state = 'retired') THEN
    RAISE EXCEPTION 'only a retired demo run''s files are removed here' USING ERRCODE = 'P0001';
  END IF;
  DELETE FROM tax_document t WHERE t.file_id IN (
    SELECT f.id FROM stored_file f WHERE f.scope = 'tax_document'
      AND f.owner_id IN (SELECT p.id FROM participation p JOIN deal d ON d.id = p.deal_id WHERE d.demo_run = run));
  RETURN QUERY WITH gone AS (
    DELETE FROM stored_file f WHERE
      (f.scope IN ('entity_kyc', 'entity_bank') AND f.owner_id IN (SELECT e.id FROM legal_entity e JOIN user_account u ON u.id = e.owner_user WHERE u.demo_run = run))
      OR (f.scope IN ('deal_shared', 'signed_agreement') AND f.owner_id IN (SELECT id FROM deal WHERE demo_run = run))
      OR (f.scope = 'investee_verification' AND f.owner_id IN (SELECT i.id FROM investee i JOIN deal d ON d.id = i.deal_id WHERE d.demo_run = run))
      OR (f.scope = 'controller_kyc' AND f.owner_id IN
        (SELECT c.id FROM investee_controller c JOIN investee i ON i.id = c.investee_id JOIN deal d ON d.id = i.deal_id WHERE d.demo_run = run))
      OR (f.scope = 'tax_document' AND f.owner_id IN (SELECT p.id FROM participation p JOIN deal d ON d.id = p.deal_id WHERE d.demo_run = run))
    RETURNING f.storage_key
  ), queued AS (
    INSERT INTO file_deletion (storage_key) SELECT storage_key FROM gone ON CONFLICT DO NOTHING
  )
  SELECT storage_key FROM gone;
END $$;
