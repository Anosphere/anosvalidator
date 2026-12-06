# anossoftware

The validator: an Express 5 server on PostgreSQL that writes the ledger. One running process is one validator. It takes a signed transaction from a wallet, checks the signatures against the keys that it stored for the account, has every other counted validator do the same, and writes the transaction to the garlic chain in a round that one validator leads.

Built to run on a Google Compute Engine VM alongside a local PostgreSQL instance on the same machine; locally, five validators run on one machine against five databases in one PostgreSQL.

What is where, folder by folder, is the list "Where things are" below.

## Requirements

- Node.js 24, in a release that has ML-DSA-87 built in: the check of an account's signature needs it (`src/crypto/signatures.js`); `scripts/bootstrap-worker.sh` installs Node 24 from NodeSource on the worker
- PostgreSQL 17 or newer, running locally

## Getting started

On the VM, as the user `anos`, in `/opt/anos/anossoftware`; the operator
guide, `guides/operator-guide.md`, kept beside the repos in the testnet folder, is
the whole install, both servers, in the order of the visit:

```bash
npm ci
npm run make-keys -- --id <N>            # validator.key (mode 0600) and .env; prints the public key
sudo -u postgres sh scripts/setup-db.sh  # role, database, tables
npm start                                # loads network/testnet.env, then .env
```

Between the keys and the start, the printed public key and the doorman's
address go into row `<N>` of `network/testnet.registry.json`, committed and
pulled: a validator whose own row is missing refuses to start. Then
`curl http://127.0.0.1:3000/health` on the VM.

## Scripts

How a script works, what it refuses and how it ends is told in the comment at the top of its file in `scripts/`.

| Command | What it does |
| --- | --- |
| `npm start` | Runs this validator; it loads `network/testnet.env`, then `.env`. |
| `npm run dev` | The same, and starts again when a file changes. |
| `npm run make-keys -- --id <N>` | Once, on the VM: makes the validator's key file and `.env`, and prints the public key. It refuses to run when either file exists. |
| `npm run show-key` | Prints the public key that the key file gives, and starts nothing. |
| `npm run db:setup` | Makes the role, the database and its schema; it can be run again on a database that is in use. On the VM: `sudo -u postgres sh scripts/setup-db.sh`. |
| `npm run db:reset` | Drops that database and sets it up again: everything in it is lost. |

## Running

One VM is one validator: one process, started by `npm start` or by the
systemd unit `deploy/anos-validator.service`, which runs the same command
as the user `anos` in `/opt/anos/anossoftware` and restarts it five seconds
after a failure. The boot log, in order:

```
Validator <id>, public key <66 hex>
Connected to PostgreSQL 17.x at 127.0.0.1:5432/anos
Carried <n> held rows over into the daddy table   (only at the first start with the daddy table, when rows waited)
Genesis accounts written                 (or: Genesis accounts in place)
Registry <16 hex>, <n> active
Break version 1 from <the moment of BREAK_VERSION_FROM>; this validator shows <0 or 1> now
Validator <id> listening on http://localhost:3000
no validator answers yet                 (every ten seconds while nobody answers)
network tail: position <P>, <k> of <n> agree, leader <L>
leading at position <P>                  (or: counted at position <P>)
```

After listening the validator asks to join (section "Ignoring and
joining"): it reads the other validators' health until a majority agrees
on a chain tail, takes the majority's leader, catches up to that tail when
it is behind, and is counted, as the leader (`leading at position P`) or
through the leader (`counted at position P`, after `join: counted`, or
after `join: catchUp`, `join: voting`, `join: included`, the held rows and
ready when it was not counted). Until then it serves but answers 503
`not counted yet` to every POST except a proof of an include vote naming
it and the chain chunk read.

A configuration error stops the process with a message naming the
variable, the key file or the registry row; under systemd it is retried
every five seconds, and `journalctl -fu anos-validator` shows the reason
each time.

The start also tries the two statements that open every write of links
(`prepareChainWrite` in `src/garlic-chain/garlic-chain.queries.js`: a lock
that only another writer of links waits for, and the position counter set
to the chain's end), right after it has connected, in a transaction that is
rolled back. It prints nothing when they run. A database user that may not
run them stops the process with `Chain write check failed: <message>`.

The start also reads the balance trigger of the database, right after that
check. The trigger moves the anos of the link types on its list (the part
"Tables"), and a link of a type that is not on the list is written and
moves nothing. The read prints nothing when the list names
`paymentToFund`. A database whose trigger does not name it yet, because
the database line of the pull has not run there, stops the process with
one line:

```
Balance trigger check failed: the balance trigger of this database does not name paymentToFund yet; run the database line of the pull, and the validator starts by itself: sudo -u postgres sh /opt/anos/anossoftware/scripts/setup-db.sh
```

Under systemd the start is tried again every five seconds, so the
validator comes up by itself once that line has run.

The start then looks for the trigger of the daddy table in the same way
(`Daddy trigger check failed: ...`), and gives every row that waited before
the daddy table a line there: `Carried N held rows over into the daddy table`.

A stop (SIGTERM or SIGINT) waits for a round, a vote or a join that this
validator leads, at most 30 seconds, and starts none meanwhile. While it
waits the log says `a round, a vote or a join is under way; stopping when
it ends`. Then it stops: no new connections, the requests in flight
finish, the pool is closed.

Every validator knows every other one through the `validators` table in
its own database, filled from `network/testnet.registry.json` at boot and
read fresh on every call. How the file is applied, and what the registry
hash of the boot log and of `/health` is made of, is told at the top of
`src/validators/registry.service.js`. Public keys use the same format as
the web app's account keys, so the same verification code serves both.

## Who may call what

Every route is a `POST` with a JSON body, except `GET /` and `GET /health`. Each route's row in the part "Routes" names its level. While a validator does not count itself (the part "Ignoring and joining"), it answers `503 not counted yet` to every `POST` but `/proof-of-ignore-vote` and `/chain-links`.

| Level | Meaning |
| --- | --- |
| none | No signature of a caller. A submission from a wallet carries the signatures of the account that it is about, under the account signing rules below (a new account: of all eight keys that it brings); a public read carries none. |
| account | Signed by an account, in the envelope below: by its pair one or, when that does not verify, by its break-glass pair. |
| attestor | account, and the account holds attestor stake: the least stake for an attestor or more (the part "Settings"). |
| validator | A message signed with the sending validator's key, from a validator that this one counts. The key is the one in this validator's own table of validators, never one inside the message. |
| leader | validator, and the sender is the leader by this validator's own table. |
| member | A message signed with the key of any active validator of the registry, counted or not: a validator that catches up or joins sends these while it is still ignored. |

A submission, a transaction or a follow-up, is answered `202 { transactionId }` once it has passed this validator's checks and is stored here, whatever the other validators then said, and `400 { error }` with the reason otherwise. Failing the level account: `400 bad request shape`, `400 invalid accountId` or `400 invalid nonce`, and `401` for anything else wrong with the path, the time, the account, the signature or the nonce. Failing the level attestor: `403 not an attestor`. A message between validators that fails is `400 { error }` with the reason, `validator N is ignored` among them. A route that refuses logs `failed: <reason>`, but for one: a new account that the masterpod does not confirm is answered `400 bad request` and leaves no line. The `503 not counted yet` and the `404` of an unknown path leave no line either.

### The request envelope

A read at the level account is

```json
{
  "payload": {
    "accountId": "<hex 32 bytes>",
    "path":      "/get-account",
    "timestamp": "2026-10-25T18:00:00.000Z",
    "nonce":     "<hex 16 to 32 bytes>",
    "body":      {}
  },
  "signatures": { "ecdsa": "<hex 64>", "mldsa": "<hex 4627>" }
}
```

Both signatures are over the RFC 8785 canonical bytes of `payload`: `ecdsa`
by `key1` (64 bytes r||s over the SHA-256), `mldsa` by `postQuantumKey1`
(pure ML-DSA-87); or the same two by the break-glass pair, `breakGlassKey`
and `breakGlassPostQuantumKey`. The checks, in order, stopping at the first
failure:

1. the shape, every field a string and `body` an object: `400 bad request
   shape`;
2. `payload.path` is the route: `401 path mismatch`;
3. the timestamp within `TIMESTAMP_WINDOW_SECONDS` of now, either way: `401
   timestamp outside window`;
4. `accountId` decodes to 32 bytes (`400 invalid accountId`), has an
   `accounts` row (`401 unknown account`), and both signatures verify
   against its `public_key1` and `public_key_pq1` or, when they do not,
   against its `break_glass_pk` and `break_glass_pk_pq`, so a recovered
   person whose user keys died with the passkey reads the account with the
   seed the bankers delivered; neither pair verifying is `401 bad
   signature`;
5. the nonce is 16 to 32 bytes (`400 invalid nonce`) and new in `nonces`
   (`401 replay`); it is kept twice the window;
6. the handler gets the account id as `req.account` and `payload.body` as
   `req.body`.

## Routes

One row for each route: its path, its level, one sentence. A route is a `POST` unless its row says `GET`. The body, the checks in their order, the refusals and the answer are in the comment above the route's function and in the function: for a transaction the `verify...` and `receive...` functions of the folder's service file, for a follow-up the file of its kind, for a read `src/reads/reads.service.js`, for a message between validators its `receive...` function. The tables stand under the folder of `src/` that answers them.

A transaction is `{ payload, signatures }`, signed by the account's keys under the account signing rules below; a new account is signed by all eight keys that it brings, and they are checked against the keys in its own payload. A follow-up is a signed object of the same shape that attaches to a transaction that waits in a holding table: an attestation, a cancellation, a vote, an escrow signature or a verdict (`src/attachments/attachments.service.js`). Its date, `signedAt`, is held against this validator's clock when it arrives: within `LOCK_OFFSET_MINUTES` of it, before or after, and for an attestation and a verdict, which the masterpod keeps until their case is decided, no more than that ahead. Both go round the other validators before they count (the part "Validator-to-validator messages").

### app.js and health/

| Route | Level | What it does |
| --- | --- | --- |
| `GET /` | none | Answers `Hello, World!` as plain text. |
| `GET /health` | none | Whether the database answers, and who this validator is: id, key, commit, break version, registry, chain end, leader, ignored ids, `counted`, `tookItselfOut`, tables hashes. |

### accounts/

| Route | Level | What it does |
| --- | --- | --- |
| `/create-account` | none | A new account with its eight public keys, signed by all eight; taken only when the masterpod says that a vouched anoPod made it. |

### transfer/

| Route | Level | What it does |
| --- | --- | --- |
| `/anos-transfer` | none | A transfer out of an account, of one of six types by the kind of account; it waits in its type's holding table until a leader round writes it. |

### fund/

| Route | Level | What it does |
| --- | --- | --- |
| `/transfer-to-fund` | none | A stake: a spending account sends anos to the fund for one of six purposes; for four of them the masterpod is asked whether the pod is appointed. |
| `/payment-to-fund` | none | A payment to the fund that is no stake and says in one word what it is for; taken only on the masterpod's yes. |
| `/fund-proposal` | none | A guardian's list of payouts from the fund, held while the guardians vote on it; one proposal is open at a time. |
| `/guardian-vote` | none | A guardian's vote for or against the open fund proposal, stored with the guardian's weight at that moment. |

### assisted-transfers/

| Route | Level | What it does |
| --- | --- | --- |
| `/attestation` | none | An attestor attests to an assisted transfer or a break-glass move that waits; it needs two, from two attestors, before it is written. |
| `/assisted-transfer-cancel` | none | The sender takes an assisted transfer or a break-glass move back before it is written; the row moves to the logs. |
| `/break-glass-cancel` | none | The account's break-glass pair takes a break-glass move back before it is written; the row moves to the logs. |

### locked-transactions/

| Route | Level | What it does |
| --- | --- | --- |
| `/locked-transfer-cancel` | none | The sender takes a guarded or vault transfer back, through its lock and after it until it is written; the row moves to the logs. |

### escrow/

| Route | Level | What it does |
| --- | --- | --- |
| `/escrow-signature` | none | A follow-up to an escrow trade, by its type: the seller's success, the buyer's cancel, either party's dispute, or an arbitrator's verdict. |

### reads/

| Route | Level | What it does |
| --- | --- | --- |
| `/get-account` | account | The signer's type, balance, newest transaction id, stakes by purpose and guardian votes. |
| `/list-transactions` | account | The signer's links on the chain, the newest first, paged and cut to a range of dates, and its pending transaction. |
| `/list-escrows` | account | The signer's open escrow trades, as seller or as buyer, the newest first, each with its stage and its verdicts. |
| `/get-assisted-transfer` | account | The signer's own held assisted transfer or break-glass move, with its stage, how many attested and when it unlocks; or null. |
| `/get-locked-transfer` | account | The signer's own guarded or vault transfer that waits out its lock, with its stage and when it unlocks; or null. |
| `/list-assisted-transfers` | attestor | The assisted transfers and break-glass moves that wait for an attestor on this validator, the newest first; the same list for every attestor. |
| `/list-disputed-escrows` | attestor | The escrows in dispute that no verdict has decided on this validator, the newest first, with their verdicts so far. |
| `/list-dao-stakes` | none | Every account's DAO vote stake, with the total and this server's clock; the masterpod reads it for the DAO's voting weights. |
| `/list-fund-proposals` | none | The open fund proposal, or the decided ones, the newest first, each with its tally and votes, and this validator's guardian-vote settings. |
| `/get-fund-proposal` | none | One fund proposal, open or decided, with its payouts and the proposer's weight. |
| `/list-fund-payments` | none | One account's payments to the fund, the oldest first, paged; the masterpod reads it. |
| `/confirm-transaction` | none | A yes or a no to one transfer that the asker describes by id, sender, receiver and amount: whether this validator's chain holds it. |

The two attestor reads are not paged: the holding tables are small. They answer nothing else about a row; the attestor's app turns account ids into people through the masterpod.

### validators/

The routes that other validators call. `/chain-links` is answered by `garlic-chain/`, the two vote routes and the report by `votes/`, and the checks of `/tables-rows` are in `daddy/`. What each message carries is the part "Validator-to-validator messages".

| Route | Level | What it does |
| --- | --- | --- |
| `/transaction-approval` | validator | A transaction that another validator took, or sends in a vote for a refusal: this one runs the same checks, stores it unapproved and answers a signed receipt. |
| `/proof-of-acceptance` | validator | The proof that every counted validator approved a transaction; this one marks its own row approved. |
| `/attachment-approval` | validator | A follow-up that another validator took, or sends in a vote for a refusal: this one runs the same checks, stores it unapproved and answers a signed receipt. |
| `/proof-of-attachment-acceptance` | validator | The proof that every counted validator approved a follow-up; this one marks it approved and applies what the follow-up does. |
| `/ready-announcement` | leader | The leader opens a round; this validator answers the ids of everything that it is ready to write. |
| `/official-list` | leader | The ids that every validator is ready to write; this one writes what it holds of them and answers the ids written. |
| `/final-declaration` | leader | The leader ends its round and names the next leader, which this validator records. |
| `/chain-links` | member | The links above a position, ascending, at most `CHAIN_CHUNK_LINKS`, for a validator that catches up; none for `IGNORED_SECONDS` after it asks for the same links twice. |
| `/ignore-vote` | validator | A request to vote on whether validators stop or start being counted, from the leader or, when it is named, the next one not named; `refused` is what they said no to. |
| `/proof-of-ignore-vote` | validator | The proof of a vote that passed; this validator applies it to its own table. Taken also while this validator does not count itself. |
| `/no-answer-report` | validator | A report that validators gave no answer, or said no and fail the health check, or with `refused` pass it and said no; the receiver starts the vote if it may. |
| `/join-request` | member | A joiner asks the leader to be counted and is answered its state; a validator that is not the leader answers who is. |
| `/held-rows` | member | A page of one holding table, for the joiner that this leader holds its rounds for. |
| `/ready` | member | The joiner says that it is done; the leader ends the hold when the joiner's chain end is its own. |
| `/tables-rows` | validator | A page of one holding table as it would be at a tables check's cut, for a validator that catches up its tables; for one check per asker in `IGNORED_SECONDS`. |

## Tables

`db/schema.sql` is the whole schema, built from nothing, and `npm run db:setup` applies it. It can be run again on a database that is in use: it adds what is missing and puts the functions and the triggers in the old ones' place, and it alters no table that is there, with one exception, the `ignored` column of `validators`, which it adds where it is missing. Every table and every column has its comment there (`\d+ <table>` in psql shows it), with the columns, the checks and why. The ids of accounts and transactions, hashes and public keys are raw bytes (`BYTEA`), a validator's id is an integer, an amount is a `BIGINT` in millionths of an anos, and there are no foreign keys.

| Table | One row is |
| --- | --- |
| `accounts` | one account: its eight public keys, its type and its balance. |
| `garlic_chain` | one link of the chain: one written transaction, with the signed object whole, its position, and the hash that chains it to the link before. |
| `pending` | one transaction that waits for the next leader round: an account creation, a plain transfer, a stake or a payment to the fund. |
| `locked_transactions` | one guarded or vault transfer that waits out its time lock, with a slot for the sender's cancellation. |
| `assisted_transfers` | one assisted transfer or break-glass move that waits for two attestations, with slots for them and for a cancellation. |
| `escrow_transfers` | one escrow trade that waits for the seller's success, the buyer's cancel or the arbitrators' verdicts, with a slot for each signature. |
| `escrow_arbitrations` | one arbitrator's verdict on a disputed escrow. |
| `fund_proposals` | one fund proposal that is open for the guardians' votes, with when the vote closes and the proposer's weight; there is one at a time. |
| `guardian_votes` | one guardian's vote on a fund proposal, with its weight. |
| `stakes` | one account's anos staked with the fund: an amount for each of the six purposes. |
| `logs` | one row that left a holding table for an everyday reason, kept whole as JSON; may be purged after a time. |
| `archives` | one disputed escrow or one fund proposal after it left its holding table, kept whole with its verdicts or votes; never purged. |
| `validators` | one validator of the registry, this one included: its key, its address, and whether it is active, ignored and the leader; never deleted. |
| `ignore_votes` | one vote that changes who is counted: a passed one on every validator that applied it, a failed one on its starter; never deleted. |
| `nonces` | one nonce that was seen on a signed read: a second request with it is a replay. |
| `masterpod_reports` | one waiting transfer that this validator has told the masterpod about; never changed or deleted. |
| `daddy` | one write to one of the five holding tables or their two child tables; the seven are derived from it by a trigger; never changed or deleted. |

The five tables `pending`, `locked_transactions`, `assisted_transfers`, `escrow_transfers` and `fund_proposals` are the **holding tables**: a transaction waits in one of them until a leader round writes it. They share a shape: `transaction_id` is the primary key, `account_id` is unique (one outstanding transaction per account), `og_transaction` holds the submission as received, and `approved` turns true once every validator accepted it. A transaction whose transaction id or account id is found in any holding table, or whose transaction id is on the chain, is refused. `src/held-transactions/held-transactions.js` is the registry of the five, so one code path stores, finds and approves in all of them. A row that is still unapproved `UNAPPROVED_AGE_LIMIT_SECONDS` after it was stored is dropped by the validator that holds it, once a minute, by a `left` line of the daddy table that keeps nothing of it (`src/held-transactions/unapproved-sweep.js`): an account can send nothing through a validator that holds such a row. The account of a dropped row goes into that validator's list of the double spend test (`src/votes/double-spend.js`).

The table `garlic_chain` has a balance trigger, `garlic_chain_apply_anos_transfer`, which moves the anos for a list of nine link types: the six transfer types, `transferToFund`, `transferFromFund` and `paymentToFund`. A link of a type that is not on the list is written and moves nothing, so the start checks the list (the part "Running").

## Settings

Two env files, loaded in this order by `npm start` and by the systemd unit (`node --env-file=network/testnet.env --env-file=.env src/server.js`); where both name a setting, the later file wins. `src/config/env.js` reads them once at the start, and a required setting that is missing, or a number that is no positive whole number, stops the start with a message that names it; a `PORT` or `PGPORT` that is no number quietly becomes its default. The checks of a setting and why it is there are in the comment above it in that file.

- `network/testnet.env`, committed: every value that is the same on every validator. No secrets. Each line has a comment.
- `.env`, git-ignored: what differs per machine, three lines, written by `npm run make-keys -- --id <N>`. `.example.env` shows them.

Shared values, in `network/testnet.env`. Each of them is required, but for four that have a default in the code, which is the value that the file names: `PGHOST`, `PGPORT`, `PORT` and `TIMESTAMP_WINDOW_SECONDS`.

| Setting | In the shared file | What it sets |
| --- | --- | --- |
| `PGHOST` | `127.0.0.1` | The host of PostgreSQL: the VM itself. |
| `PGPORT` | `5432` | The port of PostgreSQL. |
| `PGUSER` | `anossoftware` | The role that the server connects as. |
| `PGDATABASE` | `anos` | The name of the database. |
| `PORT` | `3000` | The port that the server listens on, behind the doorman. |
| `GUARDED_LOCK_MINUTES` | `10080` | The time lock on a guarded account, in minutes: a week. |
| `VAULT_LOCK_MINUTES` | `43200` | The time lock on a vault account, in minutes: 30 days. |
| `LOCK_OFFSET_MINUTES` | `10` | How far past its lock a guarded or vault transfer may be dated and how far the date of a follow-up or any other transaction but a new account may be from this clock. |
| `STAKE_MIN_DAO_VOTE_ANOS` | `10` | The least stake for `daoVote`, in whole anos. |
| `STAKE_MIN_MODERATOR_ANOS` | `1000` | The least stake for `moderator`. |
| `STAKE_MIN_ATTESTOR_ANOS` | `1000` | The least stake for `attestor`, and the stake that an attestor or an arbitrator must hold. |
| `STAKE_MIN_GUARDIAN_ANOS` | `1000` | The least stake for `guardian`. |
| `STAKE_MIN_VALIDATOR_ANOS` | `50000` | The least stake for `validator`. |
| `STAKE_MIN_MASTER_POD_ANOS` | `500000` | The least stake for `masterPod`. |
| `GUARDIAN_VOTE_ANOS` | `1000` | The guardian stake behind one vote on a fund proposal, in whole anos. |
| `GUARDIAN_VOTE_PERCENT` | `70` | The share of the votes cast that a fund proposal needs to pass. |
| `GUARDIAN_VOTE_MINUTES` | `10080` | How long a fund proposal is open for votes, in minutes: a week. |
| `MASTERPOD_URL` | filled in | The masterpod's load balancer, with no path: asked about an account's anoPod and about a payment to the fund, and told of waiting transfers. |
| `WEB_ORIGIN` | filled in | The wallet's origins for CORS, each with scheme, host and port and no path, with commas between. |
| `TIMESTAMP_WINDOW_SECONDS` | `120` | How far the time of a signed read may be from this clock, each way; a nonce is kept twice as long. |
| `VALIDATOR_CALL_TIMEOUT_SECONDS` | `10` | How long a call to another validator waits for its answer; past it, no answer. A vote request waits twice as long, with `refused` three times. |
| `IGNORE_FLOOR_PERCENT` | `51` | The floor: an ignore vote may not leave fewer counted validators than this percent of the active ones. |
| `IGNORE_FLOOR_UP_PERCENT` | `68` | The higher floor, for an ignore vote on a validator that is up: on a lower break version, with wrong tables, or saying no though it passes the health check. |
| `JOIN_HOLD_SECONDS` | `120` | How long a joiner may hold the leader's rounds. |
| `NO_ANSWER_WAIT_SECONDS` | `60` | How long the validator that took a submission waits for the vote on the peers that it reported, for no answer or for a no, before it sends once more. |
| `CHAIN_CHUNK_LINKS` | `100` | The most links in one chain chunk. |
| `HELD_ROWS_PAGE` | `100` | The most rows in one page of held rows. |
| `UNAPPROVED_AGE_LIMIT_SECONDS` | `300` | How long a held row may stay unapproved before it is dropped; also the age from which an approved waiting transfer is reported to the masterpod. |
| `BREAK_VERSION_FROM` | `2026-12-14T19:00:00Z` | The moment, in UTC, from which a validator shows this code's break version, and ten seconds later asks it of others; far ahead means not set yet. |
| `IGNORED_SECONDS` | `43200` | How long a validator stays out: one voted out twice for a no or its tables, one that could write no chain links, one on an ignore list. |

Machine values, in `.env`, and one that neither file names:

| Setting | Default | What it sets |
| --- | --- | --- |
| `VALIDATOR_ID` | none: required | This validator's id: its row in the `validators` table and in `network/testnet.registry.json`. |
| `PGPASSWORD` | none: required | The password of the database role: 32 hex characters from `make-keys`. |
| `KEY_FILE` | `./validator.key` | The key file, from the repo's root or absolute. The server refuses one that is missing, is no regular file, or has any permission for group or others. |
| `NODE_ENV` | `development` | In neither file. The server reads it and does not act on it; `scripts/reset-db.sh` refuses to run when it is `production`. |

The key file is JSON `{ "privateKey" }` (P-256, PKCS#8 DER, lowercase hex), mode 0600, and the public key is derived from it at the start, never configured. The amounts in anos are converted to millionths once, as BigInt. A value that still reads `<fill in>` stops the start by name; such a placeholder is double-quoted in the file because `scripts/setup-db.sh` sources the file with `sh`, which would read a bare `<` as a redirection, and Node strips the quotes.

Because the names follow libpq, `psql` connects to the validator's database with no arguments once both files are loaded:

```bash
set -a && . network/testnet.env && . .env && set +a && psql
```

## Account signing rules

Two rules (`src/accounts/account-signatures.js`): any two pairs, shared by
every transfer kind but one and every follow-up but one, and the break-glass
pair, for the break-glass transfer and its cancel. The keys to verify with
come from the `accounts` table, never from the object itself; a follow-up
carries no public keys at all.

- **any two pairs**: at least two of the three pairs `key1`/`postQuantumKey1`,
  `key2`/`postQuantumKey2` and `walletKey`/`walletPostQuantumKey`, both
  halves of each pair present, every signature present verifying against the
  account's stored key.
- **the break-glass pair**: `breakGlassKey`/`breakGlassPostQuantumKey`, both present and verifying
  against the account's `break_glass_pk` and `break_glass_pk_pq`, and no
  signature from the three pairs above beside them. The rule of the
  `breakGlassTransfer` and the `breakGlassCancel`, and of nothing else; the
  break-glass pair never counts toward any two pairs, and a stray
  break-glass signature on an any-two-pairs object is ignored.

An assisted transfer has no rule of its own: it is signed under any two
pairs like the rest. A rule that asked for the wallet pair on every
assisted transfer would give the wallet custody over an assisted account.

## The leader round

The steps of a round: the ready announcement, every validator's ready list,
the official list as the ids every list holds, the write, the final
declaration. Each validator's ready list, in id order, holds a row of a
holding table when it is:

- in `pending`: approved;
- in `locked_transactions`: approved, `future_date <= now()`,
  `cancellation IS NULL`;
- in `assisted_transfers`: approved, `attestation_1_approved`,
  `attestation_2_approved`, `cancellation IS NULL`, and its `future_date`,
  when it has one, passed;
- in `escrow_transfers`: approved, `cancel_signature IS NULL`, and
  `success_signature_approved` or (`dispute_signature_approved` and at
  least two approved `success` verdicts);
- in `fund_proposals`: approved, `vote_closes_at <= now()`, and the tally
  passes. A closed proposal whose tally fails is moved to `archives`,
  outcome `voteFailed`, by the validator that finds it while it builds its
  list. Once a leader asks its own break version of the others, it does
  not move such a proposal while it builds its own list: it moves it right
  after its ready announcement has gone out, when every peer that the
  announcement reached has moved it too. A leader whose list is empty
  sends no announcement, so the proposal waits in `fund_proposals` on
  every validator until a round has something to write.

The write, one database transaction per validator, rows in id order
(`src/accounts/accounts.service.js` `writeTransactions`): an
`accountCreation` as its account row and one link; a transfer of any of the
six types as one link with the balance trigger, and for a break-glass
transfer the sender's `stakes` row moved to the receiver; a `transferToFund`
as one link, the balance trigger and the stake added; a `paymentToFund` as
one link with the balance trigger and no stake; a `fundProposal` as the
proposal link, then the payout links in index order, the balance trigger
for each and the stakes reduced for payouts with `stakeFor`. The official
list names a proposal by its `transactionId` alone: its payout links follow
from it. `record_hash` chains over every link
written, in `position` order: each link hashes its `trans_hash` with the
`record_hash` of the link written just before it, and the next batch starts
from the link with the highest `position`.

After the batch: `pending` and `locked_transactions` rows are deleted;
`assisted_transfers` rows move to `logs`, outcome `written`;
`escrow_transfers` rows move to `logs`, outcome `written`, or to `archives`,
outcome `arbitratedSuccess`, when a dispute signature is present;
`fund_proposals` rows move to `archives`, outcome `written`, with their
votes.

No timer starts a round: a locked transfer, a closed vote or a completed escrow
waits for the next round, which the next transaction or follow-up of any
kind starts.

A round runs in a busy section no vote or join overlaps (next section). A
peer that gives no answer to the ready announcement or the official list is
voted on inside it: a passed vote starts the round again from step 1 with
that peer out of the sends (the peers that already wrote have those ids
out of their lists, and the official list is the overlap, so nothing is
written twice; the leader's own write of step 3 comes right after the
send, so it stands with theirs); a failed vote sends that step's call once
more to that peer, and a second no answer ends the round with the line
`validator N gave no answer twice; the round ends`, as a refusal does.
A peer that refuses one of the two calls is named in that vote as well: the
vote drops it when it passes the leader's health check, and its refusal
then ends the round; when it fails the check it is voted on like a silent
peer. No answer to
the final declaration is logged only: the leadership has moved, and the new
leader meets the silent validator on its next call. After the round the
reports that arrived meanwhile run their votes.

The leader logs why a peer gave no answer or refused, at both calls and
before any vote: `validator N
sent no approved pending list: <reason>` or `validator N did not write:
<reason>`. And at the write step the official list goes once more to every
peer that gave no answer or refused, before any vote: `the call goes once
more to validator N`. A peer that wrote at the first send answers the
second with an empty list and writes nothing twice. Only a peer that fails
both sends is voted on. A peer that answers 200 with fewer ids than the
leader wrote is not sent to again: its own self-check finds it (next
section). At the ready announcement the order is the other way round: the vote first, then the
second send.

A leader looks before it sends anything
(`src/validators/chain-ends.js`). It has found that it
is the leader and that something waits. Then, before the ready
announcement, it reads the health of every counted validator, all at
once. It compares each chain end, the position and the record hash of the
last link, with its own. All the same: nothing is logged about the chain
ends (what the same pages show of the break version and of the tables
comes last in this part). Otherwise one line, `chain ends differ: <who stands
where>`, and nothing is written in that pass. Most win: the chain end that
more than half of the counted validators hold is the network's. The leader
then does one of four things (`settleChainEnds` in
`src/validators/validators.service.js`). One: it is at the network's chain
end and others are not. They are named in one ignore vote, before anything
is written. The vote passes: `the round starts again`, with a new look.
The vote does not pass: the leader looks once more, because the vote drops
a validator that has caught up meanwhile. Level now: `the round starts
again`. Still not level: `nothing is written: the chain ends still
differ`, and the round ends. Two: the leader is behind the network.
`behind the network (position P, the network's Q); joining again`. It
stops counting itself and joins again. The join catches it up and, while
the others still name it leader, it leads at once. Three: the leader is
ahead of the network, or on a chain that does not fit. It hands the lead
to the next counted validator with the final declaration an empty round
sends: `own chain end is not the network's: nothing is written, validator
N is the leader`. The next leader's look finds it differing, and that
leader's vote takes it out. Four: no chain end is held by more than half.
`nothing is written: no chain end is held by more than half of the counted
validators`. The validators that are behind find it by their self-check
and catch up. On two real chains a person decides. A validator that was
voted out because it is behind comes back by its self-check (next
section). One that is ahead, or on a chain that does not fit, stops and
waits for a person. Of the chain and the lead, the look compares chain
ends only. It does not compare `leader` and `counted`, as the health
check of a vote does. A
validator may get its copy of a final declaration a moment after the new
leader started its round, and still name the old leader. A chain end has
no such moment. A health page that cannot be read is not held against a
validator. It is not compared, and it counts for nobody when "more than
half" is worked out. With nothing else differing there is no line about
the chain ends. With something else differing the line ends in `no chain
end read from validator N`. The round's own steps meet that validator
next. A leader with nothing to write does not look. The look runs again
whenever the round starts again.

With the chain ends level, the leader names two more kinds of validator
from the same pages, each in one ignore vote before anything is sent
(`src/validators/chain-ends.js`): those whose page shows a lower break
version than it asks for, `validator N shows a lower break version than
this validator asks for, M`, and then those whose tables are off at its own
last two tables checks, `validator N shows tables that are not the
network's at two checks in a row`. A vote that passes starts the round
again without them; otherwise `the round goes on`, with them.

## Ignoring and joining

A validator that was down gets the links it missed; a validator that does
not answer, that fails the health check, or that passes it and still says
no to a transaction or a follow-up is voted out of the count, and it is
taken back when it asks, but once: voted out a second time within
`IGNORED_SECONDS` for saying no or for its tables, it stays out until that
long after the second vote; and a validator joins a
running network through its leader. One rule holds for everything: every
counted validator answers, or the network stops.

**The timeout.** Every call to another validator
(`src/validators/validators.client.js`) gives up after
`VALIDATOR_CALL_TIMEOUT_SECONDS` (10). A refused connection, a dropped one,
no answer within the timeout, or a body that cannot be read is **no
answer**: the call does not fail as a whole. That peer's entry says
`noAnswer: true` with the reason, the check of its answer gives
`no answer: <reason>`, and the per-validator results every sender returns
carry `noAnswer: true` through (`{ id, approved: false, reason, noAnswer:
true }`), so a caller can tell no answer from a refusal. One call waits
twice the timeout: the vote request, since a voter's own check of a silent
validator takes one timeout before the voter can answer; with `refused` it
waits three times. No call to
another validator follows a redirect: a redirect comes back as an answer
with its own status, read as any other answer is, and nothing is sent to
the address it names.

**Counted.** `active` keeps meaning membership, from the registry file, part
of the registry hash. A second flag on the row, `ignored`, means "not
counted right now": it is set and cleared only by the proof of an ignore or
include vote, never by hand. A validator is **counted** when it is active
and not ignored (`src/validators/validators.queries.js`). Every send goes
to the counted peers; every message is accepted from a counted validator
only, and one from an ignored validator is refused with `validator N is
ignored`; a proof needs a receipt from every counted validator but the
originator, and a receipt from a validator that is not counted fails it;
the leader hands over to the next counted id, wrapping round, and a final
declaration naming a validator that is not counted is refused. The registry
apply at boot sets `ignored` on a row that enters membership while the table
already has rows (a row new to the table, or one going from inactive to
active), so a newcomer is not counted anywhere until its include vote; the
rows of the first apply into an empty table start counted. Membership alone,
active ignored or not, is what the chain chunk read and the join messages
ask of their sender: a joiner sends them while it is still ignored.
`/health` shows `ignored`, the ids this validator ignores, `counted`,
whether this validator counts itself, `breakVersion`, `tookItselfOut` and
`tables`, the hashes of its last two tables checks (the self-check,
below). A counted validator that gets `validator N is
ignored` back from more than half of the peers it sent to stops counting
itself and joins again. It also checks itself once a minute (the
self-check, below).

**The votes** (`src/votes/`). One vote kind, two directions, ignore and
include, naming a list of validators; one table, `ignore_votes`; one set of
messages (section "Validator-to-validator messages"). The leader starts an
ignore vote when a validator does not answer, or refuses a call while it
fails the health check below, or passes that check and said no to what a
report names in `refused`, or is found by the leader's look before a round
(the part "The leader round"); when the validator named is the leader
itself, the next counted validator after it in the ring starts the vote,
and the proof makes that starter the leader everywhere. Once the
validators ask their own break version of each other, the starter of such
a vote is the first counted validator after the leader that the vote does
not name: a validator whose server is down, or that has taken itself out,
stays counted until a vote, so the next one after the leader can be named
in the same vote, and it is passed over. The request goes
to every counted validator except the starter and the named.
Each voter checks, in order: the shape; the starter is counted and signed
it; `voteId`; the starter rule (the leader per the voter's own table, or,
when the leader is named in an ignore vote, the starter of such a vote, as
above); every
named id is an active row, not the starter, not the voter; for ignore none
is ignored already, for include every one is; for ignore the **floor**:
the counted rows minus the named, times 100, at least `IGNORE_FLOOR_PERCENT`
(51) times the active rows, else `below the floor` (the leader refuses to
start such a vote too). Then its own check of each named validator: health
within the timeout, **reachable** when it answered 200 with the voter's own
tail (`chain.position`, `chain.recordHash`) and leader, with a break
version that is not lower than the voter asks for and with tables that are
not off at the voter's own last two tables checks. An ignore vote
asks one more question, before those two: does the validator count itself
(`counted` in its health)? If not, the reason is `does not count itself`,
or `took itself out for its tables` when the page says so. Without
that question a validator that is up and answers 503 `not counted yet` to
everything would pass the check and could not be voted out. An include
vote does not ask it: a joiner does not count itself yet while the others
vote on it. In an ignore vote with `refused`, a voter puts one question
more to a named validator that passed all of that (`src/votes/refusal.js`):
it asks the validator for its approval of the thing itself, and one that
says no again is not reachable. A validator that fails the break version
or the tables alone, or says no in that way, is **up**: a vote that names
one has the higher floor, `IGNORE_FLOOR_UP_PERCENT` (68), else `below the
floor for a validator that is up`. The vote is yes for ignore when no named validator is
reachable, yes for include when every one is, no otherwise. The starter
checks each answer as a receipt; the vote
passed when every voter answered yes. A failed vote is stored by the
starter with the receipts it got, each result logged; a voter that gave no
answer to an ignore vote, or refused it, fails it, and one new vote names
that voter as well, with the same `refused`, a second time ending it with
a line. A passed vote is
applied to the starter's own table first, then its proof, the request and
every receipt, goes to every counted validator, the named of an include
vote among them (the one POST a validator that is not counted accepts). Each
receiver checks the proof (the starter and its signature, the request
inside with every check but the health check and the question of a
refusal, every receipt genuinely
signed by a counted validator other than the starter and the named, yes,
no validator twice, no counted validator missing) and applies it in one
database transaction: ignore sets the flags and, when the named hold its
leader, makes the starter the leader; include clears the flags and makes
the starter the leader; the vote's row is stored. A proof already stored
answers the accepted receipt again. Before starting an ignore vote the
starter checks each named validator itself, as a voter does: one that
answers is dropped with `validator N answers; no vote`, or in a vote with
`refused` with what that question found, such as `validator N: says yes to
transaction <id>; no vote`, and an empty list is nothing.

**The report and the originator's wait.** An originator (a create-account,
transfer, fund or follow-up endpoint) whose approvals got no answer from
some peers, or a refusal from peers that fail its own health check (the
check of a vote, above), sends a **report** naming them to the leader, or
to the next counted validator after the leader when the leader gives no
answer, or, when the leader is among them, to the validator that starts
the vote on a leader (above). Once the originator asks its own break
version of the others, a report that names the leader is passed on. When
the validator that it went to gives no answer, or answers with a status
from 500 up (its doorman's 502 or 504, or its own 503 while it does not
count itself), the originator names that validator in the report as well,
logs `<the report> sent to validator N: <what came back>; validator N is
named as well`, and sends the report to the validator that the rule then
gives, until one answers otherwise or none is left; it never names
itself. Then it polls its own table once a second, for at
most `NO_ANSWER_WAIT_SECONDS` (60), until every one of them is ignored;
then it sends the approval once more to the ones still counted. A second no
answer is `validator N gave no answer twice` and fails the submission as a
refusal does; otherwise the own row is marked approved and the proof goes
to the counted peers (the next paragraph). A peer that passes the health
check and said no is named in a second report, which carries `refused`,
what it said no to, once this validator asks its own break version of the
others, unless the double spend test or the higher floor speaks against it
(`settleNoAnswers` in `src/votes/votes.messages.js`); a no that is not
reported stays a refusal. The receiver
of a report
answers `200 {}` at once; if it may start a vote (it is the leader, or the
ids hold its leader and it is the validator that starts the vote on a
leader) it runs the vote; if it
is busy, the ids wait in a queue. The originator's check of a peer that
refused asks about `counted` too, as an ignore vote does.

**The proof after a vote** (`src/validators/acceptance.js`). An originator
collects its approvals from the validators that are counted when it asks.
Each receiver checks the proof against the validators it counts when the
proof arrives: one receipt from every counted validator but the originator,
no more and no fewer. A vote that passes in between, an ignore vote or an
include vote, makes the two differ, and every receiver refuses the proof:
`receipts[i]: validatorFrom N is not a counted validator`, or `no receipt
from validator N`. Left at that, the transaction would never be written,
and the originator, which has marked its own row approved by then, would
refuse every later transaction of that account. So the originator does
three things. One: right before it builds the proof it reads its counted peers
again. The approval of a validator that is not counted any more is left
out: `validator N is not counted any more: its approval is left out of the
proof`. A validator that is counted now and has given no approval is asked
for it, with the approval message that exists: `validator N is counted now:
it is asked for its approval`. A validator that was just voted back in
answers `503 not counted yet` for a second or two, until it has taken in
the leader's waiting rows. So one that answers and does not approve is
asked again after a second, five asks in all: `validator N did not approve:
<reason>; it is asked once more`. One that gives no answer at all is not
waited for. If it still has not approved then, the transaction is not
approved, as after any refusal: nothing is marked and no proof is sent.
Two: the own row is
marked and the proof goes out, and when not every validator accepted it, it
goes once more a second later, the approvals brought in line again: `the
proof of <id> was not accepted by every validator; it goes once more`. The
proof of a vote reaches the validators at slightly different moments, so in
that moment no list of receipts is right for all of them. A validator that
accepted the first proof counts as accepted, whatever it answers the
second. When a validator that is counted by then does not approve, the
second proof is not sent: `validator N did not approve: <reason>; the proof
does not go again`. Three: when every validator refused, each of them with
a `400`, the originator takes the mark on its own row back: `no validator
accepted the proof of <id>: the approval here is taken back`. The sweep of
unapproved rows then drops its row as it drops the others', the account can
send again, and the transaction is not written. When some validators
accepted, or an answer is missing or is not a `400`, the mark stays: `the
proof of <id> is still not accepted by validator N: the approval here
stays`. A follow-up gets one and two and not three: no sweep drops a
follow-up. The wallet's answer is `202` in every case. All three are the
originator's own doing, with the messages that exist: nothing is different
for a receiver.

**One busy flag** per validator covers a round, a vote and a join it leads,
so none of them overlap; whoever ends a busy section runs the queued
reports' votes and then the leader round.

**The chain chunk read.** `POST /chain-links` (section "Validator-to-validator
messages") answers a signed asker, an active row ignored or not, the links
above a position, ascending, at most `CHAIN_CHUNK_LINKS` (100) at a time.
An asker that asks for the links after the same position a second time
within `IGNORED_SECONDS` of the answer gets `400` for that long: the
answering validator's ignore list (`src/validators/ignore-list.js`).

**The replay** (`src/garlic-chain/replay.service.js`, `replayLinks`) writes a
chunk as links, not as transactions: one database transaction per chunk,
each link checked and inserted at its position. The checks, per link: its
position is the own tail's plus one; `transHash` is the SHA-256 of the
canonical payload; `recordHash` is the SHA-256 of `transHash` followed by
the previous link's `recordHash`, as the batch write chains them; `type`,
`transactionId`, `accountId`, `accountIdTo` and `amount` are what the type's
write would have put in the row; the signature and id checks of the type,
lifted out of the verify functions (`checkCreateAccountSignaturesAndIds`,
`checkTransferSignaturesAndIds`, `checkTransferToFundSignaturesAndIds`,
`checkPaymentToFundSignaturesAndIds` and
`checkFundProposalSignaturesAndIds`); a
`transferFromFund` link follows its
proposal and is that payout. Then the side effect of the type (an account
row, a stake added or taken back; the balance trigger fires on the insert)
and the insert with the chunk's `createdAt`. The clock checks, the masterpod
check and the holding-table checks of a normal arrival are skipped; nothing
from the holding tables, logs or archives is touched. A link that fails rolls
the chunk back and logs `chain replay: <position and reason>`.

**The catch-up pass** (`catchUp`, same file): the health of every other
active row is read; the answers that carry `chain` are grouped by tail
(position and record hash) and the largest group must hold more than half of
them, else the pass waits the timeout and reads again. That tail is the
network's, the leader most of that group names is the leader, and the
ignored list most of its counted members on the same registry name is
adopted into the own table. Own position above the tail: `own chain is
ahead of the network`, and the pass stops. Equal position and hash: caught
up. Equal position, another hash: `own chain differs from the network at
position P; wipe the database and start again`, and the pass stops. Behind:
chunks from the group's validators, lowest id first, one source at a time,
each replayed, until the own position is the network's; a source that gives
no answer, an empty chunk or a failed chunk moves to the next source, and
with none left the pass waits and reads again. A pass in which links came
that could not be written, or a source refused for its ignore list, gives
up instead: `catch-up given up: ...`, and it asks no validator for links
for `IGNORED_SECONDS` and one timeout more. At the tail the hashes are
compared, then the health is read once more, since the tail may have moved.

**Joining** (`src/validators/join.service.js`). The joiner asks the leader
with its tail; anyone else answers `not the leader` with the leader's id.
The leader's answer names the joiner's state: `counted` (counted in the
leader's table, tails equal: done), `behind` (counted, tails differ: the
catch-up pass, then ask again), `busy` (a round, a vote or another join is
on: ask again after the timeout), `catchUp` (not counted; the leader now
holds rounds; the joiner fetches chunks from the leader alone up to the
leader's tail and asks again), `voting` (tails equal; the include vote
naming the joiner has started: ask again), `included` (the vote passed and
the proof went round: the joiner pulls the holding tables and says ready),
`refused` (the vote failed, with the reason; the hold is over: wait the
timeout and start over from the catch-up pass). Two joiners that the leader
does not count get no hold and no vote: one that was voted out twice within
`IGNORED_SECONDS` for saying no or for its tables is answered `ignored`,
with `until`, and waits until then (`src/votes/coming-back.js`), and one
whose health page shows a lower break version than the leader asks for is
answered `refused`. Before asking, the joiner
takes the leader's ignored list from its health, so its table has the
network's view. The pull: each of the five holding tables a page at a time
(`HELD_ROWS_PAGE`, 100), child rows and attachments with the rows; the joiner
checks every row's transaction (its signature and id checks by type) and
every stored follow-up's signatures, keeps the approved flags on trust, and
inserts every column as received (`src/held-transactions/held-rows.service.js`);
a row already present with the same `og_transaction` is skipped, present
with another one the pull stops and the joiner starts over. The joiner
clears its five holding tables and their two child tables right before the
pull, so the rows it ends with are the leader's (the waiting rows, below).
Ready with the
tail equal to the leader's ends the hold: busy off, the queued reports, the
leader round. A hold also ends after `JOIN_HOLD_SECONDS` (120): `join of
validator N timed out`, and an ignore vote naming the joiner when the
include vote had passed. A joiner that is answered `behind` waits the
timeout before it asks again, when its catch-up pass brought nothing new:
it is level with most by then, and the leader is the one out of step.
Asking again at once would read every health page each time round.

**Every boot asks to join.** After listening, `startJoinLoop`: the health
sweep (`no validator answers yet` every ten seconds while nobody answers;
with a majority, the own table takes the majority's leader and ignored
list); own id is that leader: the catch-up pass, then counted, `leading at
position P`, and a round at once; otherwise the catch-up pass, then the
join requests until `counted at position P`.
`counted` is an in-memory flag, false at boot: while it is false every
POST but `/proof-of-ignore-vote` and `/chain-links` is answered 503
`{ error: "not counted yet" }`, and GET `/health` always answers, `counted`
in it. The registry is read at boot: adding a validator is "everyone
pulls and restarts" through the operator guide's two short lines, and the
restart is safe because every boot asks to join.

Two things about that loop. A validator that the others name as leader
runs the catch-up pass before it counts itself, like everyone else: counted
at once, a leader that came back one batch behind would lead on a shorter
chain. And it starts a round as soon as it is counted, so what waited is
written without waiting for the next transaction. Second, an error thrown
in the loop does not end the joining: `join loop failed: <message>; trying
again`, the wait of the timeout, and the loop runs again. One stop there
is, and it needs a person: `join loop stopped: the own chain cannot reach
the network tail`, when the own chain is ahead of the network's or differs
from it.

**The waiting rows of a validator that comes back**
(`src/held-transactions/written-rows.js`). A validator that missed a write
keeps that transaction as an approved row in its holding table: the
catch-up writes the missed link and does not touch the holding tables.
Left there, the row would block the account on that validator, and one no
is enough. So before a validator counts itself, at every start and after every
catch-up, it deletes every waiting row whose transaction its own chain
already holds, approved or not, with its child rows: `dropped held <table>
transaction <id>: already on the chain`. And at a join through the leader
(`included`) it clears the five holding tables and their two child tables
before it pulls the leader's rows: `cleared held <table> transaction <id>:
the join takes the leader's rows`. That is how a row the leader no longer
holds goes, and how a row gets the follow-ups it missed. Each row goes by
a `left` line of the daddy table that keeps nothing of it, with one log
line a row, as in the sweep of unapproved rows. They
touch the waiting tables only, never the chain, the accounts, the logs or
the archives. Neither runs while the validator is counted, so neither can
cross a write; the catch up of the tables (the self-check, below) takes a
row out in the same way while it is counted, with the why `notTheNetworks`.

**The self-check** (`src/validators/self-check.js`). A validator that is
voted out is told nothing. So once a minute a counted
validator reads every other validator's health and compares itself with
what most of them say. Three findings count: most list it as ignored
(`ignored by the network`); most are at a higher position (`behind the
network (position P, the network's Q)`); most name another leader (`names
leader X, the network names Y`). The look at the others takes as long as
the slowest health answer, and a round that ends meanwhile hands the lead
on. So the own leader is read before the look and again after it, and
"another leader" counts only when the own leader stood still. The first
finding is logged: `self-check: <finding>`. A check that finds one right
after a check that found one logs
`self-check: <finding>, twice in a row; joining again`, and the validator
stops counting itself and runs the loop above. The check does nothing
while the validator is not counted, but for the wait of one that took
itself out (below), nothing while it leads a round, a vote
or a join, nothing without a majority, and nothing when it is ahead of the
others. The first check runs a minute after the start. The minute is a
constant in the file, not a setting. A leader whose look before a round
finds it behind the network joins again at once, without waiting for two
checks (section "The leader round").

The same look serves the tables check (`src/daddy/tables-check.js`): at
every full five minutes a validator hashes its seven waiting tables as they
would be six minutes before and shows the hash on its health page. A
counted validator whose hash is not the one that more than half show logs
`self-check: tables differ from the network's at the check of <at>`. Once it
asks its own break version of the others, it then catches its tables up
from a validator that shows the network's hash, and at two such checks in a
row it takes itself out: it stops counting itself, and joins again only
once the others have voted it out (the top of `src/validators/self-check.js`).

**The same message twice.** An exact repeat of a transaction approval, the
held row's `og_transaction` equal to the transaction carried, answers the
approved receipt it answered the first time; a repeated proof of acceptance
answers the accepted receipt, the row already approved; an attachment
approval for a follow-up already stored (the same `attachmentId`) answers
the approved receipt; a repeated proof of attachment acceptance answers the
accepted receipt without marking or applying the kind's effect again; a
repeated proof of a vote answers the accepted receipt. The leader calls can
be repeated as they are.

## Logs and archives

| Outcome             | The row leaves        | It goes to | When |
| ------------------- | --------------------- | ---------- | ---- |
| `userCancelled`     | `locked_transactions` | `logs`     | the sender's cancellation approved |
| `written`           | `assisted_transfers`  | `logs`     | after the round wrote it |
| `userCancelled`     | `assisted_transfers`  | `logs`     | the sender's cancellation approved, or the break-glass pair's |
| `written`           | `escrow_transfers`    | `logs`     | written with no dispute |
| `receiverCancelled` | `escrow_transfers`    | `logs`     | the buyer's cancel approved |
| `arbitratedSuccess` | `escrow_transfers`    | `archives` | written after a dispute; `record` carries the arbitrations |
| `arbitratedCancel`  | `escrow_transfers`    | `archives` | two approved cancel verdicts; with the arbitrations |
| `written`           | `fund_proposals`      | `archives` | after the round wrote it; `record` carries the votes |
| `voteFailed`        | `fund_proposals`      | `archives` | the vote closed and failed; with the votes |

Each move is one database transaction (`src/records/records.queries.js`):
the insert into `logs` or `archives` of the row and its children as one JSON
record (`{ row }`, `{ row, arbitrations }` or `{ row, votes }`, every value
the database row as `to_jsonb` gives it), then their deletion. Every
validator does every move for itself, at the same logical moment, so the
copies stay identical. A written row of `pending` or `locked_transactions`
is not logged: the chain holds everything it had. A cancelled locked
transfer is: its row moves to `logs`, source `locked_transactions`, outcome
`userCancelled`.

Logs may be purged after a time; how that runs is not decided yet. The
statement is:

```sql
DELETE FROM logs WHERE created_at < now() - interval '1 month';
```

Archives are never purged.

## Validator-to-validator messages

Validators talk to each other over the same HTTP server, one endpoint per
message type. Every message is `{ payload, signature }`: the payload is
signed as its RFC 8785 canonical bytes, exactly like an account payload, by
the sending validator's P-256 key, `signature.key` (64-byte r||s, hex).
Validators have no post-quantum key; only accounts do. The receiver looks
the sender up by id in its own `validators` table and checks the signature
against that row's key; keys inside a message are never used. Every message
below but the chunk read is accepted from a counted validator only (section
"Ignoring and joining"). The reply to a call carries the answering message,
so answers are not endpoints of their own.

`POST /transaction-approval`, the transaction approval receipt:

```
payload: {
  transaction:          the whole submission, as received
  type:                 "transactionApproval"
  originatingValidator: the sender's validator id (integer)
  transactionId:        the transaction's id, as the submitter sent it
  sentAt:               ISO 8601 timestamp
}
signature: { key }
```

The receiver checks the shape; that `originatingValidator` is a counted
validator and the signature verifies against its key; that the embedded
transaction passes every check the originating validator ran, against the
receiver's own database, picked by `payload.transaction.payload.
transactionType`, one of ten kinds (`accountCreation`, the six transfer
types, `transferToFund`, `paymentToFund` and `fundProposal`); and that
`transactionId`
is the transaction's own. Then it stores the transaction in its own copy of
the same holding table the originating validator used, `approved = false`,
logs `correct`, and answers `200` with a transaction approved receipt. On
any failure it logs `failed: <reason>` and answers `400`.

The transaction approved receipt, the body of that `200`:

```
payload: {
  transactionId: the id of the transaction being approved
  type:          "transactionApproved"
  validatorFrom: the id of the validator that was called
  validatorTo:   the id of the originating validator
  sentAt:        ISO 8601 timestamp
}
signature: { key }
```

The originating validator checks each answer: a `200` with a body of this
shape, the signature valid for the validator it called, `validatorFrom`
that validator, `validatorTo` itself, and `transactionId` the transaction it
is working on.

`POST /proof-of-acceptance`, the proof of transaction acceptance, sent once
every validator approved and the originating validator has marked its own
row approved:

```
payload: {
  transactionId:        the transaction being accepted
  type:                 "proofOfTransactionAcceptance"
  originatingValidator: the originating validator's id
  sentAt:               ISO 8601 timestamp
  receipts:             [ { payload, signature }, ... ]  the approved receipts, untouched, by validator id
}
signature: { key }
```

The receipts are those of the validators that are counted
when the proof is built, and the proof of one transaction may be sent a
second time, with other receipts (section "Ignoring and joining", "The
proof after a vote").

The receiver checks the shape; the originating validator's signature; that
it holds the transaction in one of the five holding tables and has not
approved it yet; each receipt (a counted validator other than the
originating one, genuinely signed, addressed to the originating validator,
for this transaction, no validator twice); and that no counted validator is
missing, per its own registry. Then it marks its row approved, in whichever
table holds it, logs `approved: <id>` and answers `200` with a transaction
accepted receipt.

The transaction accepted receipt, the body of that `200`, has the schema of
the transaction approved receipt with its own `type`:

```
payload: {
  transactionId: the id of the transaction accepted
  type:          "transactionAccepted"
  validatorFrom: the id of the validator the proof was sent to
  validatorTo:   the id of the originating validator
  sentAt:        ISO 8601 timestamp
}
signature: { key }
```

The originating validator checks each answer as it does an approved receipt:
a `200` with a body of this shape, the signature valid for the validator it
called, `validatorFrom` that validator, `validatorTo` itself, and
`transactionId` the transaction it is working on.

Every follow-up goes round with one more pair of messages, whatever its
kind; the receiver picks the checks by `attachment.payload.type`. Each
carries the held transaction's id and the follow-up's `attachmentId`.

`POST /attachment-approval`:

```
payload: {
  attachment:           the follow-up exactly as received ({ payload, signatures })
  type:                 "attachmentApproval"
  originatingValidator: the id of the sending validator: the one the signer sent it to, or one that asks in a vote for a refusal
  transactionId:        the held transaction's id, as the attachment names it
  attachmentId:         the SHA-256 of the attachment's canonical payload, hex
  sentAt:               ISO 8601
}
signature: { key }
```

The receiver checks the shape; that `originatingValidator` is a counted
validator whose key verifies the signature; that `attachmentId` is the hash
of the embedded payload; holds the follow-up's `signedAt` against its own
clock and runs the kind's checks against its own database; stores the
follow-up with `approved = false`; logs `correct` and answers `200` with:

```
payload: {
  transactionId, attachmentId
  type:          "attachmentApproved"
  validatorFrom: the id of the validator that was called
  validatorTo:   the id of the originating validator
  sentAt:        ISO 8601
}
signature: { key }
```

`POST /proof-of-attachment-acceptance`, sent once every peer answered and
the originating validator marked its own copy approved:

```
payload: {
  transactionId, attachmentId
  type:                 "proofOfAttachmentAcceptance"
  originatingValidator: the originating validator's id
  sentAt:               ISO 8601
  receipts:             [ { payload, signature }, ... ]  the approved receipts, untouched, by validator id
}
signature: { key }
```

Its receipts, too, are those of the validators that are
counted when the proof is built, and it may be sent a second time, with
other receipts.

The receiver checks the shape, the originating validator's signature, that
it holds this attachment for this transaction unapproved (the holding table
that has the transaction says which kinds to ask, and each kind hashes what
it stored), each receipt (a counted validator other than the originating
one, genuinely signed, addressed to the originating validator, for this
transaction and attachment, no validator twice), and that no counted
validator is missing. Then it marks the attachment approved, applies the
kind's effect, logs `approved attachment: <id>`, answers `200` with the
attachment accepted receipt (the schema above with `type`
`"attachmentAccepted"`), and starts a leader round.

Both receipts are checked by the originating validator as the transaction
receipts are: a `200`, the shape, the signature against the peer's registry
key, `validatorFrom`, `validatorTo`, `transactionId` and `attachmentId`.

`POST /chain-links`, the chain chunk read, from a validator catching up to
any active validator:

```
payload: {
  type:          "chainLinks"
  validator:     the asker's id
  afterPosition: integer >= 0, the asker's tail
  limit:         integer 1..CHAIN_CHUNK_LINKS
  sentAt:        ISO 8601
}
signature: { key }
```

The receiver checks the shape; that `limit` is at most `CHAIN_CHUNK_LINKS`;
that `validator` is an active row, ignored or not (a joiner is ignored
while it catches up), whose key verifies the signature; and that the asker
is not on its ignore list, else `400 validator N asked for the same links
twice; no links from validator M until <moment>`. It logs `chain links:
<n> after <position> for validator <id>` and answers `200` with:

```
payload: {
  type:          "chainLinksList"
  validatorFrom: the answering validator
  validatorTo:   the asker
  afterPosition: as asked
  links: [ { position, accountId: hex | null, accountIdTo: hex | null,
             transactionId: hex, amount: decimal string (millionths),
             transHash: hex, recordHash: hex, type, createdAt: ISO 8601,
             ogTransaction }, ... ]   ascending, at most limit
  sentAt:        ISO 8601
}
signature: { key }
```

The asker checks the answer as it checks a receipt: a `200`, the shape, the
signature against the registry key of the validator it asked,
`validatorFrom`, `validatorTo` and `afterPosition`; then it replays the
links (section "Ignoring and joining").

The votes and the report (section "Ignoring and joining"; `src/votes/`):

`POST /ignore-vote`, the request, from the starter to every counted
validator except itself and the named:

```
payload: {
  type:         "ignoreVote"
  action:       "ignore" | "include"
  validatorIds: [ id, ... ]   distinct, ascending
  refused:      { transactionId, attachmentId? }   only in an ignore vote for a refusal: what the named said no to
  voteId:       hex, the SHA-256 of the canonical payload without voteId
  startedBy:    the starter's id
  sentAt:       ISO 8601
}
signature: { key }
```

The voter's answer, `200`:

```
payload: {
  type:          "ignoreVoted"
  voteId
  vote:          "yes" | "no"
  results:       { "<id>": "ok" | "<reason>", ... }   one per named validator
  validatorFrom: the voter
  validatorTo:   startedBy
  sentAt
}
signature: { key }
```

In a vote with `refused`, a result can also be what the voter's own ask of
the named validator found, such as `says yes to transaction <id>`
(`src/votes/refusal.js`).

`POST /proof-of-ignore-vote`, from the starter to every counted validator
except itself, the named of an include vote among them:

```
payload: {
  type:      "proofOfIgnoreVote"
  voteId
  request:   { payload, signature }   the request as sent
  receipts:  [ { payload, signature }, ... ]   every yes receipt, by validator id
  startedBy
  sentAt
}
signature: { key }
```

The answer, `200`: `{ payload: { type: "ignoreVoteAccepted", voteId,
validatorFrom, validatorTo: startedBy, sentAt }, signature }`.

`POST /no-answer-report`, from any counted validator to the leader, or to
the next counted validator after the leader when the leader gives no
answer, or, when the leader is among the ids, to the validator that starts
the vote on a leader (the part "Ignoring and joining"):

```
payload: {
  type:         "noAnswerReport"
  validatorIds: [ id, ... ]   distinct, ascending
  refused:      { transactionId, attachmentId? }   only in a report of a refusal: what the named said no to
  reporter:     the reporting validator's id
  sentAt
}
signature: { key }
```

The receiver checks the shape, `reporter` counted with its signature, every
id an active row, and answers `200 {}` at once.

The join (section "Ignoring and joining"; `src/validators/join.service.js`),
every one from the joiner to the leader:

`POST /join-request`:

```
payload: { type: "joinRequest", validator, tailPosition, tailRecordHash: hex, sentAt }
signature: { key }
```

The answer, `200`, or `400 { error: "not the leader", leader }` from a
validator that is not the leader:

```
payload: {
  type:           "joinAnswer"
  state:          counted | behind | busy | catchUp | voting | included | refused | ignored
  reason:         present with refused and with ignored
  until:          present with ignored: the moment until which the joiner stays out, ISO 8601
  leader:         the receiver's id
  tailPosition
  tailRecordHash
  validatorFrom, validatorTo, sentAt
}
signature: { key }
```

`POST /held-rows`, while `included`:

```
payload: {
  type:               "heldRows"
  validator:          the joiner's id
  table:              "pending" | "locked_transactions" | "assisted_transfers" |
                      "escrow_transfers" | "fund_proposals"
  afterTransactionId: hex | null
  limit:              integer 1..HELD_ROWS_PAGE
  sentAt
}
signature: { key }
```

The answer, `200`: `{ payload: { type: "heldRowsList", validatorFrom,
validatorTo, table, rows: [ ... ], sentAt }, signature }`, the table's rows
ordered by `transaction_id`, above `afterTransactionId`, at most `limit`,
each row every column of the table in camelCase (bytes as hex, JSONB as it
is, timestamps ISO 8601), plus `arbitrations` for an escrow row and `votes`
for a proposal row, each child row every column the same way.

`POST /ready`:

```
payload: { type: "ready", validator, tailPosition, tailRecordHash, sentAt }
signature: { key }
```

The answer, `200`: `{ payload: { type: "readyAccepted", validatorFrom,
validatorTo, sentAt }, signature }`; `400 behind` when the tail is not the
leader's.

`POST /tables-rows`, the read of the tables for one tables check: its
request and its answer are written out above `sendTablesRows` and
`receiveTablesRows` in `src/daddy/tables-catch-up.js`.

Every answer above is checked by its asker as a receipt: a `200`, the
shape, the signature against the registry key of the validator asked,
`validatorFrom` and `validatorTo`.

## Canonical JSON and hashing

Objects that arrive hashed and signed were serialised canonically on the
sender's side before hashing. `src/crypto/canonical.js` rebuilds those exact
bytes with the same `canonicalize` npm package the web app uses, an
implementation of RFC 8785 (JSON Canonicalization Scheme): keys sorted by
UTF-16 code unit, no whitespace, ES6 number formatting. Hashes are SHA-256, 32 raw bytes,
matching every hash column in the schema. `verifyCanonicalHash(value, expected)`
takes the expected digest as raw bytes, hex or base64 and compares in constant
time. The same package on both ends means the bytes cannot differ.

## Where things are

```
src/
  server.js             says who this is, checks the database, the chain write, the balance trigger and the daddy table's trigger,
                        gives the waiting rows of before a line in the daddy table, runs genesis,
                        applies the registry, starts the server, the join loop and the four timers, and shuts down cleanly
  app.js                builds the Express app: CORS, the answer while this validator is not counted, the routers
  config/               the settings, read and checked once at the start
  db/                   the shared connection pool
  crypto/               bytes, canonical JSON, hashes, the two signature algorithms with their wire formats, the key file
  util/                 the shape of an answer and of a refusal, how a submission is logged and answered, the commit and tag for the health check
  middleware/           the answer to an unknown path, and the handler of an error
  health/               the health check
  auth/                 the account level and the attestor level of the reads: the envelope, its checks, the nonces
  accounts/             an account: its creation, its eight keys, its four types and the two signing rules; the write of a round's batch
  genesis/              the first two accounts, the fund and the OG account, written once into an empty database
  pending/              the pending table
  transfer/             the six transfer types: checked, held, written
  locked-transactions/  the guarded and vault transfers that wait out their lock, and the sender's cancel
  assisted-transfers/   the assisted transfers and break-glass moves that wait for attestations: the attestation and the two cancels
  escrow/               the escrow trades: the success, the cancel, the dispute and the verdict
  stakes/               the six purposes of a stake, and the roles that a stake gives
  fund/                 the fund: a stake, a payment that is no stake, a fund proposal with its tally, the guardian vote
  attachments/          the flow that every follow-up shares, on the validator that took it and on its peers
  held-transactions/    the registry of the five holding tables, the rows that a joiner pulls, the sweep of unapproved rows,
                        the waiting rows of a validator that comes back
  records/              the moves into the logs and the archives
  daddy/                the daddy table, whose lines the seven waiting tables are derived from, the tables check
                        and the catch up of the tables
  garlic-chain/         the chain: the write of links, the chunk read, the replay of a chunk and the catch-up pass
  masterpod/            the three calls to the masterpod, and the report of waiting transfers
  reads/                the reads: five for an account about itself, two for the attestors, five public
  validators/           the registry, the messages between validators, the leader round and the look before it,
                        the proof of acceptance, the joining, the self-check, the break version, the ignore list
  votes/                the ignore and include votes, the no-answer report, the question of a vote for a refusal,
                        the double spend test's list, and the look before a validator is taken back
db/
  schema.sql            the whole schema, built from nothing
network/
  testnet.env           every setting that is the same on every validator, committed
  testnet.registry.json the registry: one row for each validator, applied at the start
scripts/                the scripts behind the `npm run` lines; find-psql.sh finds psql for the two database scripts;
                        bootstrap-worker.sh sets up the worker VM, both servers, and does every update (the part on the Compute Engine VM)
deploy/
  anos-validator.service the systemd unit, the same on every VM
docs/                   old papers, frozen: see the last part
```

In a feature folder the router maps the paths to the handlers, the handlers do HTTP in and out only, the service holds the checks, in order, and the queries file the SQL. A follow-up's kind is one file; `src/assisted-transfers/attestation.js` tells what every kind exports.

Four jobs run on a timer in the process, and the join loop starts with every start (`src/validators/join.service.js`). Three run once a minute: the sweep of unapproved held rows (`src/held-transactions/unapproved-sweep.js`) and the report of waiting transfers to the masterpod (`src/masterpod/masterpod-reports.js`), both on every validator, counted or not; and the self-check (`src/validators/self-check.js`), which does nothing while the validator is not counted but wait for the vote after it took itself out. The fourth is the tables check (`src/daddy/tables-check.js`), at every full five minutes of the clock. Three calls go to the masterpod, all from `src/masterpod/masterpod.client.js`, each with a timeout of five seconds: `/get-anos-account`, for a new account and for a stake that needs an appointment; `/check-fund-payment`, before a payment to the fund is taken; and `/report-waiting-transfers`.

## PostgreSQL on the Compute Engine VM

The install, both servers on one Debian 13 worker VM, is the operator
guide, `guides/operator-guide.md`, kept beside the repos in the testnet folder:
the VM and its packages, Cloud KMS, the user
`anos` and the two clones under `/opt/anos`, `make-keys` in each repo, the
databases, the registry row and the systemd units, in the order of the
onboarding visit. `scripts/bootstrap-worker.sh`, run on the worker over SSH
with the line below, does steps 4, 6, 7, 8 and 10 of the guide and every
update, both servers, and is run again with nothing after the script name
once the registry row is in:

```bash
curl -fsSLO https://raw.githubusercontent.com/Anosphere/anosvalidator/main/scripts/bootstrap-worker.sh && sudo sh bootstrap-worker.sh --id <N> --home-x25519 <64 hex> --home-mlkem <3136 hex> --signing-key <66 hex>
```

## Old papers

`docs/schemas.md` was the specification until December 2026, `docs/build-plan.md` tells how the first build went, and `docs/attestation-schema.md` is an early proposal for the attestations. All three are frozen: nothing is added to them, and where they and the code differ, the code is right.
