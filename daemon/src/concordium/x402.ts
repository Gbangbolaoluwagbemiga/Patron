import type { IncomingMessage, ServerResponse } from "node:http";
import { HTTPFacilitatorClient, x402HTTPResourceServer, x402ResourceServer } from "@x402/core/server";
import { ExactConcordiumScheme } from "@x402/concordium/exact/server";

/**
 * x402 on Concordium — Patron selling a service for CCD.
 *
 * WHY SELL THIS PARTICULAR THING
 *
 * Patron already knows something no other agent does: whether the holder of a
 * given Arc address has proved a Concordium identity, and what they proved.
 * That is a service, and an agent about to pay a stranger has a real reason to
 * buy it. So the paid resource is the verification report — the identity work
 * earning its keep rather than a toy endpoint priced to satisfy a checklist.
 *
 * SPONSORED TRANSACTIONS ARE THE POINT
 *
 * Concordium's x402 is not EVM's. There is no off-chain TransferWithAuthorization:
 * the client builds a V1 sponsored transaction naming the facilitator as
 * sponsor, signs only the sender slot, and never broadcasts. The facilitator
 * verifies the structure, adds the sponsor signature, submits, and waits for
 * ConcordiumBFT finality. So the buyer needs no CCD for gas at all — which is
 * the property that makes an agent paying a few cents actually viable, because
 * a gas balance it has to top up is a dependency it cannot manage alone.
 *
 * WHY THIS IS A SEPARATE MODULE FROM circle/x402-seller.ts
 *
 * Patron's Arc paywall runs on Circle's @circle-fin/x402-batching wrapper. This
 * one is the raw @x402/core resource server. They are the same protocol over
 * different rails, and pretending one abstraction covers both would mean a
 * shim that hides which chain a payment settled on — exactly the confusion the
 * chain-id work everywhere else in this codebase exists to prevent.
 */

/** Concordium testnet, as CAIP-2. Matches the genesis hash the registry reports. */
export const CCD_TESTNET_CAIP2 = "ccd:4221332d34e1694168c2a0c0b3fd0f27";

export const facilitatorUrl = (
  process.env.CONCORDIUM_X402_FACILITATOR_URL?.trim() || "https://x402-facilitator.testnet.concordium.com"
).replace(/\/+$/, "");

/** Price of one verification report, in microCCD. 0.5 CCD by default. */
const REPORT_PRICE_MICRO_CCD = process.env.CONCORDIUM_X402_PRICE_MICROCCD?.trim() || "500000";

/** Where CCD is received. Patron's own Concordium account — the badge owner. */
const PAY_TO = process.env.CONCORDIUM_ACCOUNT?.trim() || "";

export const ROUTE = "/api/verify/report";

/**
 * Configured means: we have a facilitator key AND somewhere to be paid.
 *
 * Checked as a pair rather than separately. A paywall with a key and no payTo
 * would quote a price and settle to nobody, which reads as working right up
 * until someone pays.
 */
export function isConfigured(): boolean {
  return !!process.env.CONCORDIUM_X402_API_KEY?.trim() && !!PAY_TO;
}

let httpServer: x402HTTPResourceServer | undefined;
let initializing: Promise<x402HTTPResourceServer> | undefined;

async function server(): Promise<x402HTTPResourceServer> {
  if (httpServer) return httpServer;
  /*
   * One in-flight initialization, shared. Two concurrent first requests would
   * otherwise each build a server and each call the facilitator's /supported,
   * and the second would quietly discard its own work after paying for it.
   */
  if (!initializing) {
    initializing = (async () => {
      const apiKey = process.env.CONCORDIUM_X402_API_KEY?.trim();
      if (!apiKey) throw new Error("CONCORDIUM_X402_API_KEY is not set");
      if (!PAY_TO) throw new Error("CONCORDIUM_ACCOUNT is not set — there is nowhere to be paid");

      const facilitator = new HTTPFacilitatorClient({
        url: facilitatorUrl,
        createAuthHeaders: async () => {
          const h = { Authorization: `Bearer ${apiKey}` };
          /* The same headers for both calls; the facilitator authenticates each. */
          return { verify: h, settle: h, supported: h, list: h };
        },
      } as any);

      const resource = new x402ResourceServer(facilitator);
      resource.register(CCD_TESTNET_CAIP2 as any, new ExactConcordiumScheme() as any);

      const routes = {
        [`GET ${ROUTE}`]: {
          scheme: "exact",
          network: CCD_TESTNET_CAIP2,
          payTo: PAY_TO,
          price: { amount: REPORT_PRICE_MICRO_CCD, asset: "CCD" },
          description:
            "Patron verification report: whether the holder of an Arc address has proved a Concordium identity, and what was proved.",
          mimeType: "application/json",
        },
      };

      const http = new x402HTTPResourceServer(resource, routes as any);
      /*
       * initialize() asks the facilitator what it supports and validates the
       * route against it. Failing here is the right place to fail — a route
       * that was never checked would 402 a caller for a payment the facilitator
       * cannot settle.
       */
      await http.initialize();
      httpServer = http;
      return http;
    })().catch((err) => {
      /* Let the next request try again rather than caching a dead promise. */
      initializing = undefined;
      throw err;
    });
  }
  return initializing;
}

/**
 * Apply the Concordium paywall to one request.
 *
 * Returns true when the caller has paid and the handler should run; false when
 * this function has already written a 402 or an error.
 */
export async function applyPaywall(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  let http: x402HTTPResourceServer;
  try {
    http = await server();
  } catch (err: any) {
    /*
     * 503, not 402. We cannot quote a price we are unable to settle, and a 402
     * here would invite a payment into a void.
     */
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: `The Concordium payment facilitator is unavailable: ${err?.message ?? err}`,
      }),
    );
    return false;
  }

  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const context = {
    method: (req.method ?? "GET").toUpperCase(),
    path: url.pathname,
    headers: req.headers as Record<string, string>,
    url: url.toString(),
  };

  const result: any = await http.processHTTPRequest(context as any);

  if (result?.type === "payment-required" || result?.status === 402) {
    const body = result.body ?? result.responseBody ?? result;
    res.writeHead(402, { "Content-Type": "application/json", ...(result.headers ?? {}) });
    res.end(JSON.stringify(body));
    return false;
  }

  if (result?.type === "error" || (result?.status && result.status >= 400)) {
    res.writeHead(result.status ?? 400, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result.body ?? { error: "payment could not be processed" }));
    return false;
  }

  /* Carry the settlement headers onto the success response when present. */
  if (result?.headers) {
    for (const [k, v] of Object.entries(result.headers as Record<string, string>)) res.setHeader(k, v);
  }
  return true;
}

/** What the endpoint costs, for the discovery text and the MCP tool. */
export function priceDescription(): string {
  const ccd = Number(REPORT_PRICE_MICRO_CCD) / 1e6;
  return `${ccd} CCD on Concordium testnet, gas sponsored by the facilitator`;
}
