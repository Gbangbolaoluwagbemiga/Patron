// Work.tsx — the human front door.
//
// Everything else in this app is a window onto what Patron is doing. This is the
// one page where a person does something: joins the guild, takes a commission,
// sends work, gets paid. No wallet, no extension, no network to add by chain id.
//
// The identity is kept in localStorage on purpose. Real auth is the right answer
// for a real product and the wrong answer for this: the point we are making is
// that a stranger can go from a link to an on-chain application in about twenty
// seconds, and a signup flow with passwords and verification emails would be the
// very friction the whole layer exists to remove.

import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ARC_EXPLORER, DAEMON_URL } from "../api";
import { TELEGRAM_BOT_URL, cardMotion, shorten } from "../components";
import { detectWallet } from "../concordiumWallet";
import { IconCheck, IconCoin, IconScroll, IconSwords, IconTelegram } from "../Icon";
import { useCountUp } from "../motion";

const STORAGE_KEY = "patron.worker.id";
const DEVICE_KEY = "patron.device.id";

/**
 * A stable per-browser id used as the join key.
 *
 * This used to be `web-${handle}`, which quietly made the handle a password:
 * join() treats a repeated channelRef as the SAME person and hands back the
 * existing worker, wallet and balance. Two people who both picked "alex" would
 * have shared one wallet, and the second could have withdrawn the first's
 * earnings. Telegram was never exposed — its channelRef is the chat id, which
 * is genuinely unique — but the web derived it from something the user types.
 *
 * A random id per browser keeps what the channelRef was actually for (tapping
 * "join" twice must not mint two wallets) without making a chosen name into
 * anyone's credential.
 */
function deviceRef(): string {
  let id = window.localStorage.getItem(DEVICE_KEY);
  if (!id) {
    id = crypto.randomUUID();
    window.localStorage.setItem(DEVICE_KEY, id);
  }
  return `web-${id}`;
}

interface Me {
  id: string;
  handle: string;
  address: string | null;
  mode: "managed" | "own";
  balance: string | null;
}

/** One of this worker's own commissions — applied to, hired for, or finished. */
interface MyJob {
  escrowId: string;
  title: string;
  budget: number;
  status: string;
  icon: string;
  /** Branch on this, not on the human-readable status sentence. */
  state: "applied" | "hired" | "completed" | "disputed" | "lost";
}

interface Quest {
  escrowId: string;
  title: string;
  budget: number;
  durationDays: number;
  criteria: string[];
  milestones: { description: string; amount: number }[];
  closesAt: number;
}

/** When the guild master will judge — applicants shouldn't have to guess. */
function closesIn(ts: number): string {
  const ms = ts - Date.now();
  if (ms <= 0) return "judging now";
  const mins = Math.ceil(ms / 60_000);
  if (mins < 60) return `judged in ~${mins} min`;
  return `judged in ~${Math.round(mins / 60)}h`;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${DAEMON_URL}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `${res.status}`);
  return body as T;
}

/**
 * What counts as a deliverable link.
 *
 * The box said "paste a link to the file" and left out the part that decides
 * whether you get paid: Patron does not store the deliverable, it OPENS it.
 * It reads SVG source, image headers, a repo's README, and transcribes audio.
 * So a link behind a login — a private Drive file, an Instagram post — comes
 * back as a JavaScript shell, and the reviewer can see nothing.
 *
 * The reviewer already handles that case well (it marks the criteria
 * unverified and asks for a readable copy rather than failing the work), but
 * the freelancer has still lost a round trip for a reason nobody told them.
 * Cheaper to say it here.
 */
function DeliverHint() {
  return (
    <p
      style={{
        color: "var(--muted)",
        fontSize: 13,
        lineHeight: 1.55,
        margin: "8px 0 0",
        maxWidth: "62ch",
      }}
    >
      Patron <em>opens</em> what you link and reads it, so the link has to work without a login — a GitHub repo or
      gist, a public Google Drive or Dropbox file, a deployed page, or a raw file URL. Private links and social
      posts come back as an empty shell. No file to host? Paste the work straight into the box; text is read as-is.
    </p>
  );
}

export default function Work() {
  const [me, setMe] = useState<Me | null>(null);
  const [quests, setQuests] = useState<Quest[]>([]);
  const [handle, setHandle] = useState("");
  const [skills, setSkills] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ text: string; tx?: string } | null>(null);
  const [openQuest, setOpenQuest] = useState<string | null>(null);
  const [coverLetter, setCoverLetter] = useState("");
  const [portfolio, setPortfolio] = useState("");
  const [submitFor, setSubmitFor] = useState<string | null>(null);
  const [deliverable, setDeliverable] = useState("");
  const [mine, setMine] = useState<MyJob[]>([]);

  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<"newest" | "budget">("newest");

  const balance = me?.balance ? parseFloat(me.balance) : 0;
  const animatedBalance = useCountUp(balance);

  // Same rules as the Telegram bot, so the two doors behave identically: a bare
  // number is a MINIMUM BUDGET, anything else is words that must all appear.
  // Someone typing "5" on a job board means "at least $5", not "contains a 5".
  const visible = quests
    .filter((q) => {
      const f = filter.toLowerCase().trim();
      if (!f) return true;
      const min = f.match(/^\$?(\d+(?:\.\d+)?)\+?$/);
      if (min?.[1]) return q.budget >= Number(min[1]);
      const haystack = `${q.title} ${q.criteria.join(" ")}`.toLowerCase();
      return f.split(/\s+/).every((w) => haystack.includes(w));
    })
    .sort((a, b) => (sort === "budget" ? b.budget - a.budget : Number(b.escrowId) - Number(a.escrowId)));

  async function refreshMe(id: string) {
    try {
      setMe(await api<Me>(`/api/worker/me?id=${id}`));
    } catch {
      window.localStorage.removeItem(STORAGE_KEY); // stale id (e.g. a reset database)
      setMe(null);
      setMine([]);
      return;
    }
    // Separate call, and a failure here must not sign anyone out: this is the
    // view of their own jobs, not their identity.
    try {
      setMine(await api<MyJob[]>(`/api/worker/mine?id=${id}`));
    } catch {
      /* leave whatever we last showed rather than blanking their work */
    }
  }

  useEffect(() => {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved) void refreshMe(saved);
    void api<Quest[]>("/api/worker/quests").then(setQuests).catch(() => {});
    const t = window.setInterval(() => {
      void api<Quest[]>("/api/worker/quests").then(setQuests).catch(() => {});
      const id = window.localStorage.getItem(STORAGE_KEY);
      if (id) void refreshMe(id);
    }, 15_000);
    return () => window.clearInterval(t);
  }, []);

  /*
   * Coming back.
   *
   * A session here is a UUID in localStorage and nothing else, so clearing
   * site data or switching browser loses the worker AND the USDC in its
   * wallet. The key back in is the Concordium account they already proved:
   * no email, no password, nothing personal stored. Only verified workers
   * can use it, because only they have anything to prove control of.
   */
  /*
   * Whether this worker has proved a Concordium identity.
   *
   * Nothing told a new member that verifying was even possible, so the
   * identity layer — the strongest thing Patron has — was invisible to the
   * people it is for. null means "not asked yet"; the prompt stays hidden
   * until we actually know, so it cannot flash on for someone who is verified.
   */
  const [verified, setVerified] = useState<boolean | null>(null);

  const [recovering, setRecovering] = useState(false);
  const [recoverError, setRecoverError] = useState("");
  const [choices, setChoices] = useState<{ id: string; handle: string; address: string | null }[] | null>(null);
  /* Which Concordium account did the signing. Without it the picker reads
     as if Patron had ignored the account you chose in the wallet, when what
     it is really saying is that THAT account owns two Patron profiles. */
  const [signedAs, setSignedAs] = useState<string>("");

  /**
   * Forget this worker on this browser.
   *
   * Only the session id goes: the device id stays, so joining again from
   * here is still recognised as the same device rather than silently
   * creating a duplicate worker. Nothing on the server is touched — the
   * account, its wallet and its money are untouched and one signature away.
   */
  function signOut() {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* private mode: the reload below still drops the in-memory session */
    }
    window.location.reload();
  }

  async function recover() {
    setRecoverError("");
    setChoices(null);
    setSignedAs("");
    setRecovering(true);
    try {
      const wallet = await detectWallet();
      if (!wallet) throw new Error("No Concordium wallet found in this browser. Install the extension and reload.");
      const account = await wallet.connect();
      if (!account) throw new Error("The wallet did not return an account. Approve the connection and try again.");

      const issued = await (await fetch(`${DAEMON_URL}/api/verify/challenge`)).json();
      if (!issued?.challenge) throw new Error(issued?.error ?? "Patron could not reach the Concordium node.");

      const signature = await wallet.signMessage(account, issued.challenge);
      const res = await fetch(`${DAEMON_URL}/api/worker/recover`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account, challenge: issued.challenge, signature }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not sign you back in.");

      /*
       * One account can have verified several workers, so the daemon returns
       * all of them and the person picks. Taking the first silently would
       * hand someone back an account they did not mean.
       */
      if (body.workers.length === 1) {
        adopt(body.workers[0].id);
      } else {
        setSignedAs(account);
        setChoices(body.workers);
      }
    } catch (e) {
      setRecoverError(e instanceof Error ? e.message : String(e));
    } finally {
      setRecovering(false);
    }
  }

  function adopt(id: string) {
    window.localStorage.setItem(STORAGE_KEY, id);
    /* A hard reload, not just state: every page reads the id from storage at
       mount, and leaving them on the old one is how half the UI shows the
       previous worker. */
    window.location.reload();
  }

  /*
   * Keyed on the worker, not on mount.
   *
   * The first version fetched this once when the page loaded. Someone who
   * JOINED on that same page had no worker id at mount, so the status was
   * never fetched, `verified` stayed null, and the prompt — the whole point
   * of which is to catch people the moment they join — appeared only if they
   * happened to reload. Following me?.id means joining triggers it.
   */
  useEffect(() => {
    if (!me?.id) {
      setVerified(null);
      return;
    }
    let cancelled = false;
    void fetch(`${DAEMON_URL}/api/verify/status?workerId=${encodeURIComponent(me.id)}`)
      .then((r) => r.json())
      .then((v) => {
        if (!cancelled) setVerified(!!v?.verified);
      })
      .catch(() => {
        /* The prompt is a nicety. Failing to read status must not break the page. */
      });
    return () => {
      cancelled = true;
    };
  }, [me?.id]);

  async function join() {
    if (!handle.trim()) return;
    setBusy(true);
    setError("");
    try {
      const w = await api<{ id: string }>("/api/worker/join", {
        method: "POST",
        body: JSON.stringify({ handle, skills, channelRef: deviceRef() }),
      });
      window.localStorage.setItem(STORAGE_KEY, w.id);
      await refreshMe(w.id);
      setNotice({ text: "You're in the guild. A wallet was created for you — you don't have to do anything with it." });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function applyTo(escrowId: string) {
    if (!me || !coverLetter.trim()) return;
    setBusy(true);
    setError("");
    try {
      const r = await api<{ txHash: string }>("/api/worker/apply", {
        method: "POST",
        body: JSON.stringify({ workerId: me.id, escrowId, coverLetter, portfolioUrl: portfolio || undefined }),
      });
      setNotice({ text: "Applied. The guild master reviews every applicant — you'll see it on the ledger.", tx: r.txHash });
      setOpenQuest(null);
      setCoverLetter("");
      setPortfolio("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function submitWork(escrowId: string) {
    if (!me || !deliverable.trim()) return;
    setBusy(true);
    setError("");
    try {
      const r = await api<{ txHash: string }>("/api/worker/submit", {
        method: "POST",
        body: JSON.stringify({ workerId: me.id, escrowId, description: deliverable }),
      });
      setNotice({ text: "Work sent. It gets reviewed against the acceptance criteria, then paid.", tx: r.txHash });
      setSubmitFor(null);
      setDeliverable("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  // ── Not joined yet ───────────────────────────────────────────────────────
  if (!me) {
    return (
      <div className="page">
        <div className="page-header">
          <h1>Get paid by an AI</h1>
        </div>
        <p className="page-sub">
          An AI agent posts a job and locks the money on-chain before anyone applies. Do the work, get paid in USDC. No
          wallet to install, no crypto to learn — pick a name and you're in.
        </p>

        <div className="post-quest">
          <div className="post-quest-label">Join the guild</div>
          <input
            className="post-quest-title"
            value={handle}
            onChange={(e) => setHandle(e.target.value)}
            placeholder="What should we call you?"
            maxLength={40}
          />
          <input value={skills} onChange={(e) => setSkills(e.target.value)} placeholder="What kind of work do you do? (optional)" />
          <div className="post-quest-fields" style={{ marginTop: 18 }}>
            <button onClick={join} disabled={busy || !handle.trim()}>
              {busy ? "Setting you up…" : "Join →"}
            </button>
          </div>
          {error && <div className="post-quest-msg error">{error}</div>}
        </div>

        <div className="post-quest" style={{ marginTop: 18 }}>
          <div className="post-quest-label">I've been here before</div>
          <p style={{ color: "var(--muted)", fontSize: 14, margin: "0 0 14px", maxWidth: "62ch" }}>
            Your account lives in this browser. If you cleared it or you're on a different machine, sign back in with
            the Concordium account you proved — Patron has no password and no email to send you, by design.
          </p>
          <div className="post-quest-fields">
            <button onClick={recover} disabled={recovering}>
              {recovering ? "Waiting for your wallet…" : "Sign in with Concordium"}
            </button>
          </div>
          {choices && (
            <div style={{ marginTop: 14 }}>
              <div style={{ color: "var(--muted)", fontSize: 13, marginBottom: 8 }}>
                You signed as{" "}
                <code title={signedAs}>
                  {signedAs ? `${signedAs.slice(0, 6)}…${signedAs.slice(-4)}` : "that account"}
                </code>
                , and that identity proved {choices.length} Patron profiles. The wallet picks which account signs; only you know
                which profile you meant. Which one is yours?
              </div>
              {/* These ARE the sign-in, not labels describing it.
                  Styled as muted pills they read as metadata, so the obvious
                  move was to press the big gold button again — which only
                  re-signs and redraws the same two pills. */}
              <div className="who-choices">
                {choices.map((c) => (
                  <button key={c.id} className="who-choice" onClick={() => adopt(c.id)}>
                    <span className="who-choice-handle">Continue as {c.handle}</span>
                    <span className="who-choice-addr">
                      {c.address ? `${c.address.slice(0, 6)}…${c.address.slice(-4)}` : "no wallet"}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {recoverError && <div className="post-quest-msg error">{recoverError}</div>}
        </div>

        {/* The other door, said plainly at the moment someone is deciding.
            The bot has real users who all found it by word of mouth, because
            nothing on this site had ever mentioned it existed. */}
        <div className="tg-invite">
          <div className="tg-invite-text">
            <b>Prefer Telegram?</b> The same guild, the same jobs, the same wallet — in a chat. Get notified the moment
            work appears instead of checking a page.
          </div>
          <a className="tg-invite-btn" href={TELEGRAM_BOT_URL} target="_blank" rel="noreferrer">
            <IconTelegram size={15} /> Open @PatronGuildbot
          </a>
        </div>

        <div className="keycard">
          <b>Why you can trust this:</b> the money for every job is locked in an escrow contract before you apply. The
          AI can release it to you — it structurally <b>cannot</b> take it back. If it rejects your work it has to give
          you written feedback and a revision round, and after that a human arbiter steps in.
          <br />
          <br />
          <b>You keep 100%.</b> The figure on a job is what lands in your wallet — Patron takes nothing from it, and the
          1% network fee is paid by the client on top, not deducted from you. Compare that to the 10% a traditional
          freelance platform takes out of your side.
        </div>

        <QuestList quests={quests} />
      </div>
    );
  }

  // ── Joined ───────────────────────────────────────────────────────────────
  return (
    <div className="page">
      <div className="page-header">
        <h1>Hello, {me.handle}</h1>
        {/* There was no way out.
            "Sign in with Concordium" only renders when logged OUT, so anyone
            holding more than one account — a contractor who also sits on
            panels, or someone testing both sides of a dispute — had to clear
            localStorage by hand to become somebody else. A session you can
            enter and not leave is not a session. */}
        <button className="tx-link" onClick={signOut} style={{ background: "none", border: 0, cursor: "pointer", color: "var(--muted)", padding: 0 }}>
          sign out / switch account
        </button>
      </div>

      <div className="stats" style={{ marginBottom: 34 }}>
        <div className="stat stat-hero">
          <div className="stat-value">${animatedBalance.toFixed(2)}</div>
          <div className="stat-label">yours, on-chain</div>
        </div>
        <div className="stat-rest">
          <div className="stat">
            <div className="stat-value" style={{ fontSize: 14, wordBreak: "break-all" }}>
              {me.address ? shorten(me.address) : "—"}
            </div>
            <div className="stat-label">your wallet</div>
          </div>
          <div className="stat">
            <div className="stat-value" style={{ fontSize: 16 }}>{me.mode === "managed" ? "Managed" : "Own wallet"}</div>
            <div className="stat-label">custody</div>
          </div>
          {me.address && (
            <div className="stat">
              <a className="tx-link" href={`${ARC_EXPLORER}/address/${me.address}`} target="_blank" rel="noreferrer">
                verify on Arcscan ↗
              </a>
              <div className="stat-label">it's really yours</div>
            </div>
          )}
        </div>
      </div>

      <AnimatePresence>
        {notice && (
          <motion.div className="post-quest-msg ok" initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
            {notice.text}
            {notice.tx && (
              <>
                {" "}
                <a className="tx-link" href={`${ARC_EXPLORER}/tx/${notice.tx}`} target="_blank" rel="noreferrer">
                  view the transaction ↗
                </a>
              </>
            )}
          </motion.div>
        )}
      </AnimatePresence>
      {error && <div className="post-quest-msg error">{error}</div>}

      {/* The nudge that was missing. Someone joins, gets a wallet, and is
          never told that proving an identity is possible or why it is worth
          doing — so the thing that makes Patron different never reaches the
          person it protects. Shown only once we know they are NOT verified. */}
      {me && verified === false && (
        <div className="keycard" style={{ marginTop: 18 }}>
          <b>Prove you're a real person.</b> It's optional and unverified work is still paid in full — but when two
          applicants score the same, the one who is answerable wins. It also makes you eligible to sit on dispute
          panels. You prove you're over 18 and outside a restricted country in zero knowledge: Patron is told yes or
          no and never sees your date of birth, your country or your name.
          <br />
          <br />
          <a className="dsp-btn" href="/verify" style={{ display: "inline-block" }}>
            Verify with Concordium →
          </a>
        </div>
      )}

      {/* Your own commissions, before the open board.
          The board only ever lists jobs still at "posted", so being hired made
          a job VANISH from this page — along with the only button that could
          send work. The bot had /mine; the web had nothing, and a web user
          could be hired with no way to deliver. This is that missing view. */}
      {mine.length > 0 && (
        <div className="panel">
          <h2>
            <IconCheck size={15} /> Your commissions
            <span className="panel-header-link" style={{ color: "var(--faint)" }}>
              {mine.length}
            </span>
          </h2>
          <div className="panel-body">
            {mine.map((m) => (
              <motion.div key={m.escrowId} className="quest-card" {...cardMotion}>
                <div className="quest-head">
                  <b>
                    {m.icon} {m.title}
                  </b>
                  <span className="quest-budget">${m.budget}</span>
                </div>
                <div className="quest-meta">
                  #{m.escrowId} · {m.status}
                </div>

                {/* A dispute is the one state with a closing window, and this
                    card was a dead end: it said "With a human arbiter" and
                    offered no way to reach the panel. The record shuts the
                    moment the first ruling is signed, so someone who cannot
                    find it has not been delayed, they have been silenced. */}
                {m.state === "disputed" && (
                  <div className="keycard" style={{ marginTop: 12 }}>
                    <b>This is with a panel of three verified arbiters.</b> Patron does not pick them and does not
                    vote — they were drawn by a Concordium block hash. You can put your side of it on the record,
                    with links to your evidence, <b>until the first ruling is signed</b>. After that the record
                    closes.
                    <br />
                    <br />
                    <a className="dsp-btn" href="/disputes" style={{ display: "inline-block" }}>
                      Add your account of what happened →
                    </a>
                  </div>
                )}

                {m.state === "hired" &&
                  (submitFor === m.escrowId ? (
                    <div style={{ marginTop: 14 }}>
                      <textarea
                        rows={3}
                        value={deliverable}
                        onChange={(e) => setDeliverable(e.target.value)}
                        placeholder="What you made, and a link to it."
                      />
                      <DeliverHint />
                      <div className="post-quest-fields">
                        <button onClick={() => void submitWork(m.escrowId)} disabled={busy || !deliverable.trim()}>
                          {busy ? "Sending…" : "Send work →"}
                        </button>
                        <button className="treasury-connect-btn" onClick={() => setSubmitFor(null)} disabled={busy}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="post-quest-fields" style={{ marginTop: 14 }}>
                      <button onClick={() => setSubmitFor(m.escrowId)} disabled={busy}>
                        Send your work
                      </button>
                    </div>
                  ))}
              </motion.div>
            ))}
          </div>
        </div>
      )}

      <div className="panel">
        <h2>
          <IconSwords size={15} /> Open commissions
          <span className="panel-header-link" style={{ color: "var(--faint)" }}>
            {visible.length === quests.length ? `${quests.length} open` : `${visible.length} of ${quests.length}`}
          </span>
        </h2>

        <div className="filter-row">
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter — a word like “logo”, or a minimum budget like “5”"
          />
          <button
            className="treasury-connect-btn"
            onClick={() => setSort(sort === "newest" ? "budget" : "newest")}
            title="Change ordering"
          >
            {sort === "newest" ? "Newest first" : "Best paid first"}
          </button>
        </div>

        <div className="panel-body">
          {quests.length === 0 ? (
            <div className="empty">No open commissions right now — they appear here the moment an agent posts one.</div>
          ) : visible.length === 0 ? (
            <div className="empty">
              Nothing matches “{filter}”.{" "}
              <a className="tx-link" onClick={() => setFilter("")} style={{ cursor: "pointer" }}>
                Show all {quests.length}
              </a>
            </div>
          ) : (
            visible.map((q) => (
              <motion.div className="card" key={q.escrowId} {...cardMotion}>
                <div className="card-row">
                  <span className="entry-no">ENTRY {q.escrowId.padStart(4, "0")}</span>
                  <span className="amount">${q.budget}</span>
                </div>
                <div className="card-title">{q.title}</div>
                <div className="card-milestones-preview">
                  {q.durationDays} day{q.durationDays !== 1 ? "s" : ""} · {q.criteria.length} acceptance criteria ·{" "}
                  <span style={{ color: "var(--gold)" }}>{closesIn(q.closesAt)}</span>
                </div>

                {openQuest === q.escrowId ? (
                  <div style={{ marginTop: 14 }}>
                    <div className="brief-label">What they need</div>
                    <ul className="criteria-list" style={{ marginBottom: 14 }}>
                      {q.criteria.map((c, i) => (
                        <li key={i}>{c}</li>
                      ))}
                    </ul>
                    {/* Parity with the bot, which shows this. Someone should not
                        discover a job pays in stages only after being hired. */}
                    {q.milestones && q.milestones.length > 1 && (
                      <>
                        <div className="brief-label">Paid in stages</div>
                        <ul className="criteria-list" style={{ marginBottom: 14 }}>
                          {q.milestones.map((m, i) => (
                            <li key={i}>
                              <span className="amount">${m.amount}</span> — {m.description}
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                    <textarea
                      rows={3}
                      value={coverLetter}
                      onChange={(e) => setCoverLetter(e.target.value)}
                      placeholder="Why are you right for this one? Be specific — the guild master reads this and scores it."
                    />
                    {/* Evidence beats assertion, and testers were right that a
                        text box alone gives everyone the same voice. */}
                    <input
                      value={portfolio}
                      onChange={(e) => setPortfolio(e.target.value)}
                      placeholder="Link to past work — portfolio, CV, GitHub, Behance (optional, but it counts)"
                      style={{ marginBottom: 12 }}
                    />
                    <div className="post-quest-fields">
                      <button onClick={() => void applyTo(q.escrowId)} disabled={busy || !coverLetter.trim()}>
                        {busy ? "Applying…" : "Apply →"}
                      </button>
                      <button className="treasury-connect-btn" onClick={() => setOpenQuest(null)} disabled={busy}>
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : submitFor === q.escrowId ? (
                  <div style={{ marginTop: 14 }}>
                    <textarea
                      rows={3}
                      value={deliverable}
                      onChange={(e) => setDeliverable(e.target.value)}
                      placeholder="What you made, and a link to it."
                    />
                    <DeliverHint />
                    <div className="post-quest-fields">
                      <button onClick={() => void submitWork(q.escrowId)} disabled={busy || !deliverable.trim()}>
                        {busy ? "Sending…" : "Send work →"}
                      </button>
                      <button className="treasury-connect-btn" onClick={() => setSubmitFor(null)} disabled={busy}>
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="post-quest-fields" style={{ marginTop: 14 }}>
                    <button onClick={() => setOpenQuest(q.escrowId)} disabled={busy}>
                      Apply
                    </button>
                    <button className="treasury-connect-btn" onClick={() => setSubmitFor(q.escrowId)} disabled={busy}>
                      I was hired — send work
                    </button>
                  </div>
                )}
              </motion.div>
            ))
          )}
        </div>
      </div>

      <div className="keycard">
        <b>How you get picked:</b> a job stays open for a while after it's posted so several people can apply. Then the
        guild master reads every application <b>together</b> and ranks them against each other — not first-come,
        first-served. It writes down exactly why it chose who it chose, and you can read that reasoning yourself on the
        ledger. Showing past work counts.
      </div>

      <div className="keycard">
        <b>Where your money is:</b> not with Patron. When your work is approved the escrow contract pays your wallet
        directly — Patron is never in the middle and cannot hold, delay, or freeze it. Your balance above is already
        yours, and you can move it to any address you control whenever you want.
      </div>
    </div>
  );
}

function QuestList({ quests }: { quests: Quest[] }) {
  return (
    <div className="panel">
      <h2>
        <IconScroll size={15} /> Work available right now
      </h2>
      <div className="panel-body">
        {quests.length === 0 ? (
          <div className="empty">No open commissions at this moment.</div>
        ) : (
          quests.slice(0, 5).map((q) => (
            <motion.div className="card" key={q.escrowId} {...cardMotion}>
              <div className="card-row">
                <span className="entry-no">ENTRY {q.escrowId.padStart(4, "0")}</span>
                <span className="amount">${q.budget}</span>
              </div>
              <div className="card-title">{q.title}</div>
              <div className="card-milestones-preview">
                <IconCoin size={13} /> locked in escrow before you apply · {q.durationDays} day
                {q.durationDays !== 1 ? "s" : ""}
              </div>
            </motion.div>
          ))
        )}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 14, fontSize: 13.5, color: "var(--muted)" }}>
        <IconCheck size={14} /> Every amount above is already locked on-chain. Nobody can withdraw it but you, once your
        work is approved.
      </div>
    </div>
  );
}
