import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { DAEMON_URL } from "../api";
import { detectWallet, type WalletApi } from "../concordiumWallet";

/**
 * /verify — prove a real person stands behind a contractor.
 *
 * WHAT THIS PAGE IS CAREFUL ABOUT
 *
 * It is asking a stranger to open their identity wallet, and most people who
 * reach it will never have heard of Concordium. So it says, before the button,
 * exactly what leaves their wallet and what Patron keeps — and the answer is
 * that the wallet returns yes/no and Patron stores the sentences, never the
 * date of birth or the country.
 *
 * It also says plainly that this is optional, because it is. Unverified work is
 * still paid. Verification settles ties. A page that implied otherwise would be
 * extracting a credential under false pretences.
 *
 * THE CHALLENGE COMES FROM THE SERVER, ALWAYS.
 *
 * Nothing here invents the bytes being signed. The daemon mints a single-use,
 * block-anchored challenge and verifies the result against it. A page that
 * generated its own challenge would be the party under test writing its own
 * exam paper — the wallet would happily prove a statement against any 32 bytes,
 * and we would learn only that the applicant owns a wallet.
 */

type Phase = "idle" | "connecting" | "proving" | "submitting" | "done" | "error";

interface Status {
  known: boolean;
  verified: boolean;
  account?: string | null;
  badge?: string | null;
  verifiedAt?: number | null;
  proved?: string[];
  required?: boolean;
}

/** The three steps, shown as a rail so the wallet popups are not a surprise. */
const STEPS: { key: Phase; label: string }[] = [
  { key: "connecting", label: "Connect" },
  { key: "proving", label: "Prove" },
  { key: "submitting", label: "Check" },
];
const ORDER: Phase[] = ["idle", "connecting", "proving", "submitting", "done"];

export default function Verify() {
  const [params] = useSearchParams();
  const workerId = params.get("worker") ?? window.localStorage.getItem("patron.worker.id") ?? "";

  const [wallet, setWallet] = useState<WalletApi | null | undefined>(undefined);
  const [status, setStatus] = useState<Status | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [proved, setProved] = useState<string[]>([]);

  useEffect(() => {
    detectWallet().then(setWallet);
  }, []);

  const loadStatus = useCallback(async () => {
    if (!workerId) return;
    try {
      const res = await fetch(`${DAEMON_URL}/api/verify/status?workerId=${encodeURIComponent(workerId)}`);
      setStatus(await res.json());
    } catch {
      /* The status is a nicety; failing to read it must not block verifying. */
    }
  }, [workerId]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  /*
   * A worker id the daemon has never heard of is worse than none at all.
   *
   * It comes from localStorage, so it outlives the database that issued it: a
   * run against a local daemon, or a deploy whose volume was replaced, leaves
   * an id here that resolves to nobody. The page then showed the full Verify
   * button, took the user through connecting a wallet, building a ZK proof and
   * signing a challenge, and only at the final POST surfaced the daemon's raw
   * "no such worker" — with no hint that the remedy is to join first.
   *
   * The status response has said `known: false` the whole time; the page was
   * reading only `verified`. So: believe it, and drop the dead id rather than
   * leaving it to fail the same way on the next visit.
   */
  const unknownWorker = !!workerId && status !== null && status.known === false;
  useEffect(() => {
    if (!unknownWorker) return;
    try {
      window.localStorage.removeItem("patron.worker.id");
    } catch {
      /* Private mode. The branch below still renders; only the cleanup is lost. */
    }
  }, [unknownWorker]);

  async function run() {
    setError(null);
    if (!wallet) return;
    try {
      setPhase("connecting");
      const account = await wallet.connect();
      if (!account) throw new Error("The wallet did not return an account. Approve the connection and try again.");

      /*
       * One challenge for both halves. Fetched here and passed to both the
       * signature and the proof, so the daemon can bind them: without that,
       * "controls this account" and "is a verified adult" are two facts that
       * could belong to two different people.
       */
      const issued = await (await fetch(`${DAEMON_URL}/api/verify/challenge`)).json();
      if (!issued?.challenge) {
        throw new Error(issued?.error ?? "Patron could not reach the Concordium node. Try again in a moment.");
      }

      setPhase("proving");
      const signature = await wallet.signMessage(account, issued.challenge);
      const presentation = await wallet.requestVerifiablePresentation(issued.challenge, [
        issued.credentialStatement,
      ]);

      setPhase("submitting");
      const res = await fetch(`${DAEMON_URL}/api/verify/proof`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workerId, account, challenge: issued.challenge, signature, presentation }),
      });
      const body = await res.json();

      if (!res.ok) {
        /*
         * 503 is Patron's problem, 400 is the proof's. Saying which is not
         * pedantry: one means "try again", the other means "this did not
         * prove what it needed to", and a single "verification failed" would
         * send an honest person away thinking they had been rejected.
         */
        throw new Error(
          res.status === 503
            ? `Patron could not complete the check right now — nothing about you failed. ${(body.reasons ?? []).join("; ")}`
            : (body.reasons ?? [body.error ?? "The proof did not verify."]).join("; "),
        );
      }

      setProved(body.proved ?? []);
      setPhase("done");
      void loadStatus();
    } catch (err: any) {
      /* A user closing the wallet popup is a decision, not a failure. */
      const msg = String(err?.message ?? err);
      setError(/reject|denied|cancel/i.test(msg) ? "You closed the wallet before finishing. Nothing was sent." : msg);
      setPhase("error");
    }
  }

  const busy = phase === "connecting" || phase === "proving" || phase === "submitting";

  if (!workerId || unknownWorker) {
    return (
      <div className="page vfy">
        <div className="page-header">
          <h1>Join before you prove</h1>
        </div>
        <p className="page-sub">
          {unknownWorker
            ? "This browser was carrying a worker id that Patron does not recognise — most likely from a different " +
              "Patron instance. It has been cleared."
            : "This page needs to know who you are."}{" "}
          Verification attaches a Concordium identity to a worker, so there has to be a worker first. Join from{" "}
          <a href="/work">Get Hired</a>, then come back — or use the link the Telegram bot sends with{" "}
          <code>/verify</code>.
        </p>
      </div>
    );
  }

  if (status?.verified || phase === "done") {
    const facts = status?.verified ? (status.proved ?? []) : proved;
    return (
      <div className="page vfy">
        <div className="page-header">
          <h1>Answerable</h1>
        </div>
        <p className="page-sub">
          Verified{" "}
          {status?.verifiedAt
            ? new Date(status.verifiedAt).toLocaleDateString(undefined, { day: "numeric", month: "long" })
            : "just now"}
          . A real person stands behind this account.
        </p>

        <div className="vfy-seal panel">
          <div className="vfy-seal-mark" aria-hidden="true">
            ✓
          </div>
          <ul className="vfy-facts">
            {facts.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>

        <p className="vfy-note">
          Patron stores those sentences and nothing else. Not your date of birth, not your country, not your name
          — none of it was ever revealed to us.
        </p>
      </div>
    );
  }

  return (
    <div className="page vfy">
      <div className="page-header">
        <h1>Prove a real person is behind your account</h1>
      </div>
      <p className="page-sub">
        Patron pays strangers it has never met. This doesn't tell us who you are — it establishes that{" "}
        <em>someone</em> is answerable if a payout turns out to be fraud.
      </p>

      <div className="vfy-grid">
        <div className="panel vfy-col">
          <h2>What you prove</h2>
          <ul className="vfy-list vfy-list-prove">
            <li>You control the Concordium account you connect.</li>
            <li>You're 18 or older.</li>
            <li>You're not resident in a restricted jurisdiction.</li>
          </ul>
        </div>
        <div className="panel vfy-col">
          <h2>What Patron receives</h2>
          <ul className="vfy-list vfy-list-keep">
            <li>Yes or no to each of those. Nothing else.</li>
            <li>
              Your date of birth and country are <strong>never revealed</strong> — your wallet answers the question
              without disclosing the answer behind it.
            </li>
          </ul>
        </div>
      </div>

      {/* Always the next question, so it is answered before it is asked -- and
          answered honestly. Claiming one-person-one-account here would be a
          lie the rest of the system contradicts. */}
      <div className="panel vfy-sybil">
        <h2>This is not one person, one account</h2>
        <p>
          Patron is not claiming you can only hold one account, and it could not enforce that without collecting
          documents and becoming a data controller over them. One Concordium identity can stand behind several
          accounts, and Patron has no way to tell that it does.
        </p>
        <p>
          What it does change is the price. <strong>An address is free; an identity is not.</strong> Arriving a
          second time under a new name means proving who you are to an issuer again, with a real document — not
          generating a new keypair. And if an account ever has to be answered for, there is a person behind it who
          can be reached. That is a weaker promise than uniqueness, and one we can actually keep.
        </p>
      </div>

      <div className="keycard vfy-key">
        {status?.required ? (
          <>
            <strong>This deployment requires verification</strong> before anyone can be hired.
          </>
        ) : (
          <>
            <strong>This is optional.</strong> Unverified work is still paid in full. Verification only settles
            ties — when two applicants score the same, the one who is answerable wins.
          </>
        )}
      </div>

      {wallet === null && (
        <div className="panel vfy-warn">
          <h2>No Concordium wallet found</h2>
          <p>
            Install the <strong>Concordium Wallet for Web</strong> extension, switch it to <strong>Testnet</strong>,
            create an identity with <em>Test IDP (Personal)</em>, then reload this page.
          </p>
        </div>
      )}

      <div className="vfy-action">
        <button className="vfy-btn" onClick={run} disabled={!wallet || busy}>
          {wallet === undefined
            ? "Looking for your wallet…"
            : phase === "connecting"
              ? "Waiting for your wallet…"
              : phase === "proving"
                ? "Approve the proof in your wallet…"
                : phase === "submitting"
                  ? "Checking the proof…"
                  : "Verify with Concordium"}
        </button>

        <ol className="vfy-steps" aria-hidden={!busy}>
          {STEPS.map((s) => {
            const at = ORDER.indexOf(phase);
            const mine = ORDER.indexOf(s.key);
            const state = at > mine ? "done" : at === mine ? "now" : "todo";
            return (
              <li key={s.key} data-state={state}>
                <span className="vfy-dot" />
                {s.label}
              </li>
            );
          })}
        </ol>
      </div>

      {error && <p className="vfy-error">{error}</p>}

      <style>{`
        .vfy .page-sub { max-width: 60ch; }
        .vfy-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; margin: 28px 0 0; }
        @media (max-width: 760px) { .vfy-grid { grid-template-columns: 1fr; } }
        .vfy-col { margin-bottom: 0; }
        .vfy-col h2 {
          font-family: var(--serif); font-size: 17px; font-weight: 600; margin: 0 0 12px;
          letter-spacing: -0.01em;
        }
        .vfy-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 11px; }
        .vfy-list li {
          position: relative; padding-left: 26px; color: var(--muted); line-height: 1.6; font-size: 14.5px;
        }
        .vfy-list li::before {
          position: absolute; left: 0; top: 0; font-size: 13px; line-height: 1.7;
        }
        .vfy-list-prove li::before { content: "◆"; color: var(--gold); }
        .vfy-list-keep li::before { content: "◇"; color: var(--faint); }
        .vfy-list strong { color: var(--text); }

        .vfy-sybil { margin-top: 18px; }
        .vfy-sybil h2 {
          font-family: var(--serif); font-size: 17px; font-weight: 600; margin: 0 0 12px;
          letter-spacing: -0.01em;
        }
        .vfy-sybil p {
          color: var(--muted); line-height: 1.65; font-size: 14.5px; margin: 0 0 11px; max-width: 78ch;
        }
        .vfy-sybil p:last-child { margin-bottom: 0; }
        .vfy-sybil strong { color: var(--gold); font-weight: 600; }
        .vfy-key { margin-top: 22px; font-size: 15px; }
        .vfy-key strong { color: var(--gold); font-weight: 600; }

        .vfy-warn { border-color: color-mix(in srgb, var(--red) 40%, var(--border)); margin-top: 22px; }
        .vfy-warn h2 { font-family: var(--serif); font-size: 17px; margin: 0 0 8px; color: var(--red); }
        .vfy-warn p { color: var(--muted); margin: 0; font-size: 14.5px; }

        .vfy-action { display: flex; align-items: center; gap: 22px; flex-wrap: wrap; margin-top: 30px; }
        .vfy-btn {
          font: inherit; font-weight: 650; font-size: 15px; padding: 14px 30px; border-radius: 999px;
          cursor: pointer; color: #140f05; border: 1px solid var(--gold);
          background: linear-gradient(180deg, var(--gold) 0%, var(--gold-deep) 100%);
          box-shadow: 0 10px 30px var(--gold-glow); transition: transform .12s ease, box-shadow .2s ease;
        }
        .vfy-btn:hover:not(:disabled) { transform: translateY(-1px); box-shadow: 0 14px 38px var(--gold-glow); }
        .vfy-btn:disabled { opacity: .62; cursor: progress; box-shadow: none; transform: none; }

        .vfy-steps {
          list-style: none; display: flex; gap: 18px; margin: 0; padding: 0;
          font-size: 13px; color: var(--faint); transition: opacity .25s ease;
        }
        .vfy-steps[aria-hidden="true"] { opacity: 0; pointer-events: none; }
        .vfy-steps li { display: flex; align-items: center; gap: 7px; }
        .vfy-dot {
          width: 7px; height: 7px; border-radius: 50%; background: var(--faint); display: inline-block;
        }
        .vfy-steps li[data-state="now"] { color: var(--gold); }
        .vfy-steps li[data-state="now"] .vfy-dot {
          background: var(--gold); box-shadow: 0 0 0 0 var(--gold-glow); animation: vfy-pulse 1.4s infinite;
        }
        .vfy-steps li[data-state="done"] { color: var(--green); }
        .vfy-steps li[data-state="done"] .vfy-dot { background: var(--green); }
        @keyframes vfy-pulse {
          70% { box-shadow: 0 0 0 7px rgba(242, 193, 92, 0); }
          100% { box-shadow: 0 0 0 0 rgba(242, 193, 92, 0); }
        }

        .vfy-error { color: var(--red); margin-top: 18px; max-width: 62ch; }

        .vfy-seal {
          display: flex; gap: 22px; align-items: flex-start; margin-top: 26px;
          border-color: color-mix(in srgb, var(--green) 26%, var(--border));
          background:
            radial-gradient(620px 220px at 0% 0%, rgba(95, 211, 154, 0.09), transparent 70%),
            var(--surface);
        }
        .vfy-seal-mark {
          flex: none; width: 46px; height: 46px; border-radius: 50%;
          display: grid; place-items: center; font-size: 22px; color: var(--green);
          border: 1px solid color-mix(in srgb, var(--green) 45%, transparent);
          background: color-mix(in srgb, var(--green) 11%, transparent);
        }
        .vfy-facts { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
        .vfy-facts li {
          color: var(--text); font-size: 14.5px; line-height: 1.6; position: relative; padding-left: 20px;
          overflow-wrap: anywhere;
        }
        .vfy-facts li::before { content: "✓"; position: absolute; left: 0; color: var(--green); font-size: 12px; }
        .vfy-note { color: var(--faint); font-size: 13.5px; margin-top: 20px; max-width: 62ch; }
      `}</style>
    </div>
  );
}
