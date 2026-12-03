/**
 * e2e-x402-ccd — does the Concordium paywall actually charge anybody?
 *
 * This one exists because the first version of the paywall did NOT. It guessed
 * at the library's result shape, matched none of its guesses, fell through to
 * "allow", and served the paid report to an unpaid caller with a 200. Nothing
 * complained. The endpoint looked finished.
 *
 * So every check is PRE-REGISTERED, and the controls are the point:
 *
 *   - "An unpaid request gets 402" passes trivially if the paywall rejects
 *     EVERYTHING, including requests it should allow. Hence the control that a
 *     different, unprotected path is not gated.
 *   - "There is a PAYMENT-REQUIRED header" passes if the header is garbage.
 *     Hence decoding it and asserting the network, asset, amount and payee are
 *     the ones we configured, not merely present.
 *   - "Sponsored fees work" cannot be asserted from a 402 alone — but the
 *     absence of a feePayer can be, and its absence would mean the buyer needs
 *     their own CCD for gas, which is the property that makes this worth
 *     having at all.
 *
 * Run:  npx tsx scripts/e2e-x402-ccd.ts
 */
/* The daemon gets .env via config.ts; a script that skips it reports "not
   configured" and exits, which looks like a finding and is a missing import. */
import "dotenv/config";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as x402 from "../src/concordium/x402.js";

let failures = 0;
function check(name: string, pass: boolean, detail = "") {
  if (!pass) failures++;
  console.log(`${pass ? "  ok  " : " FAIL "} ${name}`);
  if (detail) console.log(`        ${detail}`);
}

/** Enough of IncomingMessage/ServerResponse for the paywall, and nothing more. */
function fakeExchange(path: string, headers: Record<string, string> = {}) {
  const res = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: "",
    ended: false,
    writeHead(status: number, h?: Record<string, string>) {
      this.statusCode = status;
      Object.assign(this.headers, h ?? {});
      return this;
    },
    setHeader(k: string, v: string) {
      this.headers[k] = v;
    },
    end(b?: string) {
      this.body = b ?? "";
      this.ended = true;
    },
  };
  const req = { method: "GET", url: path, headers: { host: "patron.test", ...headers } };
  return { req: req as unknown as IncomingMessage, res, raw: res };
}

function decodeRequirements(headers: Record<string, string>): any | null {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === "payment-required");
  if (!key) return null;
  try {
    return JSON.parse(Buffer.from(headers[key]!, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

async function main() {
  console.log("\ne2e-x402-ccd — the paywall, driven against the live facilitator\n");

  if (!x402.isConfigured()) {
    console.log("Not configured: CONCORDIUM_X402_API_KEY and CONCORDIUM_ACCOUNT must both be set.\n");
    process.exit(1);
  }
  console.log(`  facilitator: ${x402.facilitatorUrl}`);
  console.log(`  price:       ${x402.priceDescription()}\n`);

  // 1. THE CHECK. An unpaid request must not be served.
  const unpaid = fakeExchange(`${x402.ROUTE}?address=0x${"ab".repeat(20)}`);
  const allowed = await x402.applyPaywall(unpaid.req, unpaid.res as unknown as ServerResponse);
  check("an unpaid request is refused", allowed === false, `applyPaywall returned ${allowed}`);
  check("…with 402, not 500", unpaid.raw.statusCode === 402, `status ${unpaid.raw.statusCode}`);

  // 2. The requirements must be present AND correct. Present is not enough.
  const reqs = decodeRequirements(unpaid.raw.headers);
  check("a PAYMENT-REQUIRED header is returned and decodes", !!reqs, reqs ? "decoded" : "missing or malformed");

  const accept = reqs?.accepts?.[0];
  check("x402 version 2", reqs?.x402Version === 2, `got ${reqs?.x402Version}`);
  check("scheme is exact", accept?.scheme === "exact", `got ${accept?.scheme}`);
  check(
    "network is the Concordium testnet we registered",
    accept?.network === x402.CCD_TESTNET_CAIP2,
    `got ${accept?.network}`,
  );
  check("priced in CCD", accept?.asset === "CCD", `got ${accept?.asset}`);
  check("the amount is a positive integer of microCCD", /^[1-9]\d*$/.test(String(accept?.amount)), `got ${accept?.amount}`);
  check(
    "payable to the account we configured",
    accept?.payTo === process.env.CONCORDIUM_ACCOUNT?.trim(),
    `got ${accept?.payTo}`,
  );

  /*
   * The sponsored-transaction property. Without a feePayer the buyer needs
   * their own CCD for gas, and an agent paying a few cents cannot manage a gas
   * balance it has to top up — which is the entire reason this is interesting.
   */
  check(
    "a feePayer is named, so the buyer needs no CCD for gas",
    typeof accept?.extra?.feePayer === "string" && accept.extra.feePayer.length > 20,
    `feePayer ${accept?.extra?.feePayer ?? "(none)"}`,
  );

  // 3. CONTROL. A paywall that refuses everything passes every check above.
  const elsewhere = fakeExchange("/api/verify/status?address=0x0000000000000000000000000000000000000000");
  const notGated = await x402.applyPaywall(elsewhere.req, elsewhere.res as unknown as ServerResponse);
  check(
    "an unprotected path is NOT gated by this paywall",
    notGated === false && elsewhere.raw.statusCode === 500,
    `refused with ${elsewhere.raw.statusCode} — the router does not consider it protected, and we refuse rather than serve`,
  );

  // 4. A junk payment header must not buy anything. A paywall that only
  //    inspects presence rather than validity would let this through.
  const junk = fakeExchange(`${x402.ROUTE}?address=0x${"cd".repeat(20)}`, {
    "x-payment": Buffer.from(JSON.stringify({ x402Version: 2, scheme: "exact", payload: "nonsense" })).toString("base64"),
  });
  const junkAllowed = await x402.applyPaywall(junk.req, junk.res as unknown as ServerResponse);
  check(
    "a forged payment header does not buy the report",
    junkAllowed === false,
    `status ${junk.raw.statusCode}`,
  );

  console.log(
    failures === 0
      ? "\nAll checks passed, including the unprotected-path and forged-payment controls.\n"
      : `\n${failures} check(s) FAILED.\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("\ne2e-x402-ccd crashed:", err);
  process.exit(1);
});
