import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { DAEMON_URL } from "../api";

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

type WalletApi = {
  connect: () => Promise<string | undefined>;
  requestVerifiablePresentation: (challenge: string, statements: unknown[]) => Promise<unknown>;
  signMessage: (account: string, message: string | { data: string; schema: string }) => Promise<unknown>;
};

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

/**
 * The extension injects `window.concordium` asynchronously, so a single check
 * on mount reports "no wallet" to people who have one. Poll briefly instead.
 */
function detectWallet(timeoutMs = 4000): Promise<WalletApi | null> {
  return new Promise((resolve) => {
    const found = (window as any).concordium;
    if (found) return resolve(found);
    const started = Date.now();
    const t = setInterval(() => {
      const w = (window as any).concordium;
      if (w) {
        clearInterval(t);
        resolve(w);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(t);
        resolve(null);
      }
    }, 150);
  });
}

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

  if (!workerId) {
    return (
      <Shell>
        <h1>Verify your identity</h1>
        <p className="muted">
          This link needs to know who you are. Open it from <a href="/work">/work</a> after joining, or use the
          link the Telegram bot sends you with <code>/verify</code>.
        </p>
      </Shell>
    );
  }

  if (status?.verified) {
    return (
      <Shell>
        <h1>You're verified</h1>
        <p className="muted">
          Since {status.verifiedAt ? new Date(status.verifiedAt).toLocaleDateString() : "recently"}.
        </p>
        <ul className="proved">{(status.proved ?? []).map((p) => <li key={p}>{p}</li>)}</ul>
        <p className="muted small">
          Patron stores those sentences. Not your date of birth, not your country, not your name — none of it was
          revealed to us.
        </p>
      </Shell>
    );
  }

  return (
    <Shell>
      <h1>Prove a real person is behind your account</h1>

      <p>
        Patron pays strangers it has never met. This doesn't tell us who you are — it establishes that{" "}
        <em>someone</em> is answerable if a payout turns out to be fraud.
      </p>

      <div className="box">
        <strong>What you prove</strong>
        <ul>
          <li>You control the Concordium account you're connecting.</li>
          <li>You're 18 or older.</li>
          <li>You're not resident in a restricted jurisdiction.</li>
        </ul>
        <strong>What Patron receives</strong>
        <ul>
          <li>Yes or no to each of the above, and nothing else.</li>
          <li>
            Your date of birth and country are <em>never revealed</em>. The proof is zero-knowledge: your wallet
            answers the question without disclosing the answer behind it.
          </li>
        </ul>
      </div>

      <p className="muted">
        {status?.required
          ? "This deployment requires verification before hiring."
          : "This is optional. Unverified work is still paid — verification only settles ties when two applicants score the same."}
      </p>

      {wallet === undefined && <p className="muted">Looking for your wallet…</p>}

      {wallet === null && (
        <div className="box warn">
          <strong>No Concordium wallet found.</strong>
          <p>
            Install the <strong>Concordium Wallet for Web</strong> browser extension, set it to{" "}
            <strong>Testnet</strong>, create an identity with <em>Test IDP (Personal)</em>, then reload this page.
          </p>
        </div>
      )}

      {wallet && (
        <button className="primary" onClick={run} disabled={phase !== "idle" && phase !== "error"}>
          {phase === "idle" || phase === "error"
            ? "Verify with Concordium"
            : phase === "connecting"
              ? "Waiting for your wallet…"
              : phase === "proving"
                ? "Approve the proof in your wallet…"
                : "Checking the proof…"}
        </button>
      )}

      {error && <p className="error">{error}</p>}

      {phase === "done" && (
        <div className="box ok">
          <strong>Verified.</strong>
          <ul className="proved">{proved.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      )}
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="verify-page">
      {children}
      <style>{`
        .verify-page { max-width: 620px; margin: 0 auto; padding: 8px 0 48px; }
        .verify-page h1 { font-size: 22px; margin: 0 0 12px; }
        .verify-page p { line-height: 1.6; }
        .verify-page .muted { opacity: .72; }
        .verify-page .small { font-size: 13.5px; }
        .verify-page .box { border: 1px solid currentColor; border-color: color-mix(in srgb, currentColor 18%, transparent);
          border-radius: 12px; padding: 14px 18px; margin: 18px 0; }
        .verify-page .box strong { display: block; margin: 8px 0 4px; }
        .verify-page .box ul { margin: 0 0 8px; padding-left: 20px; }
        .verify-page .box li { margin: 3px 0; line-height: 1.55; }
        .verify-page .box.ok { border-color: color-mix(in srgb, green 45%, currentColor); }
        .verify-page .box.warn { border-color: color-mix(in srgb, orange 55%, currentColor); }
        .verify-page button.primary { font: inherit; font-weight: 600; padding: 11px 20px; border-radius: 9px;
          border: 0; cursor: pointer; margin-top: 6px; }
        .verify-page button.primary:disabled { opacity: .55; cursor: progress; }
        .verify-page .error { color: #c0392b; margin-top: 14px; }
        .verify-page ul.proved { padding-left: 20px; }
      `}</style>
    </div>
  );
}
