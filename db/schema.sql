-- db/schema.sql
--
-- The whole database schema, built from nothing. scripts/setup-db.sh applies
-- it to every validator's database, followed by db/validators.sql.
--
-- Safe to run again on a database that already has it: tables and indexes
-- use IF NOT EXISTS, the function and triggers use OR REPLACE, comments just
-- overwrite. So a run also puts a changed trigger in the old one's place.
-- It never alters a table that already exists, with one exception: the
-- ALTER TABLE right after the validators table adds its ignored column
-- (2026-11-07) to a database built before it, and is a no-op after that.
-- After changing this file otherwise, rebuild the local databases from
-- scratch with
--
--   npm run db:reset
--
-- Naming conventions:
--   * PostgreSQL folds unquoted identifiers to lowercase, so everything is
--     lowercase snake_case. camelCase or Capitalised names would have to be
--     double-quoted in every query forever.
--   * Table names are plural nouns (a row is one account, the table holds
--     accounts).
--
-- Storage of hashes and public keys:
--   * All of them are raw bytes, so they are stored as BYTEA, not as hex text.
--     BYTEA uses half the space of hex, compares byte-for-byte, and has no
--     upper/lowercase ambiguity. Encode to hex or base64 at the API boundary.
--   * Where the length is fixed by the algorithm, a CHECK enforces it so a
--     truncated or mis-encoded value can never be stored:
--       SHA-256 digest ..................... 32 bytes
--       P-256 public key, compressed ....... 33 bytes (validators)
--       ML-DSA-87 public key ............... 2592 bytes (FIPS 204)
--     Account P-256 keys are left unconstrained: 33 bytes compressed or 65
--     uncompressed depending on the encoding chosen.
--   * Money is BIGINT in millionths of a unit (6 implied decimals), never
--     floats. BIGINT tops out at about 9.22 trillion units.
--
-- Timestamps: every table has created_at and updated_at (TIMESTAMPTZ).
-- PostgreSQL has no "ON UPDATE CURRENT_TIMESTAMP", so one reusable trigger
-- function stamps updated_at, attached to every table. The WHEN clause on each
-- trigger skips the write when an UPDATE changed nothing, so updated_at only
-- moves on real changes.
--
-- Comments live in the database itself and show up in psql with \d+ <table>.

-- IF NOT EXISTS raises a NOTICE for every table that is already there. On a
-- re-run that is one line of noise per table, so only warnings and up show.
SET client_min_messages = warning;

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;


-- ---------------------------------------------------------------------------
-- accounts: one row per wallet account.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS accounts (
  -- SHA-256 digest that identifies the account.
  account_id        BYTEA   PRIMARY KEY
                            CHECK (octet_length(account_id) = 32),

  -- Primary signing key pair: classical ECDSA + post-quantum ML-DSA-87.
  public_key1       BYTEA   NOT NULL,
  public_key_pq1    BYTEA   NOT NULL
                            CHECK (octet_length(public_key_pq1) = 2592),

  -- Secondary signing key pair.
  public_key2       BYTEA,
  public_key_pq2    BYTEA   CHECK (octet_length(public_key_pq2) = 2592),

  -- Alternate wallet key pair.
  alt_wallet_pk     BYTEA,
  alt_wallet_pk_pq  BYTEA   CHECK (octet_length(alt_wallet_pk_pq) = 2592),

  -- Balance in millionths of a unit. Never negative.
  current_balance   BIGINT  NOT NULL DEFAULT 0
                            CHECK (current_balance >= 0),

  -- Break-glass (recovery) key pair.
  break_glass_pk    BYTEA,
  break_glass_pk_pq BYTEA   CHECK (octet_length(break_glass_pk_pq) = 2592),

  -- Short free-form classifier for the account.
  type              TEXT,

  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE TRIGGER accounts_set_updated_at
  BEFORE UPDATE ON accounts
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE  accounts                   IS 'One row per wallet account.';
COMMENT ON COLUMN accounts.account_id        IS 'SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN accounts.public_key1       IS 'ECDSA public key, raw bytes.';
COMMENT ON COLUMN accounts.public_key_pq1    IS 'ML-DSA-87 public key, 2592 raw bytes.';
COMMENT ON COLUMN accounts.public_key2       IS 'Secondary ECDSA public key.';
COMMENT ON COLUMN accounts.public_key_pq2    IS 'Secondary ML-DSA-87 public key.';
COMMENT ON COLUMN accounts.alt_wallet_pk     IS 'Alternate wallet ECDSA public key.';
COMMENT ON COLUMN accounts.alt_wallet_pk_pq  IS 'Alternate wallet ML-DSA-87 public key.';
COMMENT ON COLUMN accounts.current_balance   IS 'Millionths of a unit (6 implied decimals).';
COMMENT ON COLUMN accounts.break_glass_pk    IS 'Break-glass ECDSA public key.';
COMMENT ON COLUMN accounts.break_glass_pk_pq IS 'Break-glass ML-DSA-87 public key.';
COMMENT ON COLUMN accounts.type              IS 'Short account classifier.';
COMMENT ON COLUMN accounts.created_at        IS 'When the row was inserted. Set by default, never changed.';
COMMENT ON COLUMN accounts.updated_at        IS 'When the row last changed. Maintained by the accounts_set_updated_at trigger.';


-- ---------------------------------------------------------------------------
-- garlic_chain: one row per link in the garlic chain, a transaction moving an
-- amount from one account to another, with a pointer to the transaction that
-- follows it.
--
-- og_transaction is the signed transaction object exactly as submitted, kept
-- whole as JSONB. A signature can only be checked against the exact bytes that
-- were signed, and those bytes are rebuilt from the object with RFC 8785
-- canonical JSON (src/crypto/canonical.js). The signatures and the public keys
-- that verify them are fields inside that object, so separate columns for
-- them would be duplicates that could drift from the signed truth.
--
-- trans_hash is the hash of the signed part of the object; comparing it with
-- a fresh hash of og_transaction is a cheap integrity check before the
-- expensive signature verification.
--
-- JSONB does not preserve key order or whitespace. That is fine because the
-- canonical form fixes both. Big integers must travel as strings so they
-- survive the round trip through JavaScript doubles.
--
-- position numbers the rows in the order they were written: 1, 2, 3, ... The
-- highest number is the chain's tail, the link the next one chains its
-- record_hash on (src/garlic-chain/garlic-chain.queries.js findTail), and
-- the highest number for an account is that account's newest transaction.
-- Every validator writes the same rows in the same order, so the numbers
-- agree across validators. It is the last column because it was added once
-- the table was in use (ALTER TABLE ADD COLUMN appends), so a database
-- built from this file matches one that was altered.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS garlic_chain (
  -- The accounts involved. Each holds an accounts.account_id value, or NULL
  -- when not applicable to the transaction.
  account_id          BYTEA   CHECK (octet_length(account_id) = 32),
  account_id_to       BYTEA   CHECK (octet_length(account_id_to) = 32),

  -- Identifies this transaction. One row per transaction.
  transaction_id      BYTEA   PRIMARY KEY
                              CHECK (octet_length(transaction_id) = 32),

  -- Millionths of a unit, same scale as accounts.current_balance.
  amount              BIGINT  NOT NULL,

  -- Hash of the signed part of og_transaction.
  trans_hash          BYTEA   NOT NULL
                              CHECK (octet_length(trans_hash) = 32),

  -- Hash of the whole record.
  record_hash         BYTEA   CHECK (octet_length(record_hash) = 32),

  -- Short free-form classifier for the transaction.
  type                TEXT,

  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- The signed transaction object exactly as submitted (see above).
  og_transaction      JSONB   NOT NULL,

  -- The row's place in the chain: 1 for the first link ever, counting up
  -- with every insert. The highest is the tail.
  position            BIGINT  GENERATED ALWAYS AS IDENTITY UNIQUE
);

CREATE OR REPLACE TRIGGER garlic_chain_set_updated_at
  BEFORE UPDATE ON garlic_chain
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE  garlic_chain                     IS 'One row per transaction (link) in the garlic chain.';
COMMENT ON COLUMN garlic_chain.account_id          IS 'The account this transaction belongs to. SHA-256 digest, 32 raw bytes. NULL when not applicable.';
COMMENT ON COLUMN garlic_chain.account_id_to       IS 'Receiver account_id. SHA-256 digest, 32 raw bytes. NULL when not applicable.';
COMMENT ON COLUMN garlic_chain.transaction_id      IS 'Transaction identifier. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN garlic_chain.amount              IS 'Millionths of a unit (6 implied decimals).';
COMMENT ON COLUMN garlic_chain.trans_hash          IS 'Hash of the transaction. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN garlic_chain.record_hash         IS 'Hash of the whole record. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN garlic_chain.type                IS 'Short transaction classifier.';
COMMENT ON COLUMN garlic_chain.created_at          IS 'When the row was inserted. Set by default, never changed.';
COMMENT ON COLUMN garlic_chain.updated_at          IS 'When the row last changed. Maintained by the garlic_chain_set_updated_at trigger.';
COMMENT ON COLUMN garlic_chain.og_transaction      IS 'The signed transaction object exactly as submitted, as JSON. Carries its own signatures and public keys.';
COMMENT ON COLUMN garlic_chain.position            IS 'The row''s place in the chain, counting up from 1 with every insert. The highest is the tail.';


-- ---------------------------------------------------------------------------
-- Moving the anos: when a transfer link is inserted, of any of the nine
-- link types below, its amount leaves the sender's balance (account_id)
-- and lands in the receiver's (account_id_to). Done by a trigger so the
-- balances can never
-- disagree with the chain: the link and both balance changes happen in one
-- statement, inside whatever transaction wrote the link (the batch in
-- src/accounts/accounts.service.js writeTransactions), and all of it commits
-- or none of it does.
--
-- Each UPDATE must change exactly one row; a missing account raises, which
-- fails the insert and rolls the batch back. accounts.current_balance has
-- CHECK (current_balance >= 0), so a sender without enough anos fails the
-- same way. The server checks both before it accepts a transfer into
-- pending; the trigger is the backstop. The UPDATEs fire
-- accounts_set_updated_at, so both accounts' updated_at move.
--
-- Only rows whose type is one of these nine qualify (the WHEN clause):
-- 'anosTransfer', 'guardedAnosTransfer', 'vaultAnosTransfer',
-- 'assistedAnosTransfer', 'escrowTransfer', 'breakGlassTransfer' (the whole
-- balance of an account whose keys died with its passkey, to a new account
-- of the same type; 2026-11-08), 'transferToFund' (an account staking anos
-- with the fund), 'transferFromFund' (a payout of a fund proposal; the
-- fund is the sender) and 'paymentToFund' (a payment to the fund that is no
-- stake; docs/schemas.md section 35). An account creation or a fund
-- proposal link has no account_id_to and amount 0, and is left alone.
--
-- A link of a type this list does not name is written and moves no anos. A
-- validator whose code writes a type that its database's trigger does not
-- name would hold balances that differ from every other validator's. So the
-- server reads the trigger at its start (src/server.js) and does not start
-- on such a database. Running this file again (scripts/setup-db.sh) puts
-- the list below in the trigger's place.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION apply_anos_transfer()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  changed integer;
BEGIN
  UPDATE accounts
     SET current_balance = current_balance - NEW.amount
   WHERE account_id = NEW.account_id;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN
    RAISE EXCEPTION '% %: no account % to send from',
      NEW.type, encode(NEW.transaction_id, 'hex'), encode(NEW.account_id, 'hex');
  END IF;

  UPDATE accounts
     SET current_balance = current_balance + NEW.amount
   WHERE account_id = NEW.account_id_to;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN
    RAISE EXCEPTION '% %: no account % to send to',
      NEW.type, encode(NEW.transaction_id, 'hex'), encode(NEW.account_id_to, 'hex');
  END IF;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER garlic_chain_apply_anos_transfer
  AFTER INSERT ON garlic_chain
  FOR EACH ROW
  WHEN (NEW.type IN ('anosTransfer', 'guardedAnosTransfer', 'vaultAnosTransfer',
                     'assistedAnosTransfer', 'escrowTransfer', 'breakGlassTransfer',
                     'transferToFund', 'transferFromFund', 'paymentToFund'))
  EXECUTE FUNCTION apply_anos_transfer();


-- ---------------------------------------------------------------------------
-- The payments to the fund of one account, for the public read
-- /list-fund-payments (src/reads/reads.queries.js findFundPayments,
-- docs/schemas.md section 35): the links of type 'paymentToFund', by sender
-- and position. A partial index: it holds those links alone, so it stays
-- small and no other link's write touches it.
-- ---------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS garlic_chain_fund_payments_idx
  ON garlic_chain (account_id, position)
  WHERE type = 'paymentToFund';


-- ---------------------------------------------------------------------------
-- pending: transactions received but not yet moved onto the garlic chain.
-- Stand-alone table: no foreign keys to accounts or garlic_chain.
--
-- og_transaction is the original transaction object exactly as the phone
-- built it, kept whole as JSONB, same column as garlic_chain.og_transaction
-- so one canonicalise-and-verify path serves both.
--
-- account_id is the account a pending transaction belongs to (for a
-- create-account transaction, the account being created). The value also
-- lives inside og_transaction, but a real column gives it the same
-- representation as every other id, an index, and a UNIQUE constraint: this
-- system allows exactly one pending transaction per account. The server fills
-- it at insert time from the payload it has already validated, and checks all
-- four uniqueness rules in one query before inserting; the constraints are
-- the backstop for two validators racing. UNIQUE creates the index that the
-- "already pending for this account" lookup uses.
--
-- PostgreSQL has no TINYINT. BOOLEAN is its 1-byte true/false type, and the
-- pg driver hands it to Node as a real JavaScript boolean.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS pending (
  -- Identifies the submitted transaction. SHA-256 digest, 32 raw bytes.
  transaction_id   BYTEA   PRIMARY KEY
                           CHECK (octet_length(transaction_id) = 32),

  -- The transaction object as created on the user's phone, stored whole.
  og_transaction   JSONB   NOT NULL,

  -- true once every validator has accepted it. Starts out false.
  approved         BOOLEAN NOT NULL DEFAULT false,

  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- The account this transaction belongs to. One pending transaction per account.
  account_id       BYTEA   NOT NULL UNIQUE
                           CHECK (octet_length(account_id) = 32)
);

CREATE OR REPLACE TRIGGER pending_set_updated_at
  BEFORE UPDATE ON pending
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE  pending                IS 'Stand-alone; no foreign keys.';
COMMENT ON COLUMN pending.transaction_id IS 'SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN pending.og_transaction IS 'Original transaction object from the user''s phone, as JSON.';
COMMENT ON COLUMN pending.approved       IS 'true/false flag, default false.';
COMMENT ON COLUMN pending.created_at     IS 'When the row was inserted. Set by default, never changed.';
COMMENT ON COLUMN pending.updated_at     IS 'When the row last changed. Maintained by the pending_set_updated_at trigger.';
COMMENT ON COLUMN pending.account_id     IS 'The account this transaction belongs to. SHA-256 digest, 32 raw bytes. One pending transaction per account.';


-- ---------------------------------------------------------------------------
-- locked_transactions: This is for guarded and vault accounts, which both
-- have time locks. A transfer out of such an account waits here, instead
-- of in pending, until its future_date has passed; the leader round then
-- writes it with the pending transactions (src/validators/validators.service.js).
-- There is only one locked transaction per account at a time, so account_id
-- is unique. transaction_id is the primary key, as in pending: a proof of
-- acceptance and the leader's lists name a transaction by its id.
-- Stand-alone table: no foreign keys to accounts or garlic_chain.
--
-- future_date is the transaction's createdAt, which the wallet dates the
-- account's lock ahead; the code checks that, not the table
-- (src/transfer/transfer.service.js). It arrives as an ISO 8601 string, for
-- example "2027-03-01T15:30:00.000Z". TIMESTAMPTZ parses the string, honours
-- its offset and stores the absolute instant, so it compares correctly with
-- now() and reads back as the same instant whatever time zone the server
-- session runs in. A plain TIMESTAMP would drop the offset and keep the
-- wall-clock digits.
--
-- og_transaction is the same column as pending.og_transaction and
-- garlic_chain.og_transaction, so one canonicalise-and-verify path serves all
-- three.
--
-- transaction_id comes after the columns the table began with because it was
-- added once the table was in use (ALTER TABLE ADD COLUMN appends), so a
-- database built from this file matches one that was altered.
--
-- Since 2026-11-11 the sender may cancel the transfer until it is written
-- (lockedTransferCancel, docs/schemas.md section 28). cancellation holds
-- the signed object, { payload, signatures } as received, while its round
-- runs, with its own approved flag. A row with a cancellation on it,
-- approved or not, is not ready: no leader round writes it. Once the
-- cancellation is approved the row moves to logs. The two columns stand
-- after transaction_id, appended in their turn for the same reason.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS locked_transactions (
  -- The account this transaction belongs to. SHA-256 digest, 32 raw bytes.
  -- One locked transaction per account at a time, hence UNIQUE.
  account_id       BYTEA   NOT NULL UNIQUE
                           CHECK (octet_length(account_id) = 32),

  -- The moment the transaction may be written: its createdAt.
  future_date      TIMESTAMPTZ NOT NULL,

  -- The transaction object exactly as submitted, stored whole.
  og_transaction   JSONB   NOT NULL,

  -- true once approved. Starts out false.
  approved         BOOLEAN NOT NULL DEFAULT false,

  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Identifies the submitted transaction. SHA-256 digest, 32 raw bytes.
  transaction_id   BYTEA   PRIMARY KEY
                           CHECK (octet_length(transaction_id) = 32),

  -- The sender's lockedTransferCancel, the whole signed object. NULL while
  -- there is none.
  cancellation           JSONB,

  -- true once every validator accepted the cancellation.
  cancellation_approved  BOOLEAN NOT NULL DEFAULT false
);

CREATE OR REPLACE TRIGGER locked_transactions_set_updated_at
  BEFORE UPDATE ON locked_transactions
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE  locked_transactions                IS 'This is for guarded and vault accounts, which both have time locks. Transfers out of them wait here until future_date. One locked transaction per account at a time. Stand-alone; no foreign keys.';
COMMENT ON COLUMN locked_transactions.account_id     IS 'The account this transaction belongs to. SHA-256 digest, 32 raw bytes. One locked transaction per account at a time.';
COMMENT ON COLUMN locked_transactions.future_date    IS 'The transaction''s createdAt: the moment it may be written. Absolute instant, in the future when inserted.';
COMMENT ON COLUMN locked_transactions.og_transaction IS 'The transaction object exactly as submitted, as JSON.';
COMMENT ON COLUMN locked_transactions.approved       IS 'true/false flag, default false.';
COMMENT ON COLUMN locked_transactions.created_at     IS 'When the row was inserted. Set by default, never changed.';
COMMENT ON COLUMN locked_transactions.updated_at     IS 'When the row last changed. Maintained by the locked_transactions_set_updated_at trigger.';
COMMENT ON COLUMN locked_transactions.transaction_id IS 'SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN locked_transactions.cancellation          IS 'The sender''s lockedTransferCancel, { payload, signatures } as received. NULL while none.';
COMMENT ON COLUMN locked_transactions.cancellation_approved IS 'true once every validator accepted the cancellation; the row then moves to logs. Default false.';


-- ---------------------------------------------------------------------------
-- stakes: one row per account that has anos staked with the fund, with the
-- amount staked for each of the six purposes (src/stakes/stake-purposes.js).
-- An account takes a role by staking: a transferToFund naming the purpose
-- adds its amount to that purpose's column here, in the same database
-- transaction as its garlic chain link (src/fund/fund.service.js). A role is
-- held while the column is at or above the purpose's minimum, from the env
-- file; there are no flags. A fund proposal that returns stake reduces the
-- column, and the row is deleted once every amount is zero.
-- Stand-alone table: no foreign keys.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS stakes (
  -- The account that staked. SHA-256 digest, 32 raw bytes.
  account_id        BYTEA   PRIMARY KEY
                            CHECK (octet_length(account_id) = 32),

  -- Millionths of a unit staked for each purpose. Never negative.
  dao_vote_stake    BIGINT  NOT NULL DEFAULT 0 CHECK (dao_vote_stake >= 0),
  moderator_stake   BIGINT  NOT NULL DEFAULT 0 CHECK (moderator_stake >= 0),
  attestor_stake    BIGINT  NOT NULL DEFAULT 0 CHECK (attestor_stake >= 0),
  guardian_stake    BIGINT  NOT NULL DEFAULT 0 CHECK (guardian_stake >= 0),
  validator_stake   BIGINT  NOT NULL DEFAULT 0 CHECK (validator_stake >= 0),
  master_pod_stake  BIGINT  NOT NULL DEFAULT 0 CHECK (master_pod_stake >= 0),

  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE TRIGGER stakes_set_updated_at
  BEFORE UPDATE ON stakes
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE  stakes                  IS 'One row per account with anos staked with the fund. A role is held while its column is at or above the minimum. Stand-alone; no foreign keys.';
COMMENT ON COLUMN stakes.account_id       IS 'The account that staked. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN stakes.dao_vote_stake   IS 'Staked for daoVote. Millionths of a unit (6 implied decimals).';
COMMENT ON COLUMN stakes.moderator_stake  IS 'Staked for moderator. Millionths of a unit.';
COMMENT ON COLUMN stakes.attestor_stake   IS 'Staked for attestor. Millionths of a unit.';
COMMENT ON COLUMN stakes.guardian_stake   IS 'Staked for guardian. Millionths of a unit.';
COMMENT ON COLUMN stakes.validator_stake  IS 'Staked for validator. Millionths of a unit.';
COMMENT ON COLUMN stakes.master_pod_stake IS 'Staked for masterPod. Millionths of a unit.';
COMMENT ON COLUMN stakes.created_at       IS 'When the row was inserted. Set by default, never changed.';
COMMENT ON COLUMN stakes.updated_at       IS 'When the row last changed. Maintained by the stakes_set_updated_at trigger.';


-- ---------------------------------------------------------------------------
-- assisted_transfers: pending's twin for transfers out of assisted accounts
-- (assistedAnosTransfer). A transfer waits here until two attestors have
-- attested to it; the leader round then writes it with the pending
-- transactions and moves the row to logs. The same one transaction per
-- account and the same approved flag as pending, plus three slots for the
-- follow-ups attached to the transfer, each holding the whole signed object
-- ({ payload, signatures }) as received, with its own approved flag:
-- attestation_1 and attestation_2 (the first attestation to arrive goes in
-- slot 1) and cancellation, the sender's assistedTransferCancel. Once a
-- cancellation is approved the row moves to logs instead.
--
-- Since 2026-11-08 the table holds assisted transfers and break-glass moves
-- (breakGlassTransfer: the whole balance of an account whose keys died with
-- its passkey, to a new account of the same type, signed by the break-glass
-- pair; docs/schemas.md section 22), told apart by
-- og_transaction.payload.transactionType. A move waits for the same two
-- attestations; its cancellation slot takes the break-glass pair's
-- breakGlassCancel or the account's own assistedTransferCancel. future_date
-- is the moment a move out of a guarded or vault account may be written.
-- Stand-alone table: no foreign keys.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS assisted_transfers (
  -- Identifies the submitted transaction. SHA-256 digest, 32 raw bytes.
  transaction_id          BYTEA   PRIMARY KEY
                                  CHECK (octet_length(transaction_id) = 32),

  -- The sending account. One outstanding transaction per account, hence UNIQUE.
  account_id              BYTEA   NOT NULL UNIQUE
                                  CHECK (octet_length(account_id) = 32),

  -- The transaction object exactly as submitted, stored whole.
  og_transaction          JSONB   NOT NULL,

  -- true once every validator has accepted the transaction. Starts out false.
  approved                BOOLEAN NOT NULL DEFAULT false,

  -- The two attestations and the sender's cancellation, whole, each with its
  -- own approved flag. NULL while the slot is empty.
  attestation_1           JSONB,
  attestation_1_approved  BOOLEAN NOT NULL DEFAULT false,
  attestation_2           JSONB,
  attestation_2_approved  BOOLEAN NOT NULL DEFAULT false,
  cancellation            JSONB,
  cancellation_approved   BOOLEAN NOT NULL DEFAULT false,

  -- The moment a break-glass move may be written: its createdAt when the
  -- sender is a guarded or vault account. NULL for an assisted transfer and
  -- for a move out of a spending or assisted account.
  future_date             TIMESTAMPTZ,

  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE TRIGGER assisted_transfers_set_updated_at
  BEFORE UPDATE ON assisted_transfers
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE  assisted_transfers                        IS 'Transfers out of assisted accounts, and since 2026-11-08 break-glass moves, waiting for two attestations. One per account at a time. Stand-alone; no foreign keys.';
COMMENT ON COLUMN assisted_transfers.transaction_id         IS 'SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN assisted_transfers.account_id             IS 'The sending account. SHA-256 digest, 32 raw bytes. One outstanding transaction per account.';
COMMENT ON COLUMN assisted_transfers.og_transaction         IS 'The transaction object exactly as submitted, as JSON.';
COMMENT ON COLUMN assisted_transfers.approved               IS 'true once every validator accepted the transaction. Default false.';
COMMENT ON COLUMN assisted_transfers.attestation_1          IS 'The first attestation to arrive, { payload, signatures } as received. NULL while empty.';
COMMENT ON COLUMN assisted_transfers.attestation_1_approved IS 'true once every validator accepted attestation_1. Default false.';
COMMENT ON COLUMN assisted_transfers.attestation_2          IS 'The second attestation, { payload, signatures } as received. NULL while empty.';
COMMENT ON COLUMN assisted_transfers.attestation_2_approved IS 'true once every validator accepted attestation_2. Default false.';
COMMENT ON COLUMN assisted_transfers.cancellation           IS 'The sender''s assistedTransferCancel, { payload, signatures } as received. NULL while none.';
COMMENT ON COLUMN assisted_transfers.cancellation_approved  IS 'true once every validator accepted the cancellation; the row then moves to logs. Default false.';
COMMENT ON COLUMN assisted_transfers.future_date            IS 'The moment a break-glass move may be written: its createdAt when the sender is a guarded or vault account. NULL for an assisted transfer and for a move out of a spending or assisted account.';
COMMENT ON COLUMN assisted_transfers.created_at             IS 'When the row was inserted. Set by default, never changed.';
COMMENT ON COLUMN assisted_transfers.updated_at             IS 'When the row last changed. Maintained by the assisted_transfers_set_updated_at trigger.';


-- ---------------------------------------------------------------------------
-- escrow_transfers: pending's twin for escrow transfers (escrowTransfer). The
-- seller (account_id) sends the anos; the buyer (account_id_to) pays
-- off-chain. The transfer waits here until the seller signs for success, the
-- buyer cancels, or one of them disputes and two arbitrators decide
-- (escrow_arbitrations). Three slots hold those signed objects whole, each
-- with its own approved flag. Written, the row moves to logs, or to archives
-- when there was a dispute; cancelled, to logs; arbitrated to cancel, to
-- archives.
-- Stand-alone table: no foreign keys.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS escrow_transfers (
  -- Identifies the submitted transaction. SHA-256 digest, 32 raw bytes.
  transaction_id              BYTEA   PRIMARY KEY
                                      CHECK (octet_length(transaction_id) = 32),

  -- The seller, who sends the anos. One outstanding transaction per account.
  account_id                  BYTEA   NOT NULL UNIQUE
                                      CHECK (octet_length(account_id) = 32),

  -- The buyer, who pays off-chain.
  account_id_to               BYTEA   NOT NULL
                                      CHECK (octet_length(account_id_to) = 32),

  -- The transaction object exactly as submitted, stored whole.
  og_transaction              JSONB   NOT NULL,

  -- true once every validator has accepted the transaction. Starts out false.
  approved                    BOOLEAN NOT NULL DEFAULT false,

  -- The seller's escrowSuccess, the buyer's escrowCancel and either side's
  -- escrowDispute, whole, each with its own approved flag. NULL while empty.
  success_signature           JSONB,
  success_signature_approved  BOOLEAN NOT NULL DEFAULT false,
  cancel_signature            JSONB,
  cancel_signature_approved   BOOLEAN NOT NULL DEFAULT false,
  dispute_signature           JSONB,
  dispute_signature_approved  BOOLEAN NOT NULL DEFAULT false,

  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE TRIGGER escrow_transfers_set_updated_at
  BEFORE UPDATE ON escrow_transfers
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE  escrow_transfers                            IS 'Escrow transfers waiting for the seller''s success, the buyer''s cancel or an arbitrated verdict. One per seller at a time. Stand-alone; no foreign keys.';
COMMENT ON COLUMN escrow_transfers.transaction_id             IS 'SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN escrow_transfers.account_id                 IS 'The seller, who sends the anos. SHA-256 digest, 32 raw bytes. One outstanding transaction per account.';
COMMENT ON COLUMN escrow_transfers.account_id_to              IS 'The buyer, who pays off-chain. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN escrow_transfers.og_transaction             IS 'The transaction object exactly as submitted, as JSON.';
COMMENT ON COLUMN escrow_transfers.approved                   IS 'true once every validator accepted the transaction. Default false.';
COMMENT ON COLUMN escrow_transfers.success_signature          IS 'The seller''s escrowSuccess, { payload, signatures } as received. NULL while none.';
COMMENT ON COLUMN escrow_transfers.success_signature_approved IS 'true once every validator accepted the success signature; the transfer is then ready to write. Default false.';
COMMENT ON COLUMN escrow_transfers.cancel_signature           IS 'The buyer''s escrowCancel, { payload, signatures } as received. NULL while none.';
COMMENT ON COLUMN escrow_transfers.cancel_signature_approved  IS 'true once every validator accepted the cancel signature; the row then moves to logs. Default false.';
COMMENT ON COLUMN escrow_transfers.dispute_signature          IS 'The seller''s or the buyer''s escrowDispute, { payload, signatures } as received. NULL while none.';
COMMENT ON COLUMN escrow_transfers.dispute_signature_approved IS 'true once every validator accepted the dispute; from then on only verdicts move the escrow. Default false.';
COMMENT ON COLUMN escrow_transfers.created_at                 IS 'When the row was inserted. Set by default, never changed.';
COMMENT ON COLUMN escrow_transfers.updated_at                 IS 'When the row last changed. Maintained by the escrow_transfers_set_updated_at trigger.';


-- ---------------------------------------------------------------------------
-- escrow_arbitrations: one row per arbitrator per disputed escrow, holding
-- the arbitrator's signed escrowVerdict whole. An arbitrator is an account
-- with attestor stake. The first verdict to have two approved rows decides
-- the escrow: success makes it ready to write, cancel moves it to archives.
-- The rows follow the escrow into logs or archives (src/records/).
-- Stand-alone table: no foreign keys.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS escrow_arbitrations (
  -- The disputed escrow's transaction id. SHA-256 digest, 32 raw bytes.
  transaction_id         BYTEA   NOT NULL
                                 CHECK (octet_length(transaction_id) = 32),

  -- The arbitrator's account. One verdict per arbitrator per escrow.
  arbitrator_account_id  BYTEA   NOT NULL
                                 CHECK (octet_length(arbitrator_account_id) = 32),

  -- What the arbitrator decided.
  verdict                TEXT    NOT NULL CHECK (verdict IN ('success', 'cancel')),

  -- The escrowVerdict object exactly as received, stored whole.
  signature              JSONB   NOT NULL,

  -- true once every validator has accepted the verdict. Starts out false.
  approved               BOOLEAN NOT NULL DEFAULT false,

  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY (transaction_id, arbitrator_account_id)
);

CREATE OR REPLACE TRIGGER escrow_arbitrations_set_updated_at
  BEFORE UPDATE ON escrow_arbitrations
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE  escrow_arbitrations                       IS 'One row per arbitrator per disputed escrow. Two approved rows with the same verdict decide it. Stand-alone; no foreign keys.';
COMMENT ON COLUMN escrow_arbitrations.transaction_id        IS 'The disputed escrow''s transaction id. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN escrow_arbitrations.arbitrator_account_id IS 'The arbitrator''s account. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN escrow_arbitrations.verdict               IS 'success or cancel.';
COMMENT ON COLUMN escrow_arbitrations.signature             IS 'The escrowVerdict object exactly as received, as JSON.';
COMMENT ON COLUMN escrow_arbitrations.approved              IS 'true once every validator accepted the verdict. Default false.';
COMMENT ON COLUMN escrow_arbitrations.created_at            IS 'When the row was inserted. Set by default, never changed.';
COMMENT ON COLUMN escrow_arbitrations.updated_at            IS 'When the row last changed. Maintained by the escrow_arbitrations_set_updated_at trigger.';


-- ---------------------------------------------------------------------------
-- fund_proposals: pending's twin for fund proposals (fundProposal), a
-- guardian's list of payments from the fund. account_id is always the fund's
-- id, so the UNIQUE means one open proposal at a time. The proposal is open
-- for guardian votes (guardian_votes) until vote_closes_at, its createdAt
-- plus GUARDIAN_VOTE_MINUTES; a leader round after that tallies the votes
-- and writes it, moving the row and its votes to archives, or archives it
-- unwritten when the vote failed. proposer_weight is the proposer's votes
-- when the proposal was stored: the proposer's own vote for is counted from
-- it, so the proposer has no guardian_votes row.
-- Stand-alone table: no foreign keys.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS fund_proposals (
  -- Identifies the proposal. SHA-256 digest, 32 raw bytes.
  transaction_id   BYTEA   PRIMARY KEY
                           CHECK (octet_length(transaction_id) = 32),

  -- Always the fund's account id; UNIQUE, so one open proposal at a time.
  account_id       BYTEA   NOT NULL UNIQUE
                           CHECK (octet_length(account_id) = 32),

  -- The proposal object exactly as submitted, stored whole.
  og_transaction   JSONB   NOT NULL,

  -- true once every validator has accepted the proposal. Starts out false.
  approved         BOOLEAN NOT NULL DEFAULT false,

  -- When voting ends: createdAt plus GUARDIAN_VOTE_MINUTES.
  vote_closes_at   TIMESTAMPTZ NOT NULL,

  -- The proposer's votes when the proposal was stored; counted as for.
  proposer_weight  INTEGER NOT NULL CHECK (proposer_weight >= 1),

  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE TRIGGER fund_proposals_set_updated_at
  BEFORE UPDATE ON fund_proposals
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE  fund_proposals                 IS 'Fund proposals open for guardian votes. One at a time. Stand-alone; no foreign keys.';
COMMENT ON COLUMN fund_proposals.transaction_id  IS 'SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN fund_proposals.account_id      IS 'Always the fund''s account id. SHA-256 digest, 32 raw bytes. One open proposal at a time.';
COMMENT ON COLUMN fund_proposals.og_transaction  IS 'The proposal object exactly as submitted, as JSON.';
COMMENT ON COLUMN fund_proposals.approved        IS 'true once every validator accepted the proposal. Default false.';
COMMENT ON COLUMN fund_proposals.vote_closes_at  IS 'When voting ends: the proposal''s createdAt plus GUARDIAN_VOTE_MINUTES. Absolute instant.';
COMMENT ON COLUMN fund_proposals.proposer_weight IS 'The proposer''s votes when the proposal was stored, counted as a vote for.';
COMMENT ON COLUMN fund_proposals.created_at      IS 'When the row was inserted. Set by default, never changed.';
COMMENT ON COLUMN fund_proposals.updated_at      IS 'When the row last changed. Maintained by the fund_proposals_set_updated_at trigger.';


-- ---------------------------------------------------------------------------
-- guardian_votes: one row per guardian per fund proposal, holding the
-- guardian's signed guardianVote whole. weight is the guardian's votes at
-- the moment they voted (floor of guardian_stake over GUARDIAN_VOTE_ANOS),
-- kept for the record and used in the tally. The rows follow the proposal
-- into archives (src/records/).
-- Stand-alone table: no foreign keys.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS guardian_votes (
  -- The proposal's transaction id. SHA-256 digest, 32 raw bytes.
  transaction_id       BYTEA   NOT NULL
                               CHECK (octet_length(transaction_id) = 32),

  -- The guardian's account. One vote per guardian per proposal.
  guardian_account_id  BYTEA   NOT NULL
                               CHECK (octet_length(guardian_account_id) = 32),

  -- Which way the guardian voted.
  vote                 TEXT    NOT NULL CHECK (vote IN ('for', 'against')),

  -- The guardian's votes when they voted.
  weight               INTEGER NOT NULL CHECK (weight >= 1),

  -- The guardianVote object exactly as received, stored whole.
  signature            JSONB   NOT NULL,

  -- true once every validator has accepted the vote. Starts out false.
  approved             BOOLEAN NOT NULL DEFAULT false,

  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY (transaction_id, guardian_account_id)
);

CREATE OR REPLACE TRIGGER guardian_votes_set_updated_at
  BEFORE UPDATE ON guardian_votes
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE  guardian_votes                     IS 'One row per guardian per fund proposal. Stand-alone; no foreign keys.';
COMMENT ON COLUMN guardian_votes.transaction_id      IS 'The proposal''s transaction id. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN guardian_votes.guardian_account_id IS 'The guardian''s account. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN guardian_votes.vote                IS 'for or against.';
COMMENT ON COLUMN guardian_votes.weight              IS 'The guardian''s votes when they voted: floor of guardian_stake over GUARDIAN_VOTE_ANOS.';
COMMENT ON COLUMN guardian_votes.signature           IS 'The guardianVote object exactly as received, as JSON.';
COMMENT ON COLUMN guardian_votes.approved            IS 'true once every validator accepted the vote. Default false.';
COMMENT ON COLUMN guardian_votes.created_at          IS 'When the row was inserted. Set by default, never changed.';
COMMENT ON COLUMN guardian_votes.updated_at          IS 'When the row last changed. Maintained by the guardian_votes_set_updated_at trigger.';


-- ---------------------------------------------------------------------------
-- logs and archives: where rows go when they leave locked_transactions,
-- assisted_transfers, escrow_transfers or fund_proposals
-- (src/records/records.queries.js). The two tables have the same columns.
-- source is the table the row left, outcome why (written, userCancelled,
-- receiverCancelled, arbitratedSuccess, arbitratedCancel or voteFailed),
-- record the whole row as JSON plus its child rows: { row },
-- { row, arbitrations } or { row, votes }. Each move is one database
-- transaction: the insert here, then the deletes there. Every validator
-- does every move for itself, at the same logical moment, so the copies
-- stay identical. Logs may be purged after a time:
--
--   DELETE FROM logs WHERE created_at < now() - interval '1 month';
--
-- Archives are kept. Rows here never change, so there is no updated_at and no
-- trigger. A written row of pending or locked_transactions is not logged: the
-- chain holds everything it had. A cancelled locked transfer is: its row
-- moves to logs, outcome userCancelled (2026-11-11).
-- Stand-alone tables: no foreign keys.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS logs (
  -- The transaction the row was about. SHA-256 digest, 32 raw bytes.
  transaction_id  BYTEA   PRIMARY KEY
                          CHECK (octet_length(transaction_id) = 32),

  -- The holding table the row left.
  source          TEXT    NOT NULL,

  -- Why it left.
  outcome         TEXT    NOT NULL,

  -- The row's account_id: the sender, or the fund.
  account_id      BYTEA   NOT NULL
                          CHECK (octet_length(account_id) = 32),

  -- The row and its child rows, as JSON.
  record          JSONB   NOT NULL,

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE  logs                IS 'Rows that left locked_transactions, assisted_transfers or escrow_transfers for an everyday reason. May be purged after a time. Stand-alone; no foreign keys.';
COMMENT ON COLUMN logs.transaction_id IS 'SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN logs.source         IS 'The holding table the row left.';
COMMENT ON COLUMN logs.outcome        IS 'Why the row left: written, userCancelled or receiverCancelled.';
COMMENT ON COLUMN logs.account_id     IS 'The row''s account_id. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN logs.record         IS 'The whole row as JSON, with its child rows: { row }, { row, arbitrations } or { row, votes }.';
COMMENT ON COLUMN logs.created_at     IS 'When the row was moved here. Set by default, never changed.';

CREATE TABLE IF NOT EXISTS archives (
  -- The transaction the row was about. SHA-256 digest, 32 raw bytes.
  transaction_id  BYTEA   PRIMARY KEY
                          CHECK (octet_length(transaction_id) = 32),

  -- The holding table the row left.
  source          TEXT    NOT NULL,

  -- Why it left.
  outcome         TEXT    NOT NULL,

  -- The row's account_id: the seller, or the fund.
  account_id      BYTEA   NOT NULL
                          CHECK (octet_length(account_id) = 32),

  -- The row and its child rows, as JSON.
  record          JSONB   NOT NULL,

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE  archives                IS 'Rows that left escrow_transfers after a dispute or fund_proposals. Never purged. Stand-alone; no foreign keys.';
COMMENT ON COLUMN archives.transaction_id IS 'SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN archives.source         IS 'The holding table the row left.';
COMMENT ON COLUMN archives.outcome        IS 'Why the row left: written, arbitratedSuccess, arbitratedCancel or voteFailed.';
COMMENT ON COLUMN archives.account_id     IS 'The row''s account_id. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN archives.record         IS 'The whole row as JSON, with its child rows: { row, arbitrations } or { row, votes }.';
COMMENT ON COLUMN archives.created_at     IS 'When the row was moved here. Set by default, never changed.';


-- ---------------------------------------------------------------------------
-- validators: the registry of validators, including this one. Every
-- validator's database holds the same rows (seeded from db/validators.sql).
--
-- Used in two directions: to find who to send receipts to (active rows other
-- than our own id, queried fresh each time so a change takes effect without a
-- restart), and to verify a received message by looking up the sender's id
-- here and using these keys, never keys carried inside the message.
--
-- Rows are never deleted. A validator that leaves is set active = false, so
-- the signatures it made while active can still be verified later.
--
-- active is membership, from the registry file. ignored is "not counted
-- right now": a validator that does not answer is voted out of the count
-- and voted back in when it returns, and only the proof of such a vote
-- changes the flag (src/votes/). A validator is counted when it is active
-- and not ignored (src/validators/validators.queries.js). A row that enters
-- membership while the table already has rows starts ignored, until its
-- include vote; the rows of the first apply into an empty table start
-- counted (src/validators/registry.queries.js).
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS validators (
  -- Small integer chosen when the validator joins. Matches VALIDATOR_ID in
  -- that validator's env file.
  id                      INTEGER PRIMARY KEY,

  -- Key that verifies this validator's signatures: a compressed P-256 point,
  -- the same format as the account keys. Validators have no post-quantum key.
  public_key              BYTEA   NOT NULL
                                  CHECK (octet_length(public_key) = 33),

  -- Where to reach it: scheme, host and port, no trailing slash.
  url                     TEXT    NOT NULL,

  -- false once the validator has been removed.
  active                  BOOLEAN NOT NULL DEFAULT true,

  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- true when this validator is the leader.
  is_leader               BOOLEAN NOT NULL DEFAULT false,

  -- true while the network does not count this validator: set and cleared
  -- by the proof of an ignore or include vote, never by hand. The last
  -- column because it was added once the table was in use (ALTER TABLE ADD
  -- COLUMN appends), so a database built from this file matches one that
  -- was altered.
  ignored                 BOOLEAN NOT NULL DEFAULT false
);

-- The one alter of this file: a database built before the column existed
-- gets it here, and a database that has it is left alone.
ALTER TABLE validators ADD COLUMN IF NOT EXISTS ignored BOOLEAN NOT NULL DEFAULT false;

CREATE OR REPLACE TRIGGER validators_set_updated_at
  BEFORE UPDATE ON validators
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE  validators                         IS 'Registry of validators, this one included. Same rows in every validator''s database.';
COMMENT ON COLUMN validators.id                      IS 'Validator id, matches VALIDATOR_ID in its env file.';
COMMENT ON COLUMN validators.public_key              IS 'P-256 public key, 33-byte compressed point.';
COMMENT ON COLUMN validators.url                     IS 'Base URL to reach the validator: scheme, host and port, no trailing slash.';
COMMENT ON COLUMN validators.active                  IS 'false once removed. Rows are never deleted.';
COMMENT ON COLUMN validators.created_at              IS 'When the row was inserted. Set by default, never changed.';
COMMENT ON COLUMN validators.updated_at              IS 'When the row last changed. Maintained by the validators_set_updated_at trigger.';
COMMENT ON COLUMN validators.is_leader               IS 'true when this validator is the leader. Default false.';
COMMENT ON COLUMN validators.ignored                 IS 'true while the network does not count this validator; changed only by the proof of an ignore or include vote. Default false.';


-- ---------------------------------------------------------------------------
-- nonces: the replay cache of signed requests at the account level
-- (src/auth/require-account.js), the keyholder's table as it is. An account
-- signing a read (/get-account, /list-transactions) sends a fresh nonce; a
-- second request with the same nonce is 401 replay. Rows are deleted as
-- they expire by the insert that adds a new one. Added after the other
-- tables were in use, so db:setup adds it to an existing database.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS nonces (
  nonce      BYTEA       PRIMARY KEY CHECK (octet_length(nonce) BETWEEN 16 AND 32),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS nonces_expires_at_idx ON nonces (expires_at);

COMMENT ON TABLE  nonces            IS 'The replay cache of signed account-level requests. A duplicate nonce is 401 replay. Expired rows are swept by the next insert.';
COMMENT ON COLUMN nonces.nonce      IS 'The request''s nonce, 16 to 32 raw bytes, never reused.';
COMMENT ON COLUMN nonces.expires_at IS 'now plus twice TIMESTAMP_WINDOW_SECONDS at insert, past which the timestamp check refuses the request anyway.';


-- ---------------------------------------------------------------------------
-- ignore_votes: the votes that change who is counted (src/votes/). A vote
-- names validators and goes one of two ways: ignore (they gave no answer,
-- fail the health check, or pass it and said no to a transaction or a
-- follow-up) or include (a joiner is back). Every validator stores a
-- passed vote when
-- it applies the proof, which is what sets or clears validators.ignored;
-- the starter also stores a vote it started and lost, with the receipts it
-- got. record holds the signed request and every receipt kept, so the
-- change of the count can be checked later; a leader reads the receipts'
-- reasons before it takes a validator back (src/votes/coming-back.js).
-- Rows are never deleted. Added
-- after the other tables were in use (2026-11-07), so db:setup adds it to
-- an existing database.
-- Stand-alone table: no foreign keys.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ignore_votes (
  -- The vote's id: the SHA-256 of the canonical request payload without it.
  vote_id        BYTEA        PRIMARY KEY
                              CHECK (octet_length(vote_id) = 32),

  -- Which way: ignore or include.
  action         TEXT         NOT NULL,

  -- The validators named.
  validator_ids  INTEGER[]    NOT NULL,

  -- Who started it: the leader, or, when the leader itself is named, the
  -- validator that starts such a vote (src/votes/votes.messages.js
  -- findStarterAfterLeader).
  started_by     INTEGER      NOT NULL,

  -- passed or failed.
  outcome        TEXT         NOT NULL,

  -- { request, receipts }: the signed request and every receipt kept.
  record         JSONB        NOT NULL,

  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);

COMMENT ON TABLE  ignore_votes               IS 'The votes that change who is counted: a passed vote on every validator that applied it, a failed one on its starter. Rows are never deleted. Stand-alone; no foreign keys.';
COMMENT ON COLUMN ignore_votes.vote_id       IS 'The SHA-256 of the canonical request payload without voteId, 32 raw bytes.';
COMMENT ON COLUMN ignore_votes.action        IS 'ignore or include.';
COMMENT ON COLUMN ignore_votes.validator_ids IS 'The validators named, ascending.';
COMMENT ON COLUMN ignore_votes.started_by    IS 'The starter: the leader, or, when the leader is named, the first counted validator after it that the vote does not name.';
COMMENT ON COLUMN ignore_votes.outcome       IS 'passed or failed.';
COMMENT ON COLUMN ignore_votes.record        IS '{ request, receipts }: the signed request and every receipt kept, as JSON.';
COMMENT ON COLUMN ignore_votes.created_at    IS 'When the row was inserted. Set by default, never changed.';


-- ---------------------------------------------------------------------------
-- masterpod_reports: the waiting transfers this validator has told the
-- masterpod about (docs/schemas.md section 34). A guarded, a vault or an
-- assisted transfer, or a break-glass move, waits in locked_transactions or
-- assisted_transfers; once it is approved and settled, the report job
-- (src/masterpod/masterpod-reports.js) sends it to the masterpod, which
-- tells the account's owner. A row here says the masterpod has answered
-- for that transfer, so it is not sent again. A row is never changed or
-- deleted; it stays after its transfer is written or cancelled.
-- Stand-alone table: no foreign keys.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS masterpod_reports (
  -- The reported transfer. SHA-256 digest, 32 raw bytes.
  transaction_id  BYTEA        PRIMARY KEY
                               CHECK (octet_length(transaction_id) = 32),

  -- When the masterpod answered for it.
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now()
);

COMMENT ON TABLE  masterpod_reports                IS 'The waiting transfers this validator has told the masterpod about: one row per transfer, written when the masterpod answered for it. Rows are never changed or deleted.';
COMMENT ON COLUMN masterpod_reports.transaction_id IS 'The reported transfer. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN masterpod_reports.created_at     IS 'When the masterpod answered for it. Set by default, never changed.';


-- ---------------------------------------------------------------------------
-- daddy: every write to the five holding tables (pending,
-- locked_transactions, assisted_transfers, escrow_transfers, fund_proposals)
-- and their two child tables (escrow_arbitrations, guardian_votes), one line
-- a write, in the order this validator made them. Append-only: a line is
-- never changed and never deleted.
--
-- The seven tables are derived from it. The program inserts a line
-- (src/daddy/daddy.queries.js), and the trigger below makes the line's
-- change in its table inside the same statement, as the balances are
-- derived from the garlic chain above. No statement of the program inserts
-- into, updates or deletes from one of the seven tables itself: a change
-- made past this table would be missing from the lines.
--
-- kind says what a line does, table_name where, transaction_id to which
-- row, and body carries what the write needs:
--
--   stored             a transaction's row is inserted. body: accountId
--                      (hex), ogTransaction, and the table's own columns
--                      where it has them: futureDate, accountIdTo,
--                      voteClosesAt, proposerWeight.
--   approved           the row's approved flag turns true.
--   approvalTakenBack  the row's approved flag turns false again.
--   followUpStored     a follow-up is stored. In a slot of the row: body
--                      holds slot and object. As a child row (table_name is
--                      the child table): arbitratorAccountId (hex), verdict
--                      and signature, or guardianAccountId (hex), vote,
--                      weight and signature.
--   followUpApproved   that follow-up's approved flag turns true. body:
--                      slot, or the signer's account id as above.
--   left               the row is deleted, with its child rows. body: why,
--                      and at, the moment of what took the row out, by that
--                      thing's own date, absent when it has none. With
--                      keepRow true the trigger adds the row as it was
--                      under row, and its child rows under children: the
--                      tables check reads a row back from there
--                      (src/daddy/tables-check.js). With a child table as
--                      table_name, the child rows of that transaction are
--                      deleted alone.
--   copied             a row taken from another validator is inserted
--                      with every column as received, and its child rows:
--                      from the leader at a join, or from a validator
--                      that shows the network's hash at a catch up of the
--                      tables (src/daddy/tables-catch-up.js). body: row,
--                      children.
--   carriedOver        a row that was in its table before the table had
--                      lines. The trigger changes nothing for it. body:
--                      row, children.
--
-- A line whose write changes no row is not kept: the trigger answers NULL,
-- the insert reports no row, and that is how the program learns that a flag
-- was set already, a slot was taken or a row is not there. A unique
-- violation of the derived table reaches the program as the database raised
-- it, with the constraint's name.
--
-- line numbers the lines in the order of this validator's own writes, with
-- a gap where a line was not kept. The order differs from validator to
-- validator, and nothing compares it: the tables check goes by the dates
-- inside the transactions and the follow-ups.
--
-- A validator whose code appends lines to a database without the trigger
-- would write nothing to its seven tables. So the server looks for the
-- trigger at its start (src/server.js) and does not start without it.
-- Running this file again (scripts/setup-db.sh) puts the function below in
-- the old one's place.
-- Stand-alone table: no foreign keys.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS daddy (
  -- The line's number, counting up in the order of this validator's writes.
  line            BIGINT       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

  -- When this validator appended the line, by its own clock.
  appended_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),

  -- What the line does: one of the eight kinds above. The trigger refuses
  -- any other, so the column carries no CHECK of its own.
  kind            TEXT         NOT NULL,

  -- The table the line writes to: one of the seven. The trigger refuses any
  -- other.
  table_name      TEXT         NOT NULL,

  -- The transaction the line is about. SHA-256 digest, 32 raw bytes.
  transaction_id  BYTEA        NOT NULL
                               CHECK (octet_length(transaction_id) = 32),

  -- What the write needs, by kind.
  body            JSONB        NOT NULL DEFAULT '{}'::jsonb
);

-- The lines of one transaction, in their order: the look at a row's newest
-- line when rows are carried over (src/daddy/daddy.queries.js).
CREATE INDEX IF NOT EXISTS daddy_transaction_idx
  ON daddy (transaction_id, line);

-- The rows that left and were kept, by the moment of what took them out:
-- the tables check reads the ones whose moment lies after its cut. A
-- partial index: it holds those lines alone.
CREATE INDEX IF NOT EXISTS daddy_left_at_idx
  ON daddy ((body->>'at'))
  WHERE kind = 'left' AND body ? 'row';

COMMENT ON TABLE  daddy                IS 'Every write to the five holding tables and their two child tables, one line a write. Append-only. The seven tables are derived from it by the daddy_apply_line trigger. Stand-alone; no foreign keys.';
COMMENT ON COLUMN daddy.line           IS 'The line''s number, counting up in the order of this validator''s own writes. Differs from validator to validator.';
COMMENT ON COLUMN daddy.appended_at    IS 'When this validator appended the line, by its own clock. Set by default, never changed.';
COMMENT ON COLUMN daddy.kind           IS 'What the line does: stored, approved, approvalTakenBack, followUpStored, followUpApproved, left, copied or carriedOver.';
COMMENT ON COLUMN daddy.table_name     IS 'The table the line writes to: one of the five holding tables or their two child tables.';
COMMENT ON COLUMN daddy.transaction_id IS 'The transaction the line is about. SHA-256 digest, 32 raw bytes.';
COMMENT ON COLUMN daddy.body           IS 'What the write needs, by kind, as JSON. A left line that kept its row holds it under row, as to_jsonb wrote it.';


-- ---------------------------------------------------------------------------
-- A line of daddy stays as it was appended: every UPDATE, DELETE and
-- TRUNCATE is refused. Without it a changed or missing line could never be
-- told from a write that did not happen.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION refuse_daddy_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'daddy is append-only: a line is never changed or deleted';
END;
$$;

CREATE OR REPLACE TRIGGER daddy_refuse_change
  BEFORE UPDATE OR DELETE ON daddy
  FOR EACH ROW
  EXECUTE FUNCTION refuse_daddy_change();

CREATE OR REPLACE TRIGGER daddy_refuse_truncate
  BEFORE TRUNCATE ON daddy
  FOR EACH STATEMENT
  EXECUTE FUNCTION refuse_daddy_change();


-- ---------------------------------------------------------------------------
-- Deriving the seven tables: each line that is appended to daddy makes its
-- change in its table here, before the line itself is stored, so the line
-- and the change commit together or not at all. The statements are the ones
-- the program ran on the tables before the lines, each with the same
-- condition, so the program gets the answer it always got: a line that
-- changed no row is answered NULL and is not kept.
--
-- A table name or a slot name goes into a statement only after it was held
-- against the names below, and then through format's %I.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION apply_daddy_line()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  holding  boolean;  -- table_name is one of the five holding tables
  child    text;     -- the child table whose rows ride with table_name's rows
  signer   text;     -- that child table's signer column, which orders its rows
  slot     text;
  held     jsonb;
  kids     jsonb;
  kid      jsonb;
  changed  integer;
BEGIN
  holding := coalesce(NEW.table_name IN ('pending', 'locked_transactions', 'assisted_transfers',
                                         'escrow_transfers', 'fund_proposals'), false);
  IF NOT holding AND NEW.table_name IS DISTINCT FROM 'escrow_arbitrations'
                 AND NEW.table_name IS DISTINCT FROM 'guardian_votes' THEN
    RAISE EXCEPTION 'daddy: % is not one of the seven tables', NEW.table_name;
  END IF;
  IF NEW.table_name = 'escrow_transfers' THEN
    child := 'escrow_arbitrations';
    signer := 'arbitrator_account_id';
  ELSIF NEW.table_name = 'fund_proposals' THEN
    child := 'guardian_votes';
    signer := 'guardian_account_id';
  END IF;

  -- stored: the transaction's row, with the table's own columns.
  IF NEW.kind = 'stored' AND holding THEN
    IF NEW.table_name = 'pending' THEN
      INSERT INTO pending (transaction_id, account_id, og_transaction)
      VALUES (NEW.transaction_id, decode(NEW.body->>'accountId', 'hex'), NEW.body->'ogTransaction');
    ELSIF NEW.table_name = 'locked_transactions' THEN
      INSERT INTO locked_transactions (transaction_id, account_id, future_date, og_transaction)
      VALUES (NEW.transaction_id, decode(NEW.body->>'accountId', 'hex'),
              (NEW.body->>'futureDate')::timestamptz, NEW.body->'ogTransaction');
    ELSIF NEW.table_name = 'assisted_transfers' THEN
      INSERT INTO assisted_transfers (transaction_id, account_id, og_transaction, future_date)
      VALUES (NEW.transaction_id, decode(NEW.body->>'accountId', 'hex'), NEW.body->'ogTransaction',
              (NEW.body->>'futureDate')::timestamptz);
    ELSIF NEW.table_name = 'escrow_transfers' THEN
      INSERT INTO escrow_transfers (transaction_id, account_id, account_id_to, og_transaction)
      VALUES (NEW.transaction_id, decode(NEW.body->>'accountId', 'hex'),
              decode(NEW.body->>'accountIdTo', 'hex'), NEW.body->'ogTransaction');
    ELSE
      INSERT INTO fund_proposals (transaction_id, account_id, og_transaction, vote_closes_at, proposer_weight)
      VALUES (NEW.transaction_id, decode(NEW.body->>'accountId', 'hex'), NEW.body->'ogTransaction',
              (NEW.body->>'voteClosesAt')::timestamptz, (NEW.body->>'proposerWeight')::integer);
    END IF;
    RETURN NEW;
  END IF;

  -- approved, and the approved mark taken back.
  IF NEW.kind = 'approved' AND holding THEN
    EXECUTE format('UPDATE %I SET approved = true WHERE transaction_id = $1 AND approved = false', NEW.table_name)
      USING NEW.transaction_id;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed = 0 THEN RETURN NULL; END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind = 'approvalTakenBack' AND holding THEN
    EXECUTE format('UPDATE %I SET approved = false WHERE transaction_id = $1 AND approved', NEW.table_name)
      USING NEW.transaction_id;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed = 0 THEN RETURN NULL; END IF;
    RETURN NEW;
  END IF;

  -- A follow-up in a slot of the row: stored while the slot is empty,
  -- approved while it is filled and not approved yet.
  IF NEW.kind IN ('followUpStored', 'followUpApproved') AND holding THEN
    slot := NEW.body->>'slot';
    IF slot IS NULL OR NOT (
         (NEW.table_name = 'locked_transactions' AND slot = 'cancellation')
      OR (NEW.table_name = 'assisted_transfers' AND slot IN ('attestation_1', 'attestation_2', 'cancellation'))
      OR (NEW.table_name = 'escrow_transfers' AND slot IN ('success_signature', 'cancel_signature', 'dispute_signature'))
    ) THEN
      RAISE EXCEPTION 'daddy: % has no slot %', NEW.table_name, slot;
    END IF;
    IF NEW.kind = 'followUpStored' THEN
      IF NEW.body->'object' IS NULL OR jsonb_typeof(NEW.body->'object') <> 'object' THEN
        RAISE EXCEPTION 'daddy: a followUpStored line for a slot needs body.object';
      END IF;
      EXECUTE format('UPDATE %I SET %I = $2 WHERE transaction_id = $1 AND %I IS NULL', NEW.table_name, slot, slot)
        USING NEW.transaction_id, NEW.body->'object';
    ELSE
      EXECUTE format('UPDATE %I SET %I = true WHERE transaction_id = $1 AND %I IS NOT NULL AND %I = false',
                     NEW.table_name, slot || '_approved', slot, slot || '_approved')
        USING NEW.transaction_id;
    END IF;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed = 0 THEN RETURN NULL; END IF;
    RETURN NEW;
  END IF;

  -- A follow-up that is a child row: an arbitrator's verdict, a guardian's vote.
  IF NEW.kind = 'followUpStored' AND NEW.table_name = 'escrow_arbitrations' THEN
    INSERT INTO escrow_arbitrations (transaction_id, arbitrator_account_id, verdict, signature)
    VALUES (NEW.transaction_id, decode(NEW.body->>'arbitratorAccountId', 'hex'),
            NEW.body->>'verdict', NEW.body->'signature')
    ON CONFLICT (transaction_id, arbitrator_account_id) DO NOTHING;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed = 0 THEN RETURN NULL; END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind = 'followUpApproved' AND NEW.table_name = 'escrow_arbitrations' THEN
    UPDATE escrow_arbitrations SET approved = true
     WHERE transaction_id = NEW.transaction_id
       AND arbitrator_account_id = decode(NEW.body->>'arbitratorAccountId', 'hex')
       AND approved = false;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed = 0 THEN RETURN NULL; END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind = 'followUpStored' AND NEW.table_name = 'guardian_votes' THEN
    INSERT INTO guardian_votes (transaction_id, guardian_account_id, vote, weight, signature)
    VALUES (NEW.transaction_id, decode(NEW.body->>'guardianAccountId', 'hex'),
            NEW.body->>'vote', (NEW.body->>'weight')::integer, NEW.body->'signature')
    ON CONFLICT (transaction_id, guardian_account_id) DO NOTHING;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed = 0 THEN RETURN NULL; END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind = 'followUpApproved' AND NEW.table_name = 'guardian_votes' THEN
    UPDATE guardian_votes SET approved = true
     WHERE transaction_id = NEW.transaction_id
       AND guardian_account_id = decode(NEW.body->>'guardianAccountId', 'hex')
       AND approved = false;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed = 0 THEN RETURN NULL; END IF;
    RETURN NEW;
  END IF;

  -- left: the row goes, and its child rows with it. The row as it was is
  -- read first, and stays in the line when the line asks for it.
  IF NEW.kind = 'left' AND holding THEN
    EXECUTE format('SELECT to_jsonb(t) FROM %I t WHERE t.transaction_id = $1', NEW.table_name)
      INTO held USING NEW.transaction_id;
    IF held IS NULL THEN RETURN NULL; END IF;
    IF child IS NOT NULL THEN
      EXECUTE format('SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.%I), ''[]''::jsonb) FROM %I c WHERE c.transaction_id = $1',
                     signer, child)
        INTO kids USING NEW.transaction_id;
      EXECUTE format('DELETE FROM %I WHERE transaction_id = $1', child) USING NEW.transaction_id;
    END IF;
    EXECUTE format('DELETE FROM %I WHERE transaction_id = $1', NEW.table_name) USING NEW.transaction_id;
    IF coalesce((NEW.body->>'keepRow')::boolean, false) THEN
      NEW.body := NEW.body || jsonb_build_object('row', held);
      IF kids IS NOT NULL THEN
        NEW.body := NEW.body || jsonb_build_object('children', kids);
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- left on a child table: the child rows of that transaction alone.
  IF NEW.kind = 'left' THEN
    EXECUTE format('DELETE FROM %I WHERE transaction_id = $1', NEW.table_name) USING NEW.transaction_id;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed = 0 THEN RETURN NULL; END IF;
    RETURN NEW;
  END IF;

  -- copied: the row with every column as it came, then its child rows.
  IF NEW.kind = 'copied' AND holding THEN
    IF decode(substr(NEW.body->'row'->>'transaction_id', 3), 'hex') IS DISTINCT FROM NEW.transaction_id THEN
      RAISE EXCEPTION 'daddy: a copied line whose row is not its transaction''s';
    END IF;
    EXECUTE format('INSERT INTO %I SELECT * FROM jsonb_populate_record(NULL::%I, $1)', NEW.table_name, NEW.table_name)
      USING NEW.body->'row';
    IF child IS NOT NULL THEN
      FOR kid IN SELECT * FROM jsonb_array_elements(coalesce(NEW.body->'children', '[]'::jsonb)) LOOP
        EXECUTE format('INSERT INTO %I SELECT * FROM jsonb_populate_record(NULL::%I, $1)', child, child)
          USING kid;
      END LOOP;
    END IF;
    RETURN NEW;
  END IF;

  -- carriedOver: the row is in its table already.
  IF NEW.kind = 'carriedOver' AND holding THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'daddy: no % line for %', NEW.kind, NEW.table_name;
END;
$$;

CREATE OR REPLACE TRIGGER daddy_apply_line
  BEFORE INSERT ON daddy
  FOR EACH ROW
  EXECUTE FUNCTION apply_daddy_line();
