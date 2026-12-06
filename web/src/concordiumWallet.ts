/**
 * The Concordium browser wallet, as both pages see it.
 *
 * This lived inside Verify.tsx until a second page needed it. Two copies of a
 * wallet shim is how one of them quietly stops matching the extension — the
 * detection timeout in particular is a guess, and a guess that has been tuned
 * in one file and not the other is worse than no guess at all.
 */

export type WalletApi = {
  connect: () => Promise<string | undefined>;
  requestVerifiablePresentation: (challenge: string, statements: unknown[]) => Promise<unknown>;
  signMessage: (account: string, message: string | { data: string; schema: string }) => Promise<unknown>;
};

/**
 * The extension injects `window.concordium` asynchronously, so a single check
 * on mount reports "no wallet" to people who have one. Poll briefly instead.
 */
export function detectWallet(timeoutMs = 4000): Promise<WalletApi | null> {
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
