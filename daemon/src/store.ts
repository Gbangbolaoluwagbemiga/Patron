// store.ts — SQLite persistence for the daemon: tasks, decisions, and payments.
// Uses node:sqlite (built in, no native compile step — important since this
// daemon may get deployed to Railway/Fly under time pressure and a native
// better-sqlite3 build failing on a foreign platform is exactly the kind of
// thing that eats the last day before submission).
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import { chainId } from "./config.js";

const DATA_DIR = path.join(process.cwd(), "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, "patron.db"));

db.exec(`
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    escrow_id TEXT,
    instruction TEXT NOT NULL,
    client_type TEXT NOT NULL,
    status TEXT NOT NULL,
    brief_json TEXT,
    created_at INTEGER NOT NULL,
    -- Who commissioned this, when we know. SecureFlow requires Patron to be the
    -- escrow depositor (only the depositor may approve milestones, and the whole
    -- product is that a machine approves them), so a refund lands with Patron
    -- rather than with the client. Recording the payer is what lets Patron pass
    -- it back — see /api/jobs/refund.
    client_address TEXT,
    -- WHICH CHAIN THIS COMMISSION LIVES ON.
    --
    -- Escrow ids are per-deployment counters, so "escrow 50" means a different
    -- job on every network — and on a network that has not reached 50 yet it
    -- means nothing at all. When this daemon moved from Arc testnet to Arc
    -- mainnet it inherited 31 testnet rows and began escalating and reclaiming
    -- all of them against mainnet every cycle, forever, because nothing in the
    -- row said where it came from.
    --
    -- Nullable on purpose: rows written before this column existed are backfilled
    -- below, and a NULL that slips through is treated as "not this chain" rather
    -- than silently swept.
    chain_id INTEGER
  );

  CREATE TABLE IF NOT EXISTS decisions (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    type TEXT NOT NULL,
    reasoning TEXT NOT NULL,
    target TEXT,
    score REAL,
    timestamp INTEGER NOT NULL
  );

  -- Who put money INTO the treasury, and who has taken any back out.
  --
  -- The treasury is one pooled wallet: anyone can send to it and Patron spends
  -- from it to fund escrows. Without this table a depositor's contribution is
  -- indistinguishable from anyone else's the moment it lands, so there is
  -- nothing to show them and nothing to bound a withdrawal by.
  --
  -- tx_hash is UNIQUE on purpose. A deposit is claimed by reporting a
  -- transaction, and without that constraint the same transaction could be
  -- reported ten times and credited ten times over.
  CREATE TABLE IF NOT EXISTS treasury_ledger (
    id TEXT PRIMARY KEY,
    party TEXT NOT NULL,               -- the depositor's address, lowercased
    direction TEXT NOT NULL,           -- 'deposit' | 'withdrawal' | 'spend' | 'refund'
    amount_usdc TEXT NOT NULL,
    tx_hash TEXT UNIQUE,
    timestamp INTEGER NOT NULL,
    -- WHICH NETWORK THIS MONEY WAS ON. See addLedgerChainId below.
    chain_id INTEGER
  );

  -- Clients who want their commissions followed in a chat.
  --
  -- A client is identified only by a wallet address, so there was nowhere to
  -- send anything: the freelancer got pushed at every step and the person who
  -- PAID had to keep refreshing a page. This maps an address to a chat.
  --
  -- Deliberately NOT signature-gated. Everything it can tell you — applicants,
  -- scores, the hire, the delivered file — is already public on /decisions and
  -- /jobs, so subscribing to an address leaks nothing that isn't. Requiring a
  -- signature would buy no privacy and cost the one thing this feature is for,
  -- which is being trivially easy to turn on.
  CREATE TABLE IF NOT EXISTS client_watchers (
    address TEXT NOT NULL,
    channel TEXT NOT NULL,
    channel_ref TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (address, channel, channel_ref)
  );

  CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    direction TEXT NOT NULL,      -- 'in' (x402 commission) | 'out' (x402 buy) | 'escrow_lock' | 'escrow_release'
    escrow_id TEXT,
    amount_usdc TEXT NOT NULL,
    counterparty TEXT,
    tx_hash TEXT,
    reason TEXT,
    timestamp INTEGER NOT NULL
  );

  -- Every work review, per milestone, in order. This backs the escalation
  -- counter: shouldEscalateToHuman() needs the FULL rejection history for a
  -- milestone, and it used to live in an in-memory Map — so a daemon restart
  -- (or any Railway redeploy) silently reset someone's revision count to zero
  -- and handed them unlimited extra rounds. Persisted here so a redeploy
  -- mid-dispute can't quietly extend a revision cycle forever.
  CREATE TABLE IF NOT EXISTS review_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    escrow_id TEXT NOT NULL,
    milestone_index TEXT NOT NULL,
    review_json TEXT NOT NULL,
    timestamp INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS review_history_milestone
    ON review_history (escrow_id, milestone_index);

  CREATE TABLE IF NOT EXISTS poller_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  -- The managed-worker layer. One row per human who has joined the guild.
  --
  -- handle:   what they call themselves; the only thing they have to choose.
  -- channel:  which door they came through ('web' | 'telegram'), so a notifier
  --           knows how to reach them. Not a separate table — a person is a
  --           person regardless of surface.
  -- wallet_*: a real Circle MPC wallet Patron provisioned FOR them. Patron
  --           signs on their instruction; no key exists anywhere to export.
  -- mode:     'managed' (Patron signs) | 'own' (they signed up with their own
  --           address and sign for themselves — Patron only notifies).
  CREATE TABLE IF NOT EXISTS workers (
    id TEXT PRIMARY KEY,
    handle TEXT NOT NULL,
    channel TEXT NOT NULL,
    channel_ref TEXT,
    skills TEXT,
    wallet_id TEXT,
    wallet_address TEXT,
    mode TEXT NOT NULL DEFAULT 'managed',
    created_at INTEGER NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS workers_channel_ref
    ON workers (channel, channel_ref) WHERE channel_ref IS NOT NULL;
  CREATE INDEX IF NOT EXISTS workers_address ON workers (wallet_address);
`);

/**
 * One handle, one worker.
 *
 * Handles were never unique and were never looked up, so nobody could enter
 * someone else's account by typing their name — the session key is a UUID.
 * But two workers called "cdev" in a public decision ledger is unreadable,
 * and a name that carries a reputation is worth squatting.
 *
 * NOCASE, because "Cdev" and "cdev" are the same name to every human reading
 * the ledger, and a uniqueness rule that disagrees with its readers is not
 * protecting anything.
 *
 * Created separately from the table above, and tolerantly: a database that
 * already holds duplicates would fail the CREATE and take the daemon down on
 * boot. Better to run without the constraint and say so loudly than to refuse
 * to start.
 */
function addHandleUniqueness() {
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS workers_handle ON workers (handle COLLATE NOCASE)`);
  } catch {
    const dupes = db
      .prepare(
        `SELECT handle, COUNT(*) n FROM workers GROUP BY handle COLLATE NOCASE HAVING n > 1 ORDER BY n DESC`,
      )
      .all() as { handle: string; n: number }[];
    console.warn(
      `[store] handles are NOT unique: ${dupes.map((d) => `${d.handle}×${d.n}`).join(", ")}. ` +
        `Rename or remove the duplicates and restart to enforce it.`,
    );
  }
}
addHandleUniqueness();

/** Case-insensitive, because that is how the uniqueness rule is enforced. */
export function getWorkerByHandle(handle: string): WorkerRow | null {
  const r = db.prepare(`SELECT * FROM workers WHERE handle = ? COLLATE NOCASE`).get(handle.trim()) as any;
  return r ? toWorker(r) : null;
}

/**
 * Every worker that proved this Concordium account.
 *
 * Plural deliberately. A worker row is not unique per account — the same
 * person can verify more than one worker, and three did so during testing.
 * Returning one of them silently would hand someone back an account that
 * happens to sort first, so the caller is made to deal with the ambiguity.
 */
export function workersByConcordiumAccount(account: string): WorkerRow[] {
  const rows = db
    .prepare(`SELECT * FROM workers WHERE concordium_account = ? ORDER BY verified_at DESC`)
    .all(account) as any[];
  return rows.map(toWorker);
}

// ── Schema migration ────────────────────────────────────────────────────────
// Older databases predate client_address. CREATE TABLE IF NOT EXISTS will not add
// a column to a table that already exists, and the deployed daemon runs on a
// persistent volume that is never rebuilt — so without this, the first query
// after deploy throws on a column that only exists on fresh installs.
try {
  db.exec(`ALTER TABLE tasks ADD COLUMN client_address TEXT`);
  console.log("[store] added tasks.client_address");
} catch {
  // already present — the normal case on every boot after the first
}

// ── One-time repairs ────────────────────────────────────────────────────────
// Guarded by a marker table so each runs exactly once per database, ever. The
// completed-task re-check in particular MUST NOT run on every boot: it would
// hand every finished job back to the poller on each restart and re-broadcast
// its completion, so the command center would replay old jobs finishing every
// time the daemon redeployed.
db.exec(`CREATE TABLE IF NOT EXISTS applied_repairs (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);`);

/**
 * Add tasks.chain_id to databases created before it existed, and say which
 * chain the rows already in them came from.
 *
 * CREATE TABLE IF NOT EXISTS does nothing to a table that is already there, and
 * the deployed database lives on a persistent volume that is never rebuilt — so
 * without this, production keeps a schema the code no longer matches.
 *
 * The backfill names Arc testnet (5042002) because that is where every row
 * written before this column existed was created: the daemon ran there from
 * August until the mainnet cutover on 2026-10-15. On a fresh database there are
 * no rows and this is a no-op, so it cannot mislabel anything.
 */
const ARC_TESTNET_CHAIN_ID = 5042002;

/**
 * Stamp the treasury ledger with its network, and scope every read to the one
 * we are on.
 *
 * After the mainnet cutover this was the most dangerous row in the product.
 * The ledger still held a testnet history — $145.00 deposited, $76.73 claim —
 * while `withdrawable` was computed against the MAINNET treasury's real
 * balance. So the live site told a depositor:
 *
 *   "$76.73 is yours, but only $0.04 is in the treasury right now — the rest
 *    is locked in escrow against live commissions, and frees up as they settle."
 *
 * Every clause of that was false on mainnet. The $76.73 is testnet money that
 * will never free up, and the sentence reads as an escrow product that cannot
 * cover what it owes. A judge depositing $1 would have seen it.
 *
 * Backfilled to Arc testnet for the same reason tasks were: every entry
 * written before this column existed was created there.
 */
function addLedgerChainId(): void {
  const cols = db.prepare(`PRAGMA table_info(treasury_ledger)`).all() as { name: string }[];
  if (cols.some((c) => c.name === "chain_id")) return;
  db.exec(`ALTER TABLE treasury_ledger ADD COLUMN chain_id INTEGER`);

  /*
   * Split by WHEN, not by "everything so far was testnet".
   *
   * The first version of this backfill marked every unlabelled entry testnet,
   * which is right for the deployed database — twenty entries, all written in
   * August and September — and WRONG for any entry written after the cutover
   * but before this column existed. There was exactly one: a $0.10 mainnet
   * deposit credited by hand earlier the same day, which the blanket backfill
   * promptly hid from its own depositor.
   *
   * The daemon moved to Arc mainnet on 2026-10-15. Anything older than that is
   * testnet by construction; anything newer belongs to the chain this process
   * is configured for.
   */
  const CUTOVER_MS = Date.UTC(2026, 9, 15); // 15 Oct 2026, the mainnet cutover
  const old = db
    .prepare(`UPDATE treasury_ledger SET chain_id = ? WHERE chain_id IS NULL AND timestamp < ?`)
    .run(ARC_TESTNET_CHAIN_ID, CUTOVER_MS);
  const recent = db
    .prepare(`UPDATE treasury_ledger SET chain_id = ? WHERE chain_id IS NULL AND timestamp >= ?`)
    .run(chainId, CUTOVER_MS);
  console.log(
    `[store] added treasury_ledger.chain_id — ${old.changes} pre-cutover entr(ies) marked Arc testnet, ` +
      `${recent.changes} marked chain ${chainId}`,
  );
}

function addChainIdColumn(): void {
  const cols = db.prepare(`PRAGMA table_info(tasks)`).all() as { name: string }[];
  if (cols.some((c) => c.name === "chain_id")) return;
  db.exec(`ALTER TABLE tasks ADD COLUMN chain_id INTEGER`);
  const filled = db.prepare(`UPDATE tasks SET chain_id = ? WHERE chain_id IS NULL`).run(ARC_TESTNET_CHAIN_ID);
  console.log(`[store] added tasks.chain_id and marked ${filled.changes} pre-cutover task(s) as Arc testnet (${ARC_TESTNET_CHAIN_ID})`);
}
/**
 * Concordium identity columns on workers.
 *
 * Additive and nullable, because the 26 people already earning through Patron
 * signed up before this layer existed and must not be locked out of work they
 * are mid-way through. An unverified worker is not a rejected worker — the
 * absence of a verification is the absence of a measurement, not a finding
 * against them. Same rule as an unreadable cover letter.
 *
 *   concordium_account  base58 account they proved control of
 *   concordium_badge    CIS-8004 token address, when they also carry a badge
 *   verified_at         when the proof was accepted, ms
 *   verified_proved     JSON array of what was proven, in words. NEVER the
 *                       underlying attributes: Patron stores that someone is
 *                       over 18, never their date of birth. The moment we keep
 *                       the attribute we are a data controller, which is the
 *                       outcome this whole design exists to avoid.
 */
function addWorkerIdentityColumns(): void {
  const cols = db.prepare(`PRAGMA table_info(workers)`).all() as { name: string }[];
  const have = new Set(cols.map((c) => c.name));
  const wanted: [string, string][] = [
    ["concordium_account", "TEXT"],
    ["concordium_badge", "TEXT"],
    ["verified_at", "INTEGER"],
    ["verified_proved", "TEXT"],
  ];
  let added = 0;
  for (const [name, type] of wanted) {
    if (have.has(name)) continue;
    db.exec(`ALTER TABLE workers ADD COLUMN ${name} ${type}`);
    added++;
  }
  if (added > 0) console.log(`[store] added ${added} Concordium identity column(s) to workers`);
}

/**
 * Agents may hold a seat — but the seat belongs to the human behind them.
 *
 * An agent can hold a Concordium account and a CIS-8004 badge, so it can be
 * identified and can sign a ruling exactly as a person does. What it cannot do
 * is be answerable: the answerable party is whoever owns the badge. So an
 * agent arbiter stores TWO accounts, and they do different jobs.
 *
 *   signing_account     — whose signature authenticates a vote. The agent's
 *                         own account, so it can rule autonomously.
 *   concordium_account  — who is answerable, and the key the unique index is
 *                         already on. For an agent this is the BADGE OWNER.
 *
 * Putting the owner in the existing unique column is the whole safeguard. One
 * person running three agents collapses to one row and therefore one seat, and
 * conflict exclusion — which already compares concordium_account — keeps
 * working unchanged. A human who also runs an agent does not get two seats
 * either, which is the correct answer and falls out for free.
 */
function addArbiterKindColumns() {
  const cols = db.prepare(`PRAGMA table_info(arbiters)`).all() as { name: string }[];
  const have = new Set(cols.map((c) => c.name));
  const wanted: [string, string][] = [
    ["kind", "TEXT NOT NULL DEFAULT 'human'"],
    ["badge", "TEXT"],
    ["signing_account", "TEXT"],
  ];
  let added = 0;
  for (const [name, type] of wanted) {
    if (have.has(name)) continue;
    db.exec(`ALTER TABLE arbiters ADD COLUMN ${name} ${type}`);
    added++;
  }
  if (added > 0) {
    /* Existing rows are humans, who sign with the account they proved. */
    db.exec(`UPDATE arbiters SET signing_account = concordium_account WHERE signing_account IS NULL`);
    console.log(`[store] added ${added} arbiter kind column(s)`);
  }
}

addChainIdColumn();
addLedgerChainId();
addWorkerIdentityColumns();
/* addArbiterKindColumns() is NOT called here: the arbiters table it alters is
   created further down this file. On an existing database the table happens to
   be there already and the call appears to work; on a FRESH one it throws
   "no such table: arbiters" before the daemon can serve a request. It is
   called immediately after the CREATE TABLE instead. */

/**
 * ── Disputes, judged by people who can be found ─────────────────────────────
 *
 * An arbiter is someone anonymous deciding who gets other people's money,
 * which is exactly the accountability hole this whole layer exists to close.
 * So an arbiter must hold a proved Concordium identity, every vote is signed
 * by the account that proved it, and the panel is drawn by a seed Patron does
 * not choose.
 *
 * Votes are stored with their signature and the challenge they answered, so a
 * ruling is non-repudiable: an arbiter cannot later say the vote was not
 * theirs, and Patron cannot invent one on their behalf.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS arbiters (
    id TEXT PRIMARY KEY,
    handle TEXT NOT NULL,
    worker_id TEXT,                     -- the worker row whose verification they used
    concordium_account TEXT NOT NULL,   -- the identity that must not be conflicted
    proved TEXT NOT NULL,               -- JSON array of sentences, never attributes
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS arbiters_account ON arbiters (concordium_account);

  /*
   * Removing an arbiter, by the people who sit beside them.
   *
   * A seat that can only be granted is a seat nobody can lose, and an arbiter
   * who starts ruling for whoever pays them is then a permanent fixture of a
   * system whose whole claim is that no single party decides. Patron must not
   * be the one to remove them either — an agent that can unseat the judges of
   * disputes over money it holds has simply moved the power it was supposed
   * to have given away.
   *
   * So the pool removes its own: any seated arbiter may open a motion, every
   * OTHER arbiter may rule on it, and a majority of those eligible carries.
   * The accused never votes on their own motion.
   *
   * Removal sets arbiters.active = 0 rather than deleting the row. Their past
   * rulings stay on the public record with their name on them: a record that
   * edits itself when someone falls out of favour is not a record.
   */
  CREATE TABLE IF NOT EXISTS arbiter_removals (
    id TEXT PRIMARY KEY,
    arbiter_id TEXT NOT NULL,           -- the seat in question
    opened_by TEXT NOT NULL,            -- arbiter id of the mover
    reason TEXT NOT NULL,
    status TEXT NOT NULL,               -- 'open' | 'carried' | 'rejected'
    opened_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS arbiter_removals_arbiter ON arbiter_removals (arbiter_id);
  /* One OPEN motion per arbiter at a time: re-opening until it passes is how
     a majority requirement becomes a formality. */
  CREATE UNIQUE INDEX IF NOT EXISTS arbiter_removals_one_open
    ON arbiter_removals (arbiter_id) WHERE status = 'open';

  CREATE TABLE IF NOT EXISTS arbiter_removal_votes (
    id TEXT PRIMARY KEY,
    removal_id TEXT NOT NULL,
    voter_id TEXT NOT NULL,             -- arbiter id
    support INTEGER NOT NULL,           -- 1 remove, 0 keep
    reasoning TEXT NOT NULL,
    challenge TEXT NOT NULL,
    signature TEXT NOT NULL,            -- JSON, as the wallet returned it
    cast_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS arbiter_removal_votes_one_each
    ON arbiter_removal_votes (removal_id, voter_id);

  /*
   * Invites.
   *
   * Enrolment used to be open to anyone holding a proved identity, on the
   * argument that a marketplace able to appoint its own judges has separated
   * nothing. That argument is sound at scale and wrong at this size: with a
   * panel of three and a pool of three, enrolling GUARANTEES a seat, so an
   * open door is an open door to a vote on other people's money.
   *
   * So the pool is invited while it is small. This is a weaker claim than the
   * one the code made before, and the UI has to say so: Patron still does not
   * pick the panel, but it does, for now, pick who is eligible. A code is
   * single-use and is burned against the account that redeemed it, so one
   * code cannot seat two arbiters.
   */
  CREATE TABLE IF NOT EXISTS arbiter_invites (
    code TEXT PRIMARY KEY,
    note TEXT,
    created_at INTEGER NOT NULL,
    used_at INTEGER,
    used_by_account TEXT
  );

  CREATE TABLE IF NOT EXISTS disputes (
    id TEXT PRIMARY KEY,
    escrow_id TEXT NOT NULL,
    milestone_index INTEGER NOT NULL DEFAULT 0,
    chain_id INTEGER,
    raised_by TEXT NOT NULL,            -- 'contractor' | 'client' | 'patron'
    raised_by_address TEXT,
    reason TEXT NOT NULL,
    contractor_address TEXT,
    client_address TEXT,
    status TEXT NOT NULL,               -- 'voting' | 'resolved' | 'abandoned'
    outcome TEXT,                       -- 'release' | 'refund' | 'split'
    seed_block_hash TEXT,               -- the Concordium block that drew the panel
    seed_block_height TEXT,
    panel TEXT NOT NULL,                -- JSON array of arbiter ids
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS disputes_escrow ON disputes (escrow_id);

  /*
   * Statements: the other side of the story.
   *
   * A panel used to see exactly one thing — the sentence the person who raised
   * the dispute wrote about it. Three people then decided where the money went
   * on an account nobody had answered. "Hear the other side" is the oldest
   * rule in adjudication and the record could not hold one.
   *
   * Every statement is signed by a Concordium account, for the same reason
   * rulings are: an anonymous submission to a panel is worth nothing, and
   * Patron must not be able to invent one on someone's behalf.
   *
   * No threading, no replies. A hearing needs ordering rules, a close, and a
   * moderator; a record of what each side says needs none of that, and the
   * unfairness being fixed here is one-sidedness, not lack of conversation.
   */
  /*
   * Notifications, addressed to a WALLET rather than a channel.
   *
   * Patron treated "notify someone" and "send a Telegram message" as the
   * same act, so notifyWorkerByAddress ended with
   *
   *     if (worker.channel === "telegram") send(...)
   *
   * and silently dropped everything for anyone who joined on the web. Hired,
   * approved, revision requested, paid, disputed — a web contractor had
   * never received one of them, and nothing anywhere said so.
   *
   * So the notification is stored first and delivered second. Telegram
   * becomes one channel out of two; the in-app inbox is the one that always
   * works, because it needs nothing from the recipient.
   *
   * Addressed by Arc address because that is the identifier every call site
   * already has — escrow events carry a wallet, not a person.
   */
  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    address TEXT NOT NULL,              -- lower-cased Arc address of the recipient
    kind TEXT NOT NULL,                 -- 'hired' | 'reviewed' | 'paid' | 'dispute' | ...
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    href TEXT,                          -- where to go to act on it
    escrow_id TEXT,
    created_at INTEGER NOT NULL,
    read_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS notifications_address ON notifications (address, created_at DESC);

  CREATE TABLE IF NOT EXISTS dispute_statements (
    id TEXT PRIMARY KEY,
    dispute_id TEXT NOT NULL,
    account TEXT NOT NULL,              -- the Concordium account that signed
    handle TEXT,                        -- display only, resolved when written
    role TEXT NOT NULL,                 -- 'contractor' | 'client'
    body TEXT NOT NULL,
    evidence TEXT NOT NULL,             -- JSON array of URLs
    challenge TEXT NOT NULL,
    signature TEXT NOT NULL,
    filed_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS dispute_statements_dispute ON dispute_statements (dispute_id);

  CREATE TABLE IF NOT EXISTS dispute_votes (
    id TEXT PRIMARY KEY,
    dispute_id TEXT NOT NULL,
    arbiter_id TEXT NOT NULL,
    verdict TEXT NOT NULL,              -- 'release' | 'refund' | 'split'
    reasoning TEXT NOT NULL,
    challenge TEXT NOT NULL,            -- what they signed
    signature TEXT NOT NULL,            -- JSON, as returned by the wallet
    cast_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS dispute_votes_one_each ON dispute_votes (dispute_id, arbiter_id);
`);



function repairOnce(name: string, run: () => void): void {
  const done = db.prepare(`SELECT 1 FROM applied_repairs WHERE name = ?`).get(name);
  if (done) return;
  run();
  db.prepare(`INSERT INTO applied_repairs (name, applied_at) VALUES (?, ?)`).run(name, Date.now());
}

/* Now that `arbiters` exists. See the note beside the other migrations. */
addArbiterKindColumns();

/**
 * A task with an open dispute IS disputed.
 *
 * These are two tables and nothing kept them agreeing: a dispute could be
 * open for hours while the task row still said "active", so the contractor's
 * page offered "send your work" on a job a panel was ruling on, and the
 * poller kept auto-reviewing it. raiseDispute now sets it, but rows raised
 * before that change — and any future drift — are reconciled here, on every
 * boot, because an invariant that only holds for new rows is not an
 * invariant.
 */
function reconcileDisputedTasks() {
  const r = db
    .prepare(
      `UPDATE tasks SET status = 'disputed'
        WHERE status NOT IN ('disputed','cancelled','refunded','completed')
          AND escrow_id IN (SELECT escrow_id FROM disputes WHERE status = 'voting')`,
    )
    .run();
  if (r.changes > 0) console.log(`[store] marked ${r.changes} task(s) disputed to match an open dispute`);
}
reconcileDisputedTasks();

/**
 * split_bps on an existing dispute_votes table.
 *
 * Rulings cast before a split had a divisor keep NULL, which reads exactly as
 * what it is: that arbiter never named a share. splitShareBps() treats an
 * empty set as an even divide, so an old split still settles rather than
 * becoming unexecutable.
 */
function addSplitShareColumn() {
  const cols = db.prepare(`PRAGMA table_info(dispute_votes)`).all() as { name: string }[];
  if (cols.length > 0 && !cols.some((c) => c.name === "split_bps")) {
    db.exec(`ALTER TABLE dispute_votes ADD COLUMN split_bps INTEGER`);
    console.log("[store] added split_bps to dispute_votes");
  }
}
addSplitShareColumn();

/**
 * Reconstruct deliveries that were never written down.
 *
 * Until work_submitted existed, the log recorded Patron REVIEWING work but
 * never the work arriving — so a reviewed job read: hired, then revision
 * requested, and a reader reasonably concluded the contractor had submitted
 * nothing and Patron had rejected thin air.
 *
 * A review is proof a delivery happened: Patron cannot count 181 words in a
 * file that does not exist. So where a task has a review and no submission,
 * one is reconstructed FROM that review and timestamped one second before it.
 *
 * Three deliberate constraints, because writing into "every decision the
 * guild master ever made, verbatim" is the one thing that could turn that
 * claim into a lie:
 *
 *   - the row says in its own text that it was reconstructed, and from what.
 *     A judge reading the log is told, not shown a seamless fiction.
 *   - it claims only what the review already proves — that work arrived. It
 *     does not invent the delivery text or a transaction hash.
 *   - it is keyed on the review's id, so re-running this on every boot can
 *     never produce a second copy.
 */
export function backfillMissingSubmissions() {
  const reviews = db
    .prepare(
      `SELECT id, task_id, MIN(timestamp) AS timestamp, target FROM decisions
        WHERE type IN ('work_approved','work_rejected','revision_requested')
          AND task_id <> ''
          AND task_id NOT IN (SELECT task_id FROM decisions WHERE type = 'work_submitted')
        GROUP BY task_id`,
    )
    .all() as { id: string; task_id: string; timestamp: number; target: string | null }[];

  let wrote = 0;
  for (const r of reviews) {
    const id = `backfill-submitted-${r.id}`;
    const existing = db.prepare(`SELECT 1 FROM decisions WHERE id = ?`).get(id);
    if (existing) continue;
    db.prepare(
      `INSERT INTO decisions (id, task_id, type, reasoning, target, score, timestamp)
       VALUES (?, ?, 'work_submitted', ?, ?, NULL, ?)`,
    ).run(
      id,
      r.task_id,
      `Work was delivered on commission ${r.task_id}. This entry is reconstructed, not original: ` +
        `Patron reviewed a delivery here before it recorded deliveries, so the arrival itself went ` +
        `unlogged. The review that follows is the evidence it happened — Patron cannot assess work ` +
        `that was never sent. The delivery text and its transaction hash are not recoverable and are ` +
        `deliberately not invented here.`,
      r.target,
      r.timestamp - 1000,
    );
    wrote++;
  }
  if (wrote > 0) console.log(`[store] reconstructed ${wrote} missing work_submitted entr(ies)`);
}
backfillMissingSubmissions();

// ── Repair of rows written by three now-fixed bugs ──────────────────────────
// Both fixes above stop BAD rows being written from here on, but a database
// that already has them (including the deployed one, which sits on a
// persistent volume and is never rebuilt) would keep showing them forever.
// Both WHERE clauses are deliberately narrow, and both log what they touched
// rather than repairing silently.
repairOnce("2026-08-remove-phantom-payments-and-stranded-tasks", () => {
  // 1. Payments that were never payments. The direction ternary used to fall
  //    through to "escrow_lock" for ANY event carrying a txHash, so accepting
  //    an applicant / requesting a revision / escalating a dispute all got
  //    filed as money movements — always with an empty amount, since no money
  //    moved. Real transactions, but not payments.
  const phantom = db
    .prepare(
      `DELETE FROM payments
        WHERE direction = 'escrow_lock'
          AND (amount_usdc IS NULL OR amount_usdc = '')
          AND reason NOT IN ('job_posted', 'payment_released', 'portfolio_verified', 'x402_hire_fee')`,
    )
    .run();
  if (phantom.changes) console.log(`[store] removed ${phantom.changes} phantom payment row(s) — see the payment-direction fix`);

  // 2. Jobs stranded mid-brief. runHireFlow inserted the row as "briefing"
  //    before calling the LLM and opening escrow; if either threw, nothing
  //    ever moved the row on. No escrow id means no commission was ever
  //    opened, so these are failures, and counting them as in-progress
  //    overstated the amount of live work.
  const stranded = db
    .prepare(`UPDATE tasks SET status = 'failed' WHERE status = 'briefing' AND escrow_id IS NULL AND created_at < ?`)
    .run(Date.now() - 10 * 60 * 1000);
  if (stranded.changes) console.log(`[store] marked ${stranded.changes} stranded briefing task(s) as failed`);

  // 3. Jobs marked complete on a partial payout. Completion was briefly derived
  //    from the milestone list the subgraph returns, but the subgraph only
  //    indexes milestones that have been interacted with — so a 3-milestone job
  //    with its first milestone approved came back as a one-element, all-approved
  //    list and was declared finished with two thirds of the budget unpaid.
  //    Rather than guess which rows are affected (that needs subgraph reads this
  //    module has no business making at import time), hand every completed job
  //    back to the poller: it re-derives completion against the brief's real
  //    milestone count on its next pass and re-marks the genuinely finished ones
  //    within a cycle.
  const recheck = db.prepare(`UPDATE tasks SET status = 'active' WHERE status = 'completed' AND escrow_id IS NOT NULL`).run();
  if (recheck.changes) console.log(`[store] re-queued ${recheck.changes} completed task(s) for completion re-check`);
});

repairOnce("2026-08-clear-stranded-scoring-markers", () => {
  // The poller used to write its "already scored N applicants" marker BEFORE
  // doing the scoring, so a job whose only attempt failed (a rate limit, a
  // timeout) kept a marker claiming work that never happened and was skipped
  // forever after. The ordering is fixed going forward, but a database that
  // already holds one of those markers stays stuck on its own.
  //
  // Narrow by construction: only jobs still sitting at 'posted' that have no
  // decision rows at all. A job with any decision was genuinely scored, and a
  // job past 'posted' has moved on regardless.
  const cleared = db
    .prepare(
      `DELETE FROM poller_state
        WHERE key LIKE 'scored_applications:%'
          AND SUBSTR(key, LENGTH('scored_applications:') + 1) IN (
            SELECT t.escrow_id FROM tasks t
             WHERE t.status = 'posted' AND t.escrow_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.task_id = t.escrow_id)
          )`,
    )
    .run();
  if (cleared.changes) console.log(`[store] cleared ${cleared.changes} stranded scoring marker(s) — those jobs will be scored on the next poll`);
});

repairOnce("2026-08-dedupe-rescored-decisions-v2", () => {
  // The poller's scored-applicant counter was in-memory, so each restart made it
  // re-score every open job. Escrow #31 held 27 rows for 3 applicants.
  //
  // Text-matching can't find these: the model reworded every re-score, so all 27
  // reasonings are byte-distinct while describing the same three verdicts. The
  // real key is (job, applicant) — an applicant is scored once per job, verified
  // once, and hired once.
  //
  // Scoped deliberately to those three types. work_approved / work_rejected /
  // escalated legitimately repeat for the same freelancer on the same job —
  // that IS the revision cycle — and must not be collapsed.
  // Grouped on rowid, not id: `decisions.id` is a random UUID, so MIN(id) would
  // pick the lexicographically smallest rather than the one written first.
  const dupes = db
    .prepare(
      `DELETE FROM decisions
        WHERE type IN ('application_scored', 'portfolio_verified', 'applicant_accepted')
          AND rowid NOT IN (
            SELECT MIN(rowid) FROM decisions
             WHERE type IN ('application_scored', 'portfolio_verified', 'applicant_accepted')
             GROUP BY task_id, type, COALESCE(target, '')
          )`,
    )
    .run();
  if (dupes.changes) console.log(`[store] removed ${dupes.changes} re-scored duplicate decision row(s)`);
});

export interface TaskRow {
  id: string;
  escrowId: string | null;
  instruction: string;
  clientType: "agent" | "human";
  status: string;
  briefJson: string | null;
  createdAt: number;
  /** The address that commissioned this, when known — the refund destination. */
  clientAddress?: string | null;
  /** The chain this commission's escrow id belongs to. */
  chainId?: number | null;
}

export function insertTask(task: Omit<TaskRow, "createdAt">): void {
  db.prepare(
    `INSERT INTO tasks (id, escrow_id, instruction, client_type, status, brief_json, created_at, client_address, chain_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    task.id,
    task.escrowId,
    task.instruction,
    task.clientType,
    task.status,
    task.briefJson,
    Date.now(),
    task.clientAddress ?? null,
    chainId,
  );
}

export function updateTaskStatus(id: string, status: string, escrowId?: string): void {
  if (escrowId) {
    db.prepare(`UPDATE tasks SET status = ?, escrow_id = ? WHERE id = ?`).run(status, escrowId, id);
  } else {
    db.prepare(`UPDATE tasks SET status = ? WHERE id = ?`).run(status, id);
  }
}

export function updateTaskBrief(id: string, briefJson: string): void {
  db.prepare(`UPDATE tasks SET brief_json = ? WHERE id = ?`).run(briefJson, id);
}

/** Column names to field names, in one place so every task query agrees. */
/**
 * The commission behind an escrow id, scoped to this chain.
 *
 * Escrow ids are per-deployment counters, so an unscoped lookup can return a
 * row from a different network that happens to share a number — the same
 * confusion the chain_id column exists to prevent.
 */
export function getTaskByEscrow(escrowId: string): TaskRow | null {
  const r = db
    .prepare(`SELECT * FROM tasks WHERE escrow_id = ? AND (chain_id IS NULL OR chain_id = ?) ORDER BY created_at DESC LIMIT 1`)
    .get(escrowId, chainId) as any;
  return r ? toTaskRow(r) : null;
}

function toTaskRow(r: any): TaskRow {
  return {
    id: r.id,
    escrowId: r.escrow_id,
    instruction: r.instruction,
    clientType: r.client_type,
    status: r.status,
    briefJson: r.brief_json,
    createdAt: r.created_at,
    clientAddress: r.client_address ?? null,
    chainId: r.chain_id ?? null,
  };
}

/**
 * Is this commission's escrow id meaningful on the chain we are talking to?
 *
 * Escrow ids are per-deployment counters, so a row from another network names a
 * different job — or, on a younger chain, no job at all. Every sweep that WRITES
 * (cancel, escalate, reclaim) must ask this first. A NULL answers false: an
 * unlabelled row is one we cannot place, and "do nothing" is the only safe
 * reading of that when the next step spends gas or moves money.
 */
export function isOnCurrentChain(task: TaskRow): boolean {
  return task.chainId === chainId;
}

export function listTasks(limit = 50): TaskRow[] {
  const rows = db.prepare(`SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?`).all(limit) as any[];
  return rows.map(toTaskRow);
}

export function recordDecision(d: {
  id: string;
  taskId: string;
  type: string;
  reasoning: string;
  target?: string;
  score?: number;
  timestamp: number;
}): void {
  db.prepare(
    `INSERT OR REPLACE INTO decisions (id, task_id, type, reasoning, target, score, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(d.id, d.taskId, d.type, d.reasoning, d.target ?? null, d.score ?? null, d.timestamp);
}

/**
 * Decisions, newest first.
 *
 * The offset matters more than it looks. This was capped at 100 with no way to
 * ask for anything older, and production was sitting at 98 — so within days
 * the ledger would have started dropping its own history off the bottom with
 * nothing on screen to say so. "Every decision the guild master has ever made,
 * verbatim" is the claim the whole project rests on; silently truncating it is
 * the one failure that turns that claim into a lie.
 */
export function listDecisions(limit = 100, offset = 0): any[] {
  return db.prepare(`SELECT * FROM decisions ORDER BY timestamp DESC LIMIT ? OFFSET ?`).all(limit, offset);
}

/** How many there are in total, so a reader knows what they're paging through. */
export function countDecisions(): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM decisions`).get() as { n: number };
  return Number(row?.n ?? 0);
}

export function recordPayment(p: {
  id: string;
  direction: "in" | "out" | "escrow_lock" | "escrow_release";
  escrowId?: string;
  amountUsdc: string;
  counterparty?: string;
  txHash?: string;
  reason?: string;
}): void {
  db.prepare(
    `INSERT INTO payments (id, direction, escrow_id, amount_usdc, counterparty, tx_hash, reason, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(p.id, p.direction, p.escrowId ?? null, p.amountUsdc, p.counterparty ?? null, p.txHash ?? null, p.reason ?? null, Date.now());
}

/**
 * Record a payment that a later pass might try to record again.
 *
 * recordPayment takes a fresh uuid every call, so a poller that re-settles the
 * same escrow writes the payout twice and the ledger doubles. This one is keyed
 * on a caller-supplied id, so re-running is a no-op.
 */
export function recordPaymentOnce(p: {
  id: string;
  direction: "in" | "out" | "escrow_lock" | "escrow_release";
  escrowId?: string;
  amountUsdc: string;
  counterparty?: string;
  txHash?: string;
  reason?: string;
}): void {
  db.prepare(
    `INSERT OR IGNORE INTO payments (id, direction, escrow_id, amount_usdc, counterparty, tx_hash, reason, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(p.id, p.direction, p.escrowId ?? null, p.amountUsdc, p.counterparty ?? null, p.txHash ?? null, p.reason ?? null, Date.now());
}

/** Who Patron hired for this escrow, per its own decision record. */
export function hiredFor(escrowId: string): string | null {
  const row = db
    .prepare(`SELECT target FROM decisions WHERE task_id = ? AND type = 'applicant_accepted' AND target IS NOT NULL ORDER BY timestamp DESC LIMIT 1`)
    .get(escrowId) as { target?: string } | undefined;
  return row?.target ?? null;
}

export function listPayments(limit = 100, offset = 0): any[] {
  return db.prepare(`SELECT * FROM payments ORDER BY timestamp DESC LIMIT ? OFFSET ?`).all(limit, offset);
}

export function countPayments(): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM payments`).get() as { n: number };
  return Number(row?.n ?? 0);
}

/**
 * Money in and money out, summed in SQL over EVERY row.
 *
 * The page headline reads "$X received from machines, $Y released to humans",
 * and it was computed by adding up whatever rows the browser happened to be
 * holding. Paginate that naively and the headline silently becomes "the totals
 * for page 3" — a ledger quoting a wrong total is worse than a ledger that is
 * merely long, so the totals have to come from the whole table, not the page.
 */
export function paymentTotals(): { in: number; out: number } {
  const row = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'in' THEN CAST(amount_usdc AS REAL) ELSE 0 END), 0) AS total_in,
         COALESCE(SUM(CASE WHEN direction = 'escrow_release' THEN CAST(amount_usdc AS REAL) ELSE 0 END), 0) AS total_out
       FROM payments`,
    )
    .get() as { total_in: number; total_out: number };
  return { in: Number(row?.total_in ?? 0), out: Number(row?.total_out ?? 0) };
}

/**
 * Commissions for the public board — everything EXCEPT rows that never opened
 * an escrow.
 *
 * The board filtered "failed" out in the browser, which is fine when you hold
 * every row and wrong the moment you page: the server would send 20, the page
 * would drop 3, and the reader would get a short page under a control that
 * promised 20 of 60. Excluded in SQL so the count and the page agree.
 */
export function listCommissions(limit = 20, offset = 0): TaskRow[] {
  const rows = db
    .prepare(`SELECT * FROM tasks WHERE status != 'failed' ORDER BY created_at DESC LIMIT ? OFFSET ?`)
    .all(limit, offset) as any[];
  return rows.map(toTaskRow);
}

export function countCommissions(): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE status != 'failed'`).get() as { n: number };
  return Number(row?.n ?? 0);
}

// ── Review history (backs the escalation counter) ───────────────────────────
// Keyed by escrow + milestone. Stored as JSON because WorkReviewResult is the
// LLM's structured output and we want the whole thing back verbatim — the
// escalation decision reads `approved`, but the reasoning is what a human
// arbiter needs if it ever gets that far.

export function appendReview(escrowId: string, milestoneIndex: string, review: unknown): void {
  db.prepare(
    `INSERT INTO review_history (escrow_id, milestone_index, review_json, timestamp) VALUES (?, ?, ?, ?)`,
  ).run(escrowId, milestoneIndex, JSON.stringify(review), Date.now());
}

export function listReviews<T>(escrowId: string, milestoneIndex: string): T[] {
  const rows = db
    .prepare(`SELECT review_json FROM review_history WHERE escrow_id = ? AND milestone_index = ? ORDER BY id ASC`)
    .all(escrowId, milestoneIndex) as { review_json: string }[];
  return rows.map((r) => JSON.parse(r.review_json) as T);
}

/** Called once a milestone is approved — that cycle is closed, the next one starts fresh. */
export function clearReviews(escrowId: string, milestoneIndex: string): void {
  db.prepare(`DELETE FROM review_history WHERE escrow_id = ? AND milestone_index = ?`).run(escrowId, milestoneIndex);
}

// ── Poller state ────────────────────────────────────────────────────────────
// Small durable key/value for the background poller's dedup counters. These
// used to be in-memory Maps, which meant every daemon restart — including every
// Railway redeploy — made the poller forget what it had already done and score
// every open job's applicants again from scratch. Escrow #31 accumulated 27
// decision rows for 3 applicants, the same verdicts over and over, and each
// repeat was a real LLM call. Worse, a re-score can re-enter the hire path for
// a job that already has a freelancer.

export function getPollerInt(key: string): number | null {
  const row = db.prepare(`SELECT value FROM poller_state WHERE key = ?`).get(key) as { value: string } | undefined;
  if (!row) return null;
  const n = Number(row.value);
  return Number.isFinite(n) ? n : null;
}

// ── Workers (the managed-worker layer) ──────────────────────────────────────

export interface WorkerRow {
  id: string;
  handle: string;
  channel: "web" | "telegram";
  channelRef: string | null;
  skills: string | null;
  walletId: string | null;
  walletAddress: string | null;
  mode: "managed" | "own";
  createdAt: number;
  /** Concordium account whose control they proved, if any. */
  concordiumAccount: string | null;
  /** CIS-8004 badge token address, if they carry one. */
  concordiumBadge: string | null;
  /** When verification was accepted (ms), or null if never. */
  verifiedAt: number | null;
  /** What was proven, in words. Never the attribute values themselves. */
  verifiedProved: string[];
}

function toWorker(r: Record<string, unknown>): WorkerRow {
  return {
    id: r.id as string,
    handle: r.handle as string,
    channel: r.channel as "web" | "telegram",
    channelRef: (r.channel_ref as string | null) ?? null,
    skills: (r.skills as string | null) ?? null,
    walletId: (r.wallet_id as string | null) ?? null,
    walletAddress: (r.wallet_address as string | null) ?? null,
    mode: r.mode as "managed" | "own",
    createdAt: r.created_at as number,
    concordiumAccount: (r.concordium_account as string | null) ?? null,
    concordiumBadge: (r.concordium_badge as string | null) ?? null,
    verifiedAt: (r.verified_at as number | null) ?? null,
    /*
     * Parsed defensively. A malformed blob here must degrade to "we know
     * nothing" rather than throw, because this row is read on the hiring path
     * and a JSON error would take down scoring for every applicant, not just
     * the one with the bad row.
     */
    verifiedProved: (() => {
      const raw = r.verified_proved as string | null;
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.map(String) : [];
      } catch {
        return [];
      }
    })(),
  };
}

/**
 * A new worker is never verified, so the identity fields are not part of the
 * insert at all. Requiring callers to pass four nulls at every signup site
 * would be noise that invites someone to pass a non-null by mistake — the
 * only way a worker becomes verified is setWorkerVerification, after a proof
 * has actually been checked against the chain.
 */
export type NewWorker = Omit<
  WorkerRow,
  "createdAt" | "concordiumAccount" | "concordiumBadge" | "verifiedAt" | "verifiedProved"
>;

export function insertWorker(w: NewWorker): WorkerRow {
  db.prepare(
    `INSERT INTO workers (id, handle, channel, channel_ref, skills, wallet_id, wallet_address, mode, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(w.id, w.handle, w.channel, w.channelRef, w.skills, w.walletId, w.walletAddress, w.mode, Date.now());
  return getWorker(w.id)!;
}

export function getWorker(id: string): WorkerRow | null {
  const r = db.prepare(`SELECT * FROM workers WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  return r ? toWorker(r) : null;
}

/** Look a worker up by the door they came through — Telegram user id, or a web session handle. */
export function getWorkerByChannelRef(channel: string, channelRef: string): WorkerRow | null {
  const r = db.prepare(`SELECT * FROM workers WHERE channel = ? AND channel_ref = ?`).get(channel, channelRef) as
    | Record<string, unknown>
    | undefined;
  return r ? toWorker(r) : null;
}

/** Reverse lookup from an on-chain address — this is how an applicant seen on the
 *  subgraph is matched back to a person we can notify. */
export function getWorkerByAddress(address: string): WorkerRow | null {
  const r = db.prepare(`SELECT * FROM workers WHERE LOWER(wallet_address) = LOWER(?)`).get(address) as
    | Record<string, unknown>
    | undefined;
  return r ? toWorker(r) : null;
}

export function listWorkers(limit = 100): WorkerRow[] {
  return (db.prepare(`SELECT * FROM workers ORDER BY created_at DESC LIMIT ?`).all(limit) as Record<string, unknown>[]).map(
    toWorker,
  );
}

export function setWorkerWallet(id: string, walletId: string, walletAddress: string): void {
  db.prepare(`UPDATE workers SET wallet_id = ?, wallet_address = ? WHERE id = ?`).run(walletId, walletAddress, id);
}

export function setWorkerSkills(id: string, skills: string): void {
  db.prepare(`UPDATE workers SET skills = ? WHERE id = ?`).run(skills, id);
}

/** Graduation: a managed worker moves to their own wallet. Mode A is a ramp, not a trap. */
export function setWorkerOwnWallet(id: string, address: string): void {
  db.prepare(`UPDATE workers SET wallet_address = ?, wallet_id = NULL, mode = 'own' WHERE id = ?`).run(address, id);
}

/**
 * Record an accepted verification.
 *
 * Takes the WORDS of what was proven, never the attributes. "is 18 or older"
 * is a fact about a policy being met; a date of birth is personal data we
 * would then be obliged to protect, and holding it would defeat the point of
 * proving it in zero knowledge.
 */
export function setWorkerVerification(
  id: string,
  v: { account: string; badge?: string | null; proved: string[] },
): void {
  db.prepare(
    `UPDATE workers SET concordium_account = ?, concordium_badge = ?, verified_at = ?, verified_proved = ? WHERE id = ?`,
  ).run(v.account, v.badge ?? null, Date.now(), JSON.stringify(v.proved), id);
}

/** Drop a verification — a revoked credential, or a worker unlinking an account. */
export function clearWorkerVerification(id: string): void {
  db.prepare(
    `UPDATE workers SET concordium_account = NULL, concordium_badge = NULL, verified_at = NULL, verified_proved = NULL WHERE id = ?`,
  ).run(id);
}

/**
 * Is the holder of this Arc address a verified human?
 *
 * Returns null when we have no worker row at all, which is DIFFERENT from a
 * worker who exists and is unverified. A caller that collapses the two would
 * treat "someone who applied with their own wallet and we have never met" the
 * same as "someone who declined to verify", and only one of those is a choice
 * they made.
 */
export function verificationForAddress(
  address: string,
): { verified: boolean; account: string | null; badge: string | null; proved: string[]; at: number | null } | null {
  const w = getWorkerByAddress(address);
  if (!w) return null;
  return {
    verified: w.verifiedAt !== null && w.concordiumAccount !== null,
    account: w.concordiumAccount,
    badge: w.concordiumBadge,
    proved: w.verifiedProved,
    at: w.verifiedAt,
  };
}

export function setPollerInt(key: string, value: number): void {
  db.prepare(
    `INSERT INTO poller_state (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, String(value), Date.now());
}

// ── Treasury ledger ─────────────────────────────────────────────────────────

/** Record a verified deposit or a completed withdrawal. Returns false if the tx was already recorded. */
export function recordTreasuryEntry(e: {
  id: string;
  party: string;
  direction: "deposit" | "withdrawal" | "spend" | "refund";
  amountUsdc: string;
  txHash?: string;
}): boolean {
  try {
    db.prepare(
      `INSERT INTO treasury_ledger (id, party, direction, amount_usdc, tx_hash, timestamp, chain_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(e.id, e.party.toLowerCase(), e.direction, e.amountUsdc, e.txHash ?? null, Date.now(), chainId);
    return true;
  } catch {
    // UNIQUE(tx_hash) — this transaction has already been credited.
    return false;
  }
}

/**
 * What one party has put in, taken back out, and COMMITTED to commissions.
 *
 * Spends matter as much as withdrawals. A depositor who commissions $3 of work
 * has spent $3 of their own deposit — it is on its way to a freelancer. Leaving
 * it in their claim would let the same $3 be posted as a job and then also
 * withdrawn, which is the pot paying twice for one deposit.
 */
export function treasuryAccount(party: string): {
  deposited: number;
  withdrawn: number;
  spent: number;
  refunded: number;
  net: number;
} {
  const row = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'deposit'    THEN CAST(amount_usdc AS REAL) ELSE 0 END), 0) AS dep,
         COALESCE(SUM(CASE WHEN direction = 'withdrawal' THEN CAST(amount_usdc AS REAL) ELSE 0 END), 0) AS wdr,
         COALESCE(SUM(CASE WHEN direction = 'spend'      THEN CAST(amount_usdc AS REAL) ELSE 0 END), 0) AS spd,
         COALESCE(SUM(CASE WHEN direction = 'refund'     THEN CAST(amount_usdc AS REAL) ELSE 0 END), 0) AS ref
       FROM treasury_ledger WHERE party = ? AND chain_id = ?`,
    )
    .get(party.toLowerCase(), chainId) as { dep: number; wdr: number; spd: number; ref: number };
  const deposited = Number(row?.dep ?? 0);
  const withdrawn = Number(row?.wdr ?? 0);
  const spent = Number(row?.spd ?? 0);
  // Money committed to a job that came back — an arbiter splitting an escrow,
  // or a commission nobody qualified for. It was spent and then it wasn't, so
  // it has to return to what this client can commission or withdraw.
  const refunded = Number(row?.ref ?? 0);
  return { deposited, withdrawn, spent, refunded, net: Math.max(0, deposited - withdrawn - spent + refunded) };
}

export function treasuryEntries(party: string, limit = 50): any[] {
  return db
    .prepare(`SELECT * FROM treasury_ledger WHERE party = ? AND chain_id = ? ORDER BY timestamp DESC LIMIT ?`)
    .all(party.toLowerCase(), chainId, limit);
}

/** Everything every depositor still has a claim on, pooled. */
export function treasuryClaimsTotal(): number {
  const row = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'deposit'    THEN CAST(amount_usdc AS REAL) ELSE 0 END), 0) -
         COALESCE(SUM(CASE WHEN direction = 'withdrawal' THEN CAST(amount_usdc AS REAL) ELSE 0 END), 0) AS net
       FROM treasury_ledger WHERE chain_id = ?`,
    )
    .get(chainId) as { net: number };
  return Math.max(0, Number(row?.net ?? 0));
}

/**
 * Correct a treasury entry that was written from an unverified figure.
 *
 * Escrow #56 was credited a $2.50 "refund" inferred from the brief's milestone
 * split, while the contract said the arbiter had awarded $1.25. The client's
 * balance was wrong by the difference. Rewriting the row rather than posting a
 * second correcting entry, because a ledger that shows a refund and then a
 * mysterious adjustment is harder to trust than one that shows the right
 * number with the reason recorded in the code that fixed it.
 */
/**
 * Rewrite a ledger entry's amount. Returns true only when the figure actually
 * moved — SQLite counts a row as changed even when the new value is identical,
 * and a repair that reports success on every boot teaches you to ignore it.
 */
export function correctTreasuryEntry(txHash: string, amountUsdc: string): boolean {
  const r = db
    .prepare(`UPDATE treasury_ledger SET amount_usdc = ? WHERE tx_hash = ? AND CAST(amount_usdc AS REAL) != CAST(? AS REAL)`)
    .run(amountUsdc, txHash, amountUsdc);
  return Number(r.changes) > 0;
}

// ── Client watchers ─────────────────────────────────────────────────────────

export function watchClient(address: string, channel: string, channelRef: string): void {
  db.prepare(
    `INSERT OR REPLACE INTO client_watchers (address, channel, channel_ref, created_at) VALUES (?, ?, ?, ?)`,
  ).run(address.toLowerCase(), channel, channelRef, Date.now());
}

export function unwatchClient(channel: string, channelRef: string): number {
  return db.prepare(`DELETE FROM client_watchers WHERE channel = ? AND channel_ref = ?`).run(channel, channelRef).changes as number;
}

/** Every chat following this client address. */
export function watchersFor(address: string): { channel: string; channelRef: string }[] {
  return (
    db.prepare(`SELECT channel, channel_ref FROM client_watchers WHERE address = ?`).all(address.toLowerCase()) as any[]
  ).map((r) => ({ channel: r.channel, channelRef: r.channel_ref }));
}

/** What one chat is following, so /watching can answer honestly. */
export function watchedBy(channel: string, channelRef: string): string[] {
  return (
    db.prepare(`SELECT address FROM client_watchers WHERE channel = ? AND channel_ref = ?`).all(channel, channelRef) as any[]
  ).map((r) => r.address);
}

// ── Arbiters and disputes ───────────────────────────────────────────────────

export type ArbiterKind = "human" | "agent";

export interface ArbiterRow {
  id: string;
  handle: string;
  kind: ArbiterKind;
  workerId: string | null;
  /** Who is ANSWERABLE. For an agent, the owner of its badge. Unique. */
  concordiumAccount: string;
  /** Whose signature authenticates a vote. For an agent, the agent itself. */
  signingAccount: string;
  /** CIS-8004 badge, for an agent. Null for a person. */
  badge: string | null;
  proved: string[];
  active: boolean;
  createdAt: number;
}

function toArbiter(r: any): ArbiterRow {
  let proved: string[] = [];
  try {
    const p = JSON.parse(r.proved ?? "[]");
    proved = Array.isArray(p) ? p.map(String) : [];
  } catch {
    /* a malformed blob must not take down the panel draw */
  }
  return {
    id: r.id,
    handle: r.handle,
    kind: r.kind === "agent" ? "agent" : "human",
    workerId: r.worker_id ?? null,
    concordiumAccount: r.concordium_account,
    /* Rows written before agents existed have no signing_account; for a
       person it is the account they proved, which is what the migration
       backfilled and what this falls back to. */
    signingAccount: r.signing_account ?? r.concordium_account,
    badge: r.badge ?? null,
    proved,
    active: r.active === 1,
    createdAt: r.created_at,
  };
}

export function upsertArbiter(a: {
  id: string;
  handle: string;
  kind?: ArbiterKind;
  workerId?: string | null;
  concordiumAccount: string;
  signingAccount?: string;
  badge?: string | null;
  proved: string[];
}): ArbiterRow {
  /*
   * Keyed on the Concordium ACCOUNT, not on the handle or the worker row.
   * The account is the thing that cannot be minted for free, so it is the only
   * key under which "register again" must mean "the same arbiter" rather than
   * "a second seat on the panel".
   */
  db.prepare(
    `INSERT INTO arbiters (id, handle, kind, worker_id, concordium_account, signing_account, badge, proved, active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(concordium_account) DO UPDATE SET
       handle = excluded.handle,
       kind = excluded.kind,
       signing_account = excluded.signing_account,
       badge = excluded.badge,
       proved = excluded.proved,
       active = 1`,
  ).run(
    a.id,
    a.handle,
    a.kind ?? "human",
    a.workerId ?? null,
    a.concordiumAccount,
    a.signingAccount ?? a.concordiumAccount,
    a.badge ?? null,
    JSON.stringify(a.proved),
    Date.now(),
  );
  return arbiterByAccount(a.concordiumAccount)!;
}

// ── Invites ─────────────────────────────────────────────────────────────────

export interface InviteRow {
  code: string;
  note: string | null;
  createdAt: number;
  usedAt: number | null;
  usedByAccount: string | null;
}

function toInvite(r: any): InviteRow {
  return {
    code: r.code,
    note: r.note ?? null,
    createdAt: r.created_at,
    usedAt: r.used_at ?? null,
    usedByAccount: r.used_by_account ?? null,
  };
}

export function mintInvite(code: string, note?: string | null): InviteRow {
  db.prepare(`INSERT INTO arbiter_invites (code, note, created_at) VALUES (?, ?, ?)`).run(
    code,
    note ?? null,
    Date.now(),
  );
  return getInvite(code)!;
}

export function getInvite(code: string): InviteRow | null {
  const r = db.prepare(`SELECT * FROM arbiter_invites WHERE code = ?`).get(code) as any;
  return r ? toInvite(r) : null;
}

/**
 * Burn a code, atomically.
 *
 * The UPDATE carries `used_at IS NULL` in its WHERE rather than reading the
 * row first and writing after. Two enrolments racing the same code would both
 * pass a read-then-write check and both get a seat; here exactly one UPDATE
 * reports a change, and the loser is told the code is spent.
 *
 * Returns false when the code does not exist or was already redeemed. The
 * caller must not distinguish the two to the user — that difference tells a
 * stranger which codes are real.
 */
export function consumeInvite(code: string, account: string): boolean {
  const r = db
    .prepare(`UPDATE arbiter_invites SET used_at = ?, used_by_account = ? WHERE code = ? AND used_at IS NULL`)
    .run(Date.now(), account, code);
  return r.changes === 1;
}

export function listInvites(): InviteRow[] {
  const rows = db.prepare(`SELECT * FROM arbiter_invites ORDER BY created_at DESC`).all() as any[];
  return rows.map(toInvite);
}

export function arbiterByAccount(account: string): ArbiterRow | null {
  const r = db.prepare(`SELECT * FROM arbiters WHERE concordium_account = ?`).get(account) as any;
  return r ? toArbiter(r) : null;
}

export function getArbiter(id: string): ArbiterRow | null {
  const r = db.prepare(`SELECT * FROM arbiters WHERE id = ?`).get(id) as any;
  return r ? toArbiter(r) : null;
}

export interface RemovalRow {
  id: string;
  arbiterId: string;
  openedBy: string;
  reason: string;
  status: "open" | "carried" | "rejected";
  openedAt: number;
  resolvedAt: number | null;
}

export interface RemovalVoteRow {
  id: string;
  removalId: string;
  voterId: string;
  support: boolean;
  reasoning: string;
  castAt: number;
}

function toRemoval(r: any): RemovalRow {
  return {
    id: r.id,
    arbiterId: r.arbiter_id,
    openedBy: r.opened_by,
    reason: r.reason,
    status: r.status,
    openedAt: r.opened_at,
    resolvedAt: r.resolved_at ?? null,
  };
}

export function insertRemoval(r: Omit<RemovalRow, "openedAt" | "resolvedAt" | "status">): void {
  db.prepare(
    `INSERT INTO arbiter_removals (id, arbiter_id, opened_by, reason, status, opened_at)
     VALUES (?, ?, ?, ?, 'open', ?)`,
  ).run(r.id, r.arbiterId, r.openedBy, r.reason, Date.now());
}

export function getRemoval(id: string): RemovalRow | null {
  const r = db.prepare(`SELECT * FROM arbiter_removals WHERE id = ?`).get(id) as any;
  return r ? toRemoval(r) : null;
}

export function openRemovalFor(arbiterId: string): RemovalRow | null {
  const r = db
    .prepare(`SELECT * FROM arbiter_removals WHERE arbiter_id = ? AND status = 'open'`)
    .get(arbiterId) as any;
  return r ? toRemoval(r) : null;
}

export function listRemovals(limit = 50): RemovalRow[] {
  return (
    db.prepare(`SELECT * FROM arbiter_removals ORDER BY opened_at DESC LIMIT ?`).all(limit) as any[]
  ).map(toRemoval);
}

export function closeRemoval(id: string, status: "carried" | "rejected"): void {
  db.prepare(`UPDATE arbiter_removals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'open'`)
    .run(status, Date.now(), id);
}

export function insertRemovalVote(v: {
  id: string;
  removalId: string;
  voterId: string;
  support: boolean;
  reasoning: string;
  challenge: string;
  signature: string;
}): void {
  /* The unique index refuses a second vote from the same seat, loudly. */
  db.prepare(
    `INSERT INTO arbiter_removal_votes (id, removal_id, voter_id, support, reasoning, challenge, signature, cast_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(v.id, v.removalId, v.voterId, v.support ? 1 : 0, v.reasoning, v.challenge, v.signature, Date.now());
}

export function removalVotesFor(removalId: string): RemovalVoteRow[] {
  return (
    db
      .prepare(`SELECT * FROM arbiter_removal_votes WHERE removal_id = ? ORDER BY cast_at ASC`)
      .all(removalId) as any[]
  ).map((r) => ({
    id: r.id,
    removalId: r.removal_id,
    voterId: r.voter_id,
    support: !!r.support,
    reasoning: r.reasoning,
    castAt: r.cast_at,
  }));
}

/** Take the seat away. The row stays, so their past rulings keep their name. */
export function deactivateArbiter(id: string): void {
  db.prepare(`UPDATE arbiters SET active = 0 WHERE id = ?`).run(id);
}

export function listArbiters(activeOnly = true): ArbiterRow[] {
  const rows = db
    .prepare(`SELECT * FROM arbiters ${activeOnly ? "WHERE active = 1" : ""} ORDER BY created_at ASC`)
    .all() as any[];
  return rows.map(toArbiter);
}

export interface DisputeRow {
  id: string;
  escrowId: string;
  milestoneIndex: number;
  chainId: number | null;
  raisedBy: string;
  raisedByAddress: string | null;
  reason: string;
  contractorAddress: string | null;
  clientAddress: string | null;
  status: "voting" | "resolved" | "abandoned";
  outcome: "release" | "refund" | "split" | null;
  seedBlockHash: string | null;
  seedBlockHeight: string | null;
  panel: string[];
  createdAt: number;
  resolvedAt: number | null;
}

function toDispute(r: any): DisputeRow {
  let panel: string[] = [];
  try {
    const p = JSON.parse(r.panel ?? "[]");
    panel = Array.isArray(p) ? p.map(String) : [];
  } catch {
    /* unreadable panel is an empty panel, not a crash on the dispute list */
  }
  return {
    id: r.id,
    escrowId: r.escrow_id,
    milestoneIndex: r.milestone_index,
    chainId: r.chain_id ?? null,
    raisedBy: r.raised_by,
    raisedByAddress: r.raised_by_address ?? null,
    reason: r.reason,
    contractorAddress: r.contractor_address ?? null,
    clientAddress: r.client_address ?? null,
    status: r.status,
    outcome: r.outcome ?? null,
    seedBlockHash: r.seed_block_hash ?? null,
    seedBlockHeight: r.seed_block_height ?? null,
    panel,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at ?? null,
  };
}

export function insertDispute(d: Omit<DisputeRow, "createdAt" | "resolvedAt">): DisputeRow {
  db.prepare(
    `INSERT INTO disputes
       (id, escrow_id, milestone_index, chain_id, raised_by, raised_by_address, reason,
        contractor_address, client_address, status, outcome, seed_block_hash, seed_block_height,
        panel, created_at, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    d.id,
    d.escrowId,
    d.milestoneIndex,
    d.chainId,
    d.raisedBy,
    d.raisedByAddress,
    d.reason,
    d.contractorAddress,
    d.clientAddress,
    d.status,
    d.outcome,
    d.seedBlockHash,
    d.seedBlockHeight,
    JSON.stringify(d.panel),
    Date.now(),
  );
  return getDispute(d.id)!;
}

export function getDispute(id: string): DisputeRow | null {
  const r = db.prepare(`SELECT * FROM disputes WHERE id = ?`).get(id) as any;
  return r ? toDispute(r) : null;
}

export function listDisputes(limit = 50): DisputeRow[] {
  return (db.prepare(`SELECT * FROM disputes ORDER BY created_at DESC LIMIT ?`).all(limit) as any[]).map(toDispute);
}

export function openDisputeFor(escrowId: string, milestoneIndex: number): DisputeRow | null {
  const r = db
    .prepare(`SELECT * FROM disputes WHERE escrow_id = ? AND milestone_index = ? AND status = 'voting'`)
    .get(escrowId, milestoneIndex) as any;
  return r ? toDispute(r) : null;
}

export function resolveDisputeRow(id: string, outcome: "release" | "refund" | "split"): void {
  db.prepare(`UPDATE disputes SET status = 'resolved', outcome = ?, resolved_at = ? WHERE id = ?`).run(
    outcome,
    Date.now(),
    id,
  );
}

export interface VoteRow {
  id: string;
  disputeId: string;
  arbiterId: string;
  verdict: "release" | "refund" | "split";
  reasoning: string;
  challenge: string;
  signature: string;
  /**
   * On a SPLIT, the contractor's share in basis points — 5000 is half.
   * Null on release and refund, where the share is not a question.
   *
   * The contract settles a dispute as two explicit amounts, so "split" was
   * previously a verdict the panel could reach and nothing could carry out.
   */
  splitBps: number | null;
  castAt: number;
}

export function insertVote(v: Omit<VoteRow, "castAt">): void {
  /*
   * The unique index on (dispute_id, arbiter_id) does the work. A second vote
   * from the same arbiter must fail loudly rather than overwrite the first —
   * silently replacing a ruling is how a panel of three becomes a panel of
   * whoever submitted last.
   */
  db.prepare(
    `INSERT INTO dispute_votes (id, dispute_id, arbiter_id, verdict, reasoning, challenge, signature, split_bps, cast_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    v.id,
    v.disputeId,
    v.arbiterId,
    v.verdict,
    v.reasoning,
    v.challenge,
    v.signature,
    v.verdict === "split" ? v.splitBps ?? null : null,
    Date.now(),
  );
}

export interface NotificationRow {
  id: string;
  address: string;
  kind: string;
  title: string;
  body: string;
  href: string | null;
  escrowId: string | null;
  createdAt: number;
  readAt: number | null;
}

function toNotification(r: any): NotificationRow {
  return {
    id: r.id,
    address: r.address,
    kind: r.kind,
    title: r.title,
    body: r.body,
    href: r.href ?? null,
    escrowId: r.escrow_id ?? null,
    createdAt: r.created_at,
    readAt: r.read_at ?? null,
  };
}

export function insertNotification(n: {
  id: string;
  address: string;
  kind: string;
  title: string;
  body: string;
  href?: string | null;
  escrowId?: string | null;
}): void {
  db.prepare(
    `INSERT INTO notifications (id, address, kind, title, body, href, escrow_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(n.id, n.address.toLowerCase(), n.kind, n.title, n.body, n.href ?? null, n.escrowId ?? null, Date.now());
}

export function notificationsFor(address: string, limit = 30): NotificationRow[] {
  const rows = db
    .prepare(`SELECT * FROM notifications WHERE address = ? ORDER BY created_at DESC LIMIT ?`)
    .all(address.toLowerCase(), limit) as any[];
  return rows.map(toNotification);
}

export function unreadCount(address: string): number {
  const r = db
    .prepare(`SELECT COUNT(*) n FROM notifications WHERE address = ? AND read_at IS NULL`)
    .get(address.toLowerCase()) as any;
  return Number(r?.n ?? 0);
}

/** Mark everything this address has as read. Idempotent. */
export function markNotificationsRead(address: string): number {
  const r = db
    .prepare(`UPDATE notifications SET read_at = ? WHERE address = ? AND read_at IS NULL`)
    .run(Date.now(), address.toLowerCase());
  return Number(r.changes);
}

export type StatementRole = "contractor" | "client";

export interface StatementRow {
  id: string;
  disputeId: string;
  account: string;
  handle: string | null;
  role: StatementRole;
  body: string;
  evidence: string[];
  filedAt: number;
}

export function insertStatement(st: {
  id: string;
  disputeId: string;
  account: string;
  handle: string | null;
  role: StatementRole;
  body: string;
  evidence: string[];
  challenge: string;
  signature: unknown;
}): void {
  db.prepare(
    `INSERT INTO dispute_statements
       (id, dispute_id, account, handle, role, body, evidence, challenge, signature, filed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    st.id,
    st.disputeId,
    st.account,
    st.handle,
    st.role,
    st.body,
    JSON.stringify(st.evidence),
    st.challenge,
    JSON.stringify(st.signature),
    Date.now(),
  );
}

/**
 * The statements on a dispute, oldest first.
 *
 * The signature is deliberately NOT returned. It is kept so a ruling can be
 * audited, but shipping it to every reader of a public page invites nothing
 * useful and makes the payload large.
 */
export function statementsFor(disputeId: string): StatementRow[] {
  return (
    db
      .prepare(`SELECT * FROM dispute_statements WHERE dispute_id = ? ORDER BY filed_at ASC`)
      .all(disputeId) as any[]
  ).map((r) => {
    let evidence: string[] = [];
    try {
      const e = JSON.parse(r.evidence ?? "[]");
      evidence = Array.isArray(e) ? e.map(String) : [];
    } catch {
      /* a malformed blob must not hide the statement itself */
    }
    return {
      id: r.id,
      disputeId: r.dispute_id,
      account: r.account,
      handle: r.handle ?? null,
      role: r.role,
      body: r.body,
      evidence,
      filedAt: r.filed_at,
    };
  });
}

/** How many statements this account has already filed on this dispute. */
export function statementCountByAccount(disputeId: string, account: string): number {
  const r = db
    .prepare(`SELECT COUNT(*) n FROM dispute_statements WHERE dispute_id = ? AND account = ?`)
    .get(disputeId, account) as any;
  return Number(r?.n ?? 0);
}

export function votesFor(disputeId: string): VoteRow[] {
  return (
    db.prepare(`SELECT * FROM dispute_votes WHERE dispute_id = ? ORDER BY cast_at ASC`).all(disputeId) as any[]
  ).map((r) => ({
    id: r.id,
    disputeId: r.dispute_id,
    arbiterId: r.arbiter_id,
    verdict: r.verdict,
    reasoning: r.reasoning,
    challenge: r.challenge,
    signature: r.signature,
    splitBps: r.split_bps ?? null,
    castAt: r.cast_at,
  }));
}
