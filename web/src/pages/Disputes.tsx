import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { DAEMON_URL } from "../api";

/**
 * /disputes — the arbitration record, in public.
 *
 * WHY THIS PAGE IS PUBLIC AND NOT A DASHBOARD
 *
 * The claim behind this whole layer is that a ruling is attributable: an
 * escrow release traces to a decision, to a panel, to people who can be found.
 * A claim like that is worth nothing if the only person who can check it is
 * the operator. So every dispute, every seat, every vote and every written
 * reason is readable by anyone, including the block hash the panel was drawn
 * from — which is the one number that lets a reader prove Patron did not pick
 * the judges.
 *
 * The voting controls appear only for someone seated on that panel. Everyone
 * else sees the same record, read-only.
 */

type Verdict = "release" | "refund" | "split";

interface Vote {
  arbiter: string;
  verdict: Verdict;
  reasoning: string;
  at: string;
  /** The share THIS arbiter named, if they voted split. */
  splitBps?: number | null;
}

interface Statement {
  id: string;
  account: string;
  handle: string | null;
  role: "contractor" | "client";
  body: string;
  evidence: string[];
  filedAt: string;
}

interface Dispute {
  id: string;
  escrowId: string;
  milestoneIndex: number;
  raisedBy: string;
  reason: string;
  status: "voting" | "resolved" | "abandoned";
  outcome: Verdict | null;
  seedBlockHash: string | null;
  seedBlockHeight: string | null;
  panel: { id: string; handle: string }[];
  votes: Vote[];
  statements: Statement[];
  createdAt: number;
  resolvedAt: number | null;
  /**
   * What the viewer may do here, as the server sees it: "contractor",
   * "client", "arbiter", or null for everyone else. Advisory — it chooses
   * what is rendered, never what is permitted.
   */
  yourRole: "contractor" | "client" | "arbiter" | null;
  /** On a split outcome, the contractor's share in basis points. */
  splitBps: number | null;
  /* Null on disputes raised before both sides were resolved from the hire
     record and the escrow funder. Where they are unknown, NOBODY can file —
     so the page must not promise an answer that cannot come. */
  contractorAddress: string | null;
  clientAddress: string | null;
}

interface Removal {
  id: string;
  arbiterId: string;
  arbiter: string;
  arbiterActive: boolean;
  openedBy: string;
  reason: string;
  status: "open" | "carried" | "rejected";
  support: number;
  against: number;
  eligible: number;
  needed: number;
  votes: { voter: string; support: boolean; reasoning: string; at: string }[];
}

interface Me {
  known: boolean;
  eligible: boolean;
  enrolled: boolean;
  arbiterId: string | null;
  handle?: string;
  /* The Concordium account this worker proved. The statements on a dispute
     are keyed by account, so this is how the page knows you have already had
     your say — one per account is the server's rule, and offering the form
     again is another button that cannot work. */
  account?: string | null;
}

const VERDICTS: { key: Verdict; label: string; blurb: string }[] = [
  { key: "release", label: "Release", blurb: "The work meets the brief. Pay the contractor." },
  { key: "refund", label: "Refund", blurb: "It does not. Return the money to the client." },
  { key: "split", label: "Split", blurb: "Partly delivered. Divide it." },
];

export default function Disputes() {
  const [disputes, setDisputes] = useState<Dispute[] | null>(null);
  const [arbiters, setArbiters] = useState<{ id: string; handle: string }[]>([]);
  const [removals, setRemovals] = useState<Removal[]>([]);
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inviteCode, setInviteCode] = useState("");
  const [agentBadge, setAgentBadge] = useState("");
  const [agentCode, setAgentCode] = useState("");
  const [agentBusy, setAgentBusy] = useState(false);
  const [agentNote, setAgentNote] = useState<string | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);

  const workerId = window.localStorage.getItem("patron.worker.id") ?? "";

  const load = useCallback(async () => {
    try {
      /* workerId rides along so the server can say what this viewer may do on
         each dispute. It decides what is SHOWN; every write is still gated on
         a verified signature server-side. */
      const q = workerId ? `?workerId=${encodeURIComponent(workerId)}` : "";
      const d = await (await fetch(`${DAEMON_URL}/api/disputes${q}`)).json();
      setDisputes(d.disputes ?? []);
    } catch {
      setDisputes([]);
    }
    try {
      const [as_, rs] = await Promise.all([
        (await fetch(`${DAEMON_URL}/api/arbiters`)).json(),
        (await fetch(`${DAEMON_URL}/api/arbiter/removals`)).json(),
      ]);
      setArbiters(as_.arbiters ?? []);
      setRemovals(rs.removals ?? []);
    } catch {
      /* The pool and its motions are extra context; failing to read them
         must not blank the disputes, which are the point of the page. */
    }
    if (workerId) {
      try {
        setMe(await (await fetch(`${DAEMON_URL}/api/arbiter/me?workerId=${encodeURIComponent(workerId)}`)).json());
      } catch {
        /* not knowing whether you are an arbiter must not blank the record */
      }
    }
  }, [workerId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function enrol() {
    setError(null);
    try {
      const res = await fetch(`${DAEMON_URL}/api/arbiter/enrol`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workerId, inviteCode: inviteCode.trim() }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not enrol.");
      await load();
    } catch (err: any) {
      setError(String(err?.message ?? err));
    }
  }

  async function enrolAgent() {
    setAgentError(null);
    setAgentNote(null);
    setAgentBusy(true);
    try {
      const res = await fetch(`${DAEMON_URL}/api/arbiter/enrol-agent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ badge: agentBadge.trim(), inviteCode: agentCode.trim() }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not enrol that agent.");
      /* Name the owner back. The whole point is that the seat is theirs, and
         an operator who does not see that has not been told the rule. */
      setAgentNote(`Enrolled. The seat is answerable to ${body.answerableTo}.`);
      setAgentBadge("");
      setAgentCode("");
      await load();
    } catch (err: any) {
      setAgentError(String(err?.message ?? err));
    } finally {
      setAgentBusy(false);
    }
  }

  return (
    <div className="page dsp">
      <div className="page-header">
        <h1>Disputes</h1>
      </div>
      <p className="page-sub">
        When a delivery is contested, the money does not move on Patron's opinion. A panel of people who have
        proved a real identity rules on it, each vote signed by the account that proved it.
      </p>

      <div className="keycard dsp-key">
        <strong>Patron does not pick the panel.</strong> The draw is seeded by a finalized Concordium block hash
        taken the moment the dispute is raised — recorded below, so anyone can recompute it. Patron also does not
        vote, and will not break a deadlock in a dispute over money it is holding.
        <br />
        <br />
        <strong>It does, for now, pick who is eligible.</strong> While the pool is barely larger than a panel,
        enrolling would not be applying for a chance to serve — it would be taking a guaranteed seat. So arbiters
        are invited until the pool is several times the size of a panel. That is a launch-phase limit, not a
        property of the design, and it is the one place Patron holds power over this process.
      </div>

      {me?.known && !me.enrolled && (
        <div className="panel dsp-enrol">
          <h2>{me.eligible ? "You can sit on panels" : "Arbiters must be verified"}</h2>
          <p>
            {me.eligible
              ? "You have proved a Concordium identity, so you can be drawn to hear disputes. Rulings are public and signed in your name."
              : "An anonymous arbiter is the problem this panel exists to solve. Prove a Concordium identity first and you can be drawn."}
          </p>
          {me.eligible ? (
            <>
              <label className="dsp-invite">
                <span>Invite code</span>
                <input
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                  placeholder="paste the code you were sent"
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
              <button className="dsp-btn" onClick={enrol} disabled={!inviteCode.trim()}>
                Enrol as an arbiter
              </button>
            </>
          ) : (
            <a className="dsp-btn" href="/verify">
              Verify your identity
            </a>
          )}
          {error && <p className="dsp-error">{error}</p>}
        </div>
      )}


      {disputes === null && <p className="page-sub">Reading the record…</p>}
      {disputes?.length === 0 && (
        <div className="panel">
          <p style={{ margin: 0, opacity: 0.75 }}>
            No disputes. Every delivery so far was either accepted or revised without one being raised.
          </p>
        </div>
      )}

      {disputes?.map((d) => (
        <DisputeCard key={d.id} dispute={d} me={me} onChanged={load} />
      ))}

      {/*
        Taking a seat away.

        A seat that can only be granted is a seat nobody can lose, and an
        arbiter who starts ruling for whoever pays them would then be a
        permanent fixture of a system whose entire claim is that no single
        party decides. Patron must not be the one to remove them either: an
        agent that can unseat the judges of disputes over money it holds has
        simply taken back the power the panel exists to give away.

        So the pool removes its own — any seated arbiter moves, every other
        arbiter rules, a majority of the eligible carries, and the accused
        never votes on their own motion.
      */}
      <RemovalBoard
        arbiters={arbiters}
        removals={removals}
        me={me}
        onChanged={load}
      />

      {/*
        Agents sit too — but the seat belongs to whoever owns the badge.

        This form is for the operator, not the agent: an agent enrols by
        calling POST /api/arbiter/enrol-agent directly, which is how an agent
        should do anything. The form exists because a capability with no
        visible surface may as well not exist to anyone reading the site.

        Shown to everyone, because it is gated by the invite code rather than
        by who is looking, and because the owner of an agent need not be a
        Patron worker themselves.
      */}
      <details className="panel dsp-enrol dsp-agent">
        <summary>Enrol an agent (invite code required)</summary>
        <p>
          An agent with a Verified by Concordium badge can be drawn to hear disputes and signs its own rulings. The
          seat is recorded against the badge's <strong>owner</strong>, not the agent — so one person running several
          agents still holds one seat, and an agent is excluded from any dispute its owner is party to. Patron itself
          is refused: it holds the money.
        </p>
        <label className="dsp-invite">
          <span>Badge</span>
          <input
            value={agentBadge}
            onChange={(e) => setAgentBadge(e.target.value)}
            placeholder="the agent's CIS-8004 badge"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <label className="dsp-invite">
          <span>Invite code</span>
          <input
            value={agentCode}
            onChange={(e) => setAgentCode(e.target.value)}
            placeholder="paste the code you were sent"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <button
          className="dsp-btn"
          onClick={enrolAgent}
          disabled={!agentBadge.trim() || !agentCode.trim() || agentBusy}
        >
          {agentBusy ? "Checking the badge…" : "Enrol the agent"}
        </button>
        {agentNote && <p className="dsp-note">{agentNote}</p>}
        {agentError && <p className="dsp-error">{agentError}</p>}
      </details>

      <style>{`
        .dsp .page-sub { max-width: 68ch; }
        .dsp-key { margin-top: 22px; font-size: 15px; }
        .dsp-key strong { color: var(--gold); font-weight: 600; }
        .dsp-enrol { margin-top: 26px; }
        .dsp-enrol h2 { font-family: var(--serif); font-size: 18px; margin: 0 0 8px; }
        /* Collapsed, and below the record. The agent form is a utility for an
           operator; the page exists to show disputes, and an open form above
           them made the record the second thing on the page. */
        .dsp-agent > summary {
          font-family: var(--serif); font-size: 18px; cursor: pointer;
          list-style: none; display: flex; align-items: center; gap: 8px;
        }
        .dsp-agent > summary::-webkit-details-marker { display: none; }
        .dsp-agent > summary::before { content: "+"; color: var(--muted); font-family: ui-monospace, monospace; font-size: 15px; }
        .dsp-agent[open] > summary::before { content: "−"; }
        .dsp-agent[open] > summary { margin-bottom: 10px; }
        .dsp-enrol p { color: var(--muted); margin: 0 0 16px; max-width: 62ch; font-size: 14.5px; }
        .dsp-invite { display: block; margin: 0 0 14px; max-width: 420px; }
        .dsp-invite span { display: block; font-size: 12px; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); margin-bottom: 6px; }
        .dsp-invite input {
          width: 100%; font: inherit; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px;
          padding: 9px 12px; border-radius: 8px; border: 1px solid var(--line);
          background: rgba(0,0,0,.25); color: var(--fg);
        }
        .dsp-btn[disabled] { opacity: .45; cursor: not-allowed; }
        .dsp-record { margin-top: 22px; border-top: 1px solid var(--line); padding-top: 18px; }
        .dsp-record h4 {
          font-family: var(--serif); font-size: 15px; margin: 0 0 12px;
          display: flex; align-items: center; gap: 8px;
        }
        .dsp-count {
          font-family: ui-monospace, monospace; font-size: 11px; color: var(--muted);
          border: 1px solid var(--line); border-radius: 999px; padding: 1px 7px;
        }
        .dsp-empty { color: var(--muted); font-size: 13.5px; margin: 10px 0 0; max-width: 68ch; line-height: 1.55; }
        .dsp-stmt { border-left: 2px solid var(--line); padding: 2px 0 2px 14px; margin: 0 0 16px; }
        .dsp-stmt p { margin: 6px 0 0; font-size: 14.5px; line-height: 1.6; max-width: 72ch; }
        .dsp-stmt-who { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; font-size: 13px; }
        .dsp-role { color: var(--muted); }
        .dsp-acct { color: var(--muted); font-family: ui-monospace, monospace; font-size: 11.5px; }
        .dsp-ev { margin: 8px 0 0; padding-left: 18px; font-size: 13px; }
        .dsp-ev a { word-break: break-all; }
        .dsp-file { margin-top: 14px; }
        .dsp-roles { display: flex; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; }
        .dsp-roles label {
          display: inline-flex; align-items: center; gap: 6px; cursor: pointer;
          border: 1px solid var(--line); border-radius: 999px; padding: 5px 12px; font-size: 13px;
        }
        .dsp-roles label[data-on="yes"] { border-color: var(--accent, #e3b23c); }
        .dsp-roles input { accent-color: var(--accent, #e3b23c); }
        .dsp-links {
          width: 100%; font: inherit; font-size: 13px; font-family: ui-monospace, monospace;
          padding: 9px 12px; border-radius: 8px; border: 1px solid var(--line);
          background: rgba(0,0,0,.25); color: var(--fg); margin-bottom: 12px;
        }
        .dsp-btn.ghost { background: transparent; color: var(--fg); border: 1px solid var(--line); }
        .row { display: flex; gap: 10px; flex-wrap: wrap; }
        .dsp-note { color: var(--ok, #4ade80); font-size: 13.5px; margin: 12px 0 0; max-width: 62ch; }
        .dsp-btn {
          display: inline-block; font: inherit; font-weight: 600; font-size: 14px; padding: 10px 20px;
          border-radius: 999px; cursor: pointer; text-decoration: none;
          border: 1px solid color-mix(in srgb, var(--gold) 55%, transparent);
          background: color-mix(in srgb, var(--gold) 12%, transparent); color: var(--gold);
        }
        .dsp-btn:disabled { opacity: .5; cursor: progress; }
        .dsp-error { color: var(--red); margin: 14px 0 0; font-size: 14px; }

        .dsp-card { margin-top: 22px; }
        .dsp-head { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
        .dsp-title { font-family: var(--serif); font-size: 19px; margin: 0; }
        .dsp-state {
          font-size: 11.5px; letter-spacing: .08em; text-transform: uppercase; padding: 4px 11px;
          border-radius: 999px; border: 1px solid var(--border-hi); color: var(--muted);
        }
        .dsp-state[data-s="resolved"] { color: var(--green); border-color: color-mix(in srgb, var(--green) 45%, transparent); }
        .dsp-state[data-s="voting"] { color: var(--gold); border-color: color-mix(in srgb, var(--gold) 45%, transparent); }
        .dsp-reason { color: var(--text); margin: 14px 0 0; font-size: 15px; line-height: 1.6; }
        .dsp-meta { display: grid; gap: 4px; margin: 16px 0 0; font-size: 12.5px; color: var(--faint); font-family: var(--mono); }
        .dsp-meta span { overflow-wrap: anywhere; }

        .dsp-panel { display: flex; gap: 8px; flex-wrap: wrap; margin: 18px 0 0; }
        .dsp-seat {
          font-size: 13px; padding: 5px 12px; border-radius: 999px;
          border: 1px solid var(--border-hi); color: var(--muted);
        }
        .dsp-seat[data-voted="yes"] { color: var(--text); border-color: color-mix(in srgb, var(--green) 40%, transparent); }

        .dsp-votes { margin: 20px 0 0; display: grid; gap: 14px; }
        .dsp-vote { border-left: 2px solid var(--border-hi); padding-left: 14px; }
        .dsp-vote[data-v="release"] { border-left-color: var(--green); }
        .dsp-vote[data-v="refund"] { border-left-color: var(--red); }
        .dsp-vote[data-v="split"] { border-left-color: var(--gold); }
        .dsp-vote-who { font-size: 13.5px; color: var(--text); font-weight: 600; }
        .dsp-vote-why { font-size: 14px; color: var(--muted); margin: 4px 0 0; line-height: 1.55; }
        .dsp-vote-share { font-weight: 400; color: var(--muted); }
        /* The removal board. Deliberately plain: who judges is a fact to be
           read, not a feature to be sold. */
        .dsp-removals { margin-top: 28px; }
        .dsp-removals h2 { font-family: var(--serif); font-size: 19px; margin: 0 0 8px; }
        .dsp-motion {
          margin: 16px 0 0; padding: 14px 16px;
          border: 1px solid var(--gold); border-radius: var(--radius-sm);
          background: color-mix(in srgb, var(--gold) 6%, transparent);
        }
        .dsp-move { margin-top: 18px; }
        .dsp-move summary { cursor: pointer; font-size: 14px; color: var(--gold); }
        .dsp-move select {
          width: 100%; margin: 10px 0; font: inherit; font-size: 14px;
          padding: 10px 12px; border-radius: var(--radius-sm);
          border: 1px solid var(--border); background: var(--surface); color: var(--text);
        }
        /* The divisor a split needs. */
        .dsp-split {
          margin: 0 0 14px; padding: 12px 14px;
          border: 1px solid var(--border); border-radius: var(--radius-sm);
        }
        .dsp-split label { display: block; font-size: 14px; margin-bottom: 8px; }
        .dsp-split label span { color: var(--muted); }
        .dsp-split input[type="range"] { width: 100%; accent-color: var(--gold); padding: 0; border: 0; background: none; }
        .dsp-split p { margin: 8px 0 0; font-size: 12.5px; color: var(--faint); line-height: 1.5; }

        .dsp-outcome {
          margin: 20px 0 0; padding: 14px 18px; border-radius: var(--radius-sm);
          border: 1px solid color-mix(in srgb, var(--green) 32%, transparent);
          background: color-mix(in srgb, var(--green) 7%, transparent); font-size: 14.5px;
        }
        .dsp-deadlock {
          margin: 20px 0 0; padding: 14px 18px; border-radius: var(--radius-sm);
          border: 1px solid color-mix(in srgb, var(--red) 32%, transparent); font-size: 14.5px; color: var(--muted);
        }

        .dsp-cast { margin: 22px 0 0; padding-top: 20px; border-top: 1px solid var(--border); }
        .dsp-cast h3 { font-family: var(--serif); font-size: 16px; margin: 0 0 4px; }
        .dsp-cast > p { color: var(--muted); font-size: 13.5px; margin: 0 0 14px; }
        /* ── The fold ────────────────────────────────────────────────
           Each dispute prints its reason, seed, panel, statements and
           rulings in full, so two of them fill the page and a reader
           scrolls past what is settled to reach what is live. The header
           is the control: a whole row is an easier target than a glyph,
           and it keeps the chevron and the title from drifting apart. */
        .dsp-toggle {
          display: flex; align-items: center; gap: 10px;
          background: none; border: 0; padding: 0; margin: 0;
          cursor: pointer; color: inherit; font: inherit; text-align: left;
        }
        .dsp-chev {
          display: inline-block; color: var(--muted); font-size: 19px; line-height: 1;
          transition: transform 0.18s ease, color 0.18s ease;
        }
        .dsp-card[data-open="yes"] .dsp-chev { transform: rotate(90deg); }
        .dsp-toggle:hover .dsp-chev { color: var(--gold); }
        .dsp-toggle:focus-visible { outline: 2px solid var(--gold); outline-offset: 4px; border-radius: 6px; }
        /* Folded, the header alone says nothing about where it got to. */
        .dsp-folded { margin: 6px 0 0; color: var(--muted); font-size: 13px; }
        .dsp-folded strong { color: var(--gold); font-weight: 600; }
        .dsp-choices { display: grid; gap: 8px; margin-bottom: 14px; }
        .dsp-choice {
          display: flex; gap: 10px; align-items: flex-start; padding: 11px 14px; cursor: pointer;
          border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: 14px;
        }
        .dsp-choice[data-on="yes"] { border-color: var(--gold); background: color-mix(in srgb, var(--gold) 8%, transparent); }
        .dsp-choice small { display: block; color: var(--faint); font-size: 12.5px; margin-top: 2px; }
        .dsp-why {
          width: 100%; font: inherit; font-size: 14px; padding: 11px 14px; border-radius: var(--radius-sm);
          border: 1px solid var(--border); background: var(--surface); color: var(--text); resize: vertical;
          min-height: 84px; margin-bottom: 14px;
        }
      `}</style>
    </div>
  );
}

function DisputeCard({ dispute, me, onChanged }: { dispute: Dispute; me: Me | null; onChanged: () => void }) {
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  /* Default to an even divide: the commonest intent, and the value the panel
     falls back to if nobody names one. */
  const [splitPct, setSplitPct] = useState(50);
  const [reasoning, setReasoning] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /* Filing a statement. Separate state from voting: an arbiter reading the
     record and a party answering it are different people doing different
     things, and sharing a busy flag would disable one while the other works. */
  const [stBody, setStBody] = useState("");
  const [stLinks, setStLinks] = useState("");
  const [stBusy, setStBusy] = useState(false);
  const [stError, setStError] = useState<string | null>(null);
  const [filing, setFiling] = useState(false);

  async function fileStatement() {
    setStError(null);
    if (stBody.trim().length < 20) return setStError("Say at least a sentence or two.");
    setStBusy(true);
    try {
      const wallet = (window as any).concordium;
      if (!wallet) throw new Error("The Concordium wallet extension is not available in this browser.");
      const account = await wallet.connect();
      if (!account) throw new Error("The wallet did not return an account.");
      const issued = await (await fetch(`${DAEMON_URL}/api/verify/challenge`)).json();
      if (!issued?.challenge) throw new Error(issued?.error ?? "Could not reach the Concordium node.");
      const signature = await wallet.signMessage(account, issued.challenge);

      const res = await fetch(`${DAEMON_URL}/api/disputes/statement`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disputeId: dispute.id,
          account,
          body: stBody,
          evidence: stLinks
            .split(/[\s,]+/)
            .map((x) => x.trim())
            .filter(Boolean),
          challenge: issued.challenge,
          signature,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not file that statement.");
      setStBody("");
      setStLinks("");
      setFiling(false);
      onChanged();
    } catch (e: any) {
      setStError(String(e?.message ?? e));
    } finally {
      setStBusy(false);
    }
  }

  const ruled = dispute.votes.length > 0;
  /* Both sides of the commission, and only them. The server derived this from
     the Concordium account behind the signed-in worker, using the same
     sideOf() the write path enforces — so the button and the rule cannot
     drift apart the way they did when the UI guessed. */
  const isParty = dispute.yourRole === "contractor" || dispute.yourRole === "client";
  const partiesKnown = !!(dispute.contractorAddress || dispute.clientAddress);
  const alreadyFiled = !!me?.account && dispute.statements.some((st) => st.account === me.account);
  const seated = !!me?.arbiterId && dispute.panel.some((p) => p.id === me.arbiterId);
  const alreadyVoted =
    !!me?.handle && dispute.votes.some((v) => v.arbiter === me.handle);
  const canVote = seated && !alreadyVoted && dispute.status === "voting";

  async function cast() {
    setError(null);
    if (!verdict) return setError("Pick a verdict.");
    if (reasoning.trim().length < 15) return setError("Write your reasoning — it goes on the public record beside the money.");
    setBusy(true);
    try {
      const wallet = (window as any).concordium;
      if (!wallet) throw new Error("The Concordium wallet extension is not available in this browser.");
      const account = await wallet.connect();
      if (!account) throw new Error("The wallet did not return an account.");

      /* The challenge is minted server-side, like every other proof here. */
      const issued = await (await fetch(`${DAEMON_URL}/api/verify/challenge`)).json();
      if (!issued?.challenge) throw new Error(issued?.error ?? "Could not reach the Concordium node.");

      /*
       * Sign the RULING, not a bare challenge.
       *
       * A signature over the challenge alone attested only that someone held
       * this account at that moment — the verdict and the contractor's share
       * rode beside it, unsigned, and could have been recorded as something
       * else. The server owns the exact text so two copies of the format
       * cannot drift apart, and the wallet popup now shows the arbiter what
       * they are actually ruling rather than a hex string.
       */
      const built = await (
        await fetch(`${DAEMON_URL}/api/disputes/vote/message`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            disputeId: dispute.id,
            verdict,
            challenge: issued.challenge,
            splitBps: Math.round(splitPct * 100),
          }),
        })
      ).json();
      if (!built?.message) throw new Error(built?.error ?? "Could not prepare the ruling to sign.");

      const signature = await wallet.signMessage(account, built.message);

      const res = await fetch(`${DAEMON_URL}/api/disputes/vote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disputeId: dispute.id,
          arbiterId: me!.arbiterId,
          verdict,
          reasoning,
          challenge: issued.challenge,
          signature,
          splitBps: Math.round(splitPct * 100),
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "The vote was not recorded.");
      onChanged();
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      setError(/reject|denied|cancel/i.test(msg) ? "You closed the wallet before signing. Nothing was recorded." : msg);
    }
    setBusy(false);
  }

  const voted = new Set(dispute.votes.map((v) => v.arbiter));

  /*
   * Collapsed by default once it is over.
   *
   * Every dispute renders its full reason, seed, panel, statements and
   * rulings, so two of them fill the page and a reader scrolls past a
   * finished one to reach the live one. What is settled is reference; what
   * is open needs attention. A resolved dispute opens on a click and is
   * never hidden — collapsing a public record would defeat its purpose.
   *
   * One deliberate exception: a dispute you are seated on or party to stays
   * open whatever its state, because it is the one you came here for.
   */
  const yours = seated || isParty;
  const [open, setOpen] = useState(dispute.status === "voting" || yours);

  /*
   * Open it once we LEARN it is yours.
   *
   * useState runs its initializer on the first render only, and `me` arrives
   * from /api/arbiter/me afterwards — so on first paint `yours` is always
   * false and a resolved dispute of your own folded itself and stayed that
   * way. The folded line said "yours" while the card was shut, which is how
   * this was caught: the summary knew something the fold did not.
   *
   * Keyed on `yours` rather than on every render, so it opens when the
   * answer changes and never re-opens a card someone has since collapsed by
   * hand.
   */
  useEffect(() => {
    if (yours) setOpen(true);
  }, [yours]);

  return (
    <div className="panel dsp-card" data-open={open ? "yes" : "no"}>
      <div className="dsp-head">
        <button
          className="dsp-toggle"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={open ? "Collapse this dispute" : "Expand this dispute"}
        >
          <span className="dsp-chev" aria-hidden="true">
            ›
          </span>
          <h2 className="dsp-title">
            Escrow {dispute.escrowId} · milestone {dispute.milestoneIndex}
          </h2>
        </button>
        <span className="dsp-state" data-s={dispute.status}>
          {dispute.status === "resolved" ? `resolved — ${dispute.outcome}` : dispute.status}
        </span>
      </div>

      {/* Collapsed, the header alone says nothing about where the dispute has
          got to, so the one line that matters stays visible: how many seats
          have ruled, and whether you are in it. */}
      {!open && (
        <p className="dsp-folded">
          {dispute.votes.length} of {dispute.panel.length} ruled
          {dispute.statements.length > 0 && ` · ${dispute.statements.length} on the record`}
          {yours && <strong> · yours</strong>}
        </p>
      )}

      {open && (
        <>
        {/*
          The way back to the job itself.
          An arbiter was being asked to decide whether delivered work meets a
          brief, while looking at a page that shows neither the brief nor the
          work — only the sentence someone wrote about them. The commission page
          has the acceptance criteria, the delivery, Patron's review and the
          whole timeline, and there was no link to it from here at all.
        */}
        <Link className="dsp-open" to={`/jobs/${dispute.escrowId}`}>
          Open commission #{dispute.escrowId} — the brief, the delivery and everything that happened →
        </Link>

        <p className="dsp-reason">
          Raised by the {dispute.raisedBy}: “{dispute.reason}”
        </p>

        <div className="dsp-meta">
          <span>drawn from Concordium block {dispute.seedBlockHash ?? "—"}</span>
          <span>at height {dispute.seedBlockHeight ?? "—"} · recompute the draw yourself</span>
        </div>

        <div className="dsp-panel">
          {dispute.panel.map((p) => (
            <span key={p.id} className="dsp-seat" data-voted={voted.has(p.handle) ? "yes" : "no"}>
              {p.handle}
              {voted.has(p.handle) ? " ✓" : " · yet to rule"}
            </span>
          ))}
        </div>

        {dispute.votes.length > 0 && (
          <div className="dsp-votes">
            {dispute.votes.map((v, i) => (
              <div key={i} className="dsp-vote" data-v={v.verdict}>
                <div className="dsp-vote-who">
                  {v.arbiter} voted {v.verdict}
                  {v.verdict === "split" && typeof v.splitBps === "number" && (
                    <span className="dsp-vote-share"> · {(v.splitBps / 100).toFixed(0)}% to the contractor</span>
                  )}
                </div>
                <p className="dsp-vote-why">“{v.reasoning}”</p>
              </div>
            ))}
          </div>
        )}

        {dispute.status === "resolved" && (
          <div className="dsp-outcome">
            Resolved: <strong>{dispute.outcome}</strong>
            {dispute.outcome === "split" && typeof dispute.splitBps === "number" && (
              <>
                {" "}
                — <strong>{(dispute.splitBps / 100).toFixed(0)}%</strong> to the contractor, the median of the
                shares the split voters named
              </>
            )}
            .{" "}
            {/* This read "Patron executed this ruling". It did not, and
                cannot: settling an escrow calls resolveDispute on SecureFlow,
                which only an arbiter authorised on that contract may do, and
                Patron deliberately is not one — it is the party holding the
                money. The ruling is final and published; moving the funds to
                match is a separate act by someone who is not holding them. */}
            Patron had no vote in it, and cannot move the escrow itself: settling calls the SecureFlow contract,
            which only an authorised on-chain arbiter may do. The party holding the money does not get to release
            it.
          </div>
        )}

        {dispute.status === "voting" && dispute.votes.length >= dispute.panel.length && (
          <div className="dsp-deadlock">
            Every seat has ruled and no verdict holds a majority. Patron will not break a tie in a dispute over money
            it is holding — the escrow stays locked pending a wider panel.
          </div>
        )}

        {/* What each side says. Shown to everyone, not only the panel — a
            record a reader cannot see is not a public record. */}
        <div className="dsp-record">
          <h4>
            The record
            {dispute.statements.length > 0 && <span className="dsp-count">{dispute.statements.length}</span>}
          </h4>
          {dispute.statements.length === 0 ? (
            <p className="dsp-empty">
              {partiesKnown
                ? "Only the account above has been heard from. The other party can answer it until the first ruling is signed; nobody else can write to this record."
                : "This dispute was raised before Patron recorded which addresses the two sides held, so it cannot tell a party from a passer-by here — and rather than let anyone write to the record, it lets nobody. The panel rules on the account above and the work itself."}
            </p>
          ) : (
            dispute.statements.map((st) => (
              <div key={st.id} className="dsp-stmt">
                <div className="dsp-stmt-who">
                  <strong>{st.handle ?? st.account.slice(0, 10) + "…"}</strong>
                  <span className="dsp-role">the {st.role}</span>
                  <span className="dsp-acct">{st.account.slice(0, 12)}…</span>
                </div>
                <p>{st.body}</p>
                {st.evidence.length > 0 && (
                  <ul className="dsp-ev">
                    {st.evidence.map((u) => (
                      <li key={u}>
                        <a href={u} target="_blank" rel="noreferrer noopener">
                          {u.length > 70 ? u.slice(0, 70) + "…" : u}
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))
          )}

          {ruled ? (
            <p className="dsp-empty">
              The record closed when the first ruling was signed. A statement filed now would be read by some of the
              panel and not others.
            </p>
          ) : dispute.status !== "voting" ? null : isParty && alreadyFiled ? (
            /* One statement per account is the server's rule — an unlimited
               channel lets the louder side bury the other. Showing the form to
               someone who has already filed just moves that refusal to after
               they have written a second one and signed it. */
            <p className="dsp-empty">
              You have had your say on this record. One statement each: an unlimited channel lets one side bury the
              other, which is the imbalance this exists to fix.
            </p>
          ) : !isParty ? (
            /*
             * Read-only, and said out loud.
             *
             * This button used to be offered to everyone, including people who
             * were not signed in: clicking it popped a Concordium signature
             * request for a write the server would then refuse. Teaching people
             * to approve wallet prompts for actions that cannot succeed is the
             * exact habit that gets wallets drained, and it made Patron look
             * like it had no authorisation at all — when in fact the refusal
             * was working, just one step too late to be visible as a rule.
             *
             * The server decides the role (yourRole); this only renders it.
             */
            <p className="dsp-empty">
              {dispute.yourRole === "arbiter"
                ? "You are reading this as an arbiter. The record is for the two parties to write and for the panel to weigh — your part is the ruling below, with your reasoning."
                : !partiesKnown
                  ? "Nobody can write to this record: Patron does not know which addresses the two sides held on this commission, so it cannot tell a party from a passer-by."
                  : me?.known
                    ? "You are not the contractor or the client on this commission, so you can read this record but not write to it. A record a passer-by can add to is not evidence."
                    : "Sign in as the contractor or the client on this commission to add your account. Anyone can read the record; only the two parties can write to it."}
            </p>
          ) : !filing ? (
            <button className="dsp-btn ghost" onClick={() => setFiling(true)}>
              Add your account of what happened
            </button>
          ) : (
            <div className="dsp-file">
              <textarea
                className="dsp-why"
                placeholder="What happened, in your words. Name the acceptance criteria you think were or were not met."
                value={stBody}
                onChange={(e) => setStBody(e.target.value)}
              />
              <input
                className="dsp-links"
                placeholder="Links to evidence, separated by spaces (optional)"
                value={stLinks}
                onChange={(e) => setStLinks(e.target.value)}
                spellCheck={false}
              />
              <div className="row">
                <button className="dsp-btn" onClick={fileStatement} disabled={stBusy}>
                  {stBusy ? "Signing…" : "Sign and file"}
                </button>
                <button className="dsp-btn ghost" onClick={() => setFiling(false)} disabled={stBusy}>
                  Cancel
                </button>
              </div>
              <p className="dsp-empty">
                Signed by your Concordium account and published in full. Patron already knows which side of this
                commission you are — it decided who to hire and recorded who funded the escrow — so your role is not
                something you tell it.
              </p>
              {stError && <p className="dsp-error">{stError}</p>}
            </div>
          )}
        </div>

        {canVote && (
          <div className="dsp-cast">
            {/* The record, before the controls. An arbiter should read what
                both sides said before they are shown three buttons. */}
            <h3>You are on this panel</h3>
            <p>Your ruling is signed by your Concordium account and published with your reasoning.</p>
            <div className="dsp-choices">
              {VERDICTS.map((v) => (
                <label key={v.key} className="dsp-choice" data-on={verdict === v.key ? "yes" : "no"}>
                  <input
                    type="radio"
                    name={`v-${dispute.id}`}
                    checked={verdict === v.key}
                    onChange={() => setVerdict(v.key)}
                  />
                  <span>
                    <strong>{v.label}</strong>
                    <small>{v.blurb}</small>
                  </span>
                </label>
              ))}
            </div>
            {/*
              A split needs a divisor.
              The contract settles a dispute as two explicit amounts, so
              "split" was a verdict the panel could reach and nothing could
              carry out. Each arbiter voting split names a share; the panel's
              result is the MEDIAN of those, so one arbiter typing 0 or 100
              cannot drag it.
            */}
            {verdict === "split" && (
              <div className="dsp-split">
                <label htmlFor={`split-${dispute.id}`}>
                  Contractor gets <strong>{splitPct}%</strong>
                  <span> · client gets {100 - splitPct}%</span>
                </label>
                <input
                  id={`split-${dispute.id}`}
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={splitPct}
                  onChange={(e) => setSplitPct(Number(e.target.value))}
                />
                <p>
                  Your figure, not the panel's. The outcome is the median of the shares every split voter names, so
                  a single outlier cannot move it.
                </p>
              </div>
            )}

            <textarea
              className="dsp-why"
              placeholder="Why. Name the acceptance criteria that were or were not met."
              value={reasoning}
              onChange={(e) => setReasoning(e.target.value)}
            />
            <button className="dsp-btn" onClick={cast} disabled={busy}>
              {busy ? "Signing…" : "Sign and submit the ruling"}
            </button>
            {error && <p className="dsp-error">{error}</p>}
          </div>
        )}
        {seated && alreadyVoted && (
          <p style={{ marginTop: 18, fontSize: 13.5, color: "var(--faint)" }}>
            You have ruled on this dispute. A vote cannot be changed — it is signed.
          </p>
        )}
        </>
      )}
    </div>
  );
}

/**
 * The removal board: who sits, and any motion to change that.
 *
 * Visible to everyone, like the rest of the record — who judges disputes is
 * exactly the kind of thing that should not be decided out of sight. Only
 * seated arbiters can act on it, and the server enforces that independently;
 * this only decides what is rendered.
 */
function RemovalBoard({
  arbiters,
  removals,
  me,
  onChanged,
}: {
  arbiters: { id: string; handle: string }[];
  removals: Removal[];
  me: Me | null;
  onChanged: () => void;
}) {
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const seated = !!me?.arbiterId;
  const open = removals.filter((r) => r.status === "open");
  const past = removals.filter((r) => r.status !== "open");

  async function move() {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(`${DAEMON_URL}/api/arbiter/removals`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ moverId: me?.arbiterId, arbiterId: target, reason }),
      });
      const b = await res.json();
      if (!res.ok) throw new Error(b.error ?? "The motion was not opened.");
      setTarget("");
      setReason("");
      onChanged();
    } catch (e: any) {
      setError(String(e?.message ?? e));
    }
    setBusy(false);
  }

  return (
    <div className="panel dsp-removals">
      <h2>The pool, and who may leave it</h2>
      <p className="dsp-empty">
        {arbiters.length} seated. An arbiter is removed by the other arbiters, never by Patron — an agent that can
        unseat the judges of disputes over money it is holding has taken back the power the panel exists to give
        away. A motion needs a majority of the eligible, and the arbiter in question never votes on their own.
      </p>

      <div className="dsp-panel">
        {arbiters.map((a) => (
          <span key={a.id} className="dsp-seat" data-voted="no">
            {a.handle}
          </span>
        ))}
      </div>

      {open.map((r) => (
        <RemovalCard key={r.id} removal={r} me={me} onChanged={onChanged} />
      ))}

      {seated && (
        <details className="dsp-move">
          <summary>Move to remove an arbiter</summary>
          <p className="dsp-empty">
            Published with your name on it, and decided by everyone else seated. Say what they did, not what you
            think of them.
          </p>
          <select value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">Which seat…</option>
            {arbiters
              .filter((a) => a.id !== me?.arbiterId)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.handle}
                </option>
              ))}
          </select>
          <textarea
            className="dsp-why"
            placeholder="What they did. Point at rulings, not at people."
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <button className="dsp-btn" onClick={move} disabled={busy || !target || reason.trim().length < 30}>
            {busy ? "Opening…" : "Open the motion"}
          </button>
          {error && <p className="dsp-error">{error}</p>}
        </details>
      )}

      {past.length > 0 && (
        <div className="dsp-votes">
          {past.map((r) => (
            <div key={r.id} className="dsp-vote" data-v={r.status === "carried" ? "refund" : "release"}>
              <div className="dsp-vote-who">
                {r.arbiter} — motion {r.status} ({r.support} to remove, {r.against} to keep, of {r.eligible})
              </div>
              <p className="dsp-vote-why">“{r.reason}”</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** One open motion: the case, the votes so far, and your vote if you have one. */
function RemovalCard({ removal, me, onChanged }: { removal: Removal; me: Me | null; onChanged: () => void }) {
  const [reasoning, setReasoning] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mine = !!me?.arbiterId && me.arbiterId === removal.arbiterId;
  const voted = !!me?.handle && removal.votes.some((v) => v.voter === me.handle);
  const canVote = !!me?.arbiterId && !mine && !voted;

  async function vote(support: boolean) {
    setError(null);
    if (reasoning.trim().length < 15) return setError("Say why — it goes on the record beside the motion.");
    setBusy(true);
    try {
      const wallet = (window as any).concordium;
      if (!wallet) throw new Error("The Concordium wallet extension is not available in this browser.");
      const account = await wallet.connect();
      if (!account) throw new Error("The wallet did not return an account.");

      const issued = await (await fetch(`${DAEMON_URL}/api/verify/challenge`)).json();
      if (!issued?.challenge) throw new Error(issued?.error ?? "Could not reach the Concordium node.");

      /* Sign the motion and the direction, not a bare challenge — taking
         someone's seat is a decision somebody has to be held to. */
      const built = await (
        await fetch(`${DAEMON_URL}/api/arbiter/removals/message`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ removalId: removal.id, support, challenge: issued.challenge }),
        })
      ).json();
      if (!built?.message) throw new Error(built?.error ?? "Could not prepare the vote to sign.");

      const signature = await wallet.signMessage(account, built.message);
      const res = await fetch(`${DAEMON_URL}/api/arbiter/removals/vote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          removalId: removal.id,
          voterId: me?.arbiterId,
          support,
          reasoning,
          challenge: issued.challenge,
          signature,
        }),
      });
      const b = await res.json();
      if (!res.ok) throw new Error(b.error ?? "The vote was not recorded.");
      onChanged();
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      setError(/reject|denied|cancel/i.test(msg) ? "You closed the wallet before signing. Nothing was recorded." : msg);
    }
    setBusy(false);
  }

  return (
    <div className="dsp-motion">
      <div className="dsp-vote-who">
        Motion to remove <strong>{removal.arbiter}</strong>, moved by {removal.openedBy}
      </div>
      <p className="dsp-vote-why">“{removal.reason}”</p>
      <p className="dsp-empty">
        {removal.support} to remove · {removal.against} to keep · {removal.needed} of {removal.eligible} eligible
        needed to carry
      </p>

      {removal.votes.map((v, i) => (
        <div key={i} className="dsp-vote" data-v={v.support ? "refund" : "release"}>
          <div className="dsp-vote-who">
            {v.voter} voted {v.support ? "remove" : "keep"}
          </div>
          <p className="dsp-vote-why">“{v.reasoning}”</p>
        </div>
      ))}

      {mine && <p className="dsp-empty">This motion is about your seat. You do not vote on it.</p>}

      {canVote && (
        <div className="dsp-cast">
          <textarea
            className="dsp-why"
            placeholder="Why you would remove them, or why you would not."
            value={reasoning}
            onChange={(e) => setReasoning(e.target.value)}
          />
          <div className="row">
            <button className="dsp-btn" onClick={() => vote(true)} disabled={busy}>
              {busy ? "Signing…" : "Sign: remove"}
            </button>
            <button className="dsp-btn ghost" onClick={() => vote(false)} disabled={busy}>
              Sign: keep
            </button>
          </div>
          {error && <p className="dsp-error">{error}</p>}
        </div>
      )}
      {voted && !mine && <p className="dsp-empty">You have voted on this motion. It is signed and cannot change.</p>}
    </div>
  );
}
