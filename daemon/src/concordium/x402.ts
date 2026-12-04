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
          /*
           * X-API-Key, not Authorization: Bearer.
           *
           * Bearer was the guess and the facilitator answered 401 to every
           * call including /supported, which surfaced as "no supported payment
           * kinds loaded from any facilitator" — a message about capability
           * that was really about credentials. Found by probing /supported
           * with each header shape in turn rather than reading it off.
           */
          const h = { "X-API-Key": apiKey };
          /* Every call is authenticated, so the same headers go on all of them. */
          return { verify: h, settle: h, supported: h, list: h };
        },
      } as any);

      const resource = new x402ResourceServer(facilitator);
      resource.register(CCD_TESTNET_CAIP2 as any, new ExactConcordiumScheme() as any);

      /*
       * The payment option nests under `accepts`. The package README shows a
       * bare { scheme, network, payTo, price } object, which is a
       * PaymentOption and not a RouteConfig — passing it flat got as far as
       * initialize() and then died on "Cannot read properties of undefined
       * (reading 'network')", because the core was looking inside an `accepts`
       * that was not there.
       */
      const routes = {
        [`GET ${ROUTE}`]: {
          accepts: {
            scheme: "exact",
            network: CCD_TESTNET_CAIP2,
            payTo: PAY_TO,
            price: { amount: REPORT_PRICE_MICRO_CCD, asset: "CCD" },
          },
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

  /*
   * The core takes an ADAPTER, not loose request fields.
   *
   * Passing { method, path, headers, url } type-checked (the cast saw to
   * that) and then died inside the library on `adapter.getHeader is not a
   * function` — a 500 on a paywall, which is the worst place to learn that a
   * cast was hiding a shape mismatch. Node has no adapter in this package, so
   * this is it: six accessors over IncomingMessage.
   */
  /*
   * Behind Railway's proxy the daemon only sees the inner hop, so req has no
   * scheme and the host header is the edge's. Hard-coding http:// made the 402
   * quote a resource URL of http://…/api/verify/report for an endpoint that is
   * only reachable over https — a buyer comparing the quoted resource against
   * the one they requested would see a mismatch. x-forwarded-proto is what the
   * proxy sets; fall back to http for local runs, where it is correct.
   */
  const fwdProto = req.headers["x-forwarded-proto"];
  const proto = (Array.isArray(fwdProto) ? fwdProto[0] : fwdProto)?.split(",")[0]?.trim() || "http";
  const url = new URL(req.url ?? "/", `${proto}://${req.headers.host ?? "localhost"}`);
  const header = (name: string): string | undefined => {
    const v = req.headers[name.toLowerCase()];
    return Array.isArray(v) ? v[0] : v;
  };

  const adapter = {
    getHeader: header,
    getMethod: () => (req.method ?? "GET").toUpperCase(),
    getPath: () => url.pathname,
    getUrl: () => url.toString(),
    getAcceptHeader: () => header("accept") ?? "",
    getUserAgent: () => header("user-agent") ?? "",
    getQueryParams: () => Object.fromEntries(url.searchParams.entries()),
    getQueryParam: (name: string) => url.searchParams.get(name) ?? undefined,
  };

  const context = {
    adapter,
    path: url.pathname,
    method: (req.method ?? "GET").toUpperCase(),
    /*
     * X-PAYMENT is where the client puts the signed sponsored transaction.
     * Read explicitly rather than left for the core to find, because the
     * header name is the one thing that differs between x402 versions and a
     * silent miss here reads as "unpaid" for a caller who did pay.
     */
    paymentHeader: header("x-payment") ?? header("payment"),
  };

  /*
   * A ROUTE THAT IS NOT PROTECTED MUST NOT BE SERVED.
   *
   * The first version of this guessed at the result shape, did not match any
   * of its guesses, and fell through to `return true` — so an unpaid request
   * got a 200 and the full report. A paywall that charges nobody while
   * looking healthy is worse than no paywall, because nothing complains.
   *
   * requiresPayment() is asked FIRST and separately. If the core does not
   * consider this route protected, that is a configuration fault on our side,
   * and the honest response is 500 and no data — never "well, nobody owes
   * anything then".
   */
  if (!http.requiresPayment(context as any)) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error:
          "This endpoint is configured to require payment but the x402 router does not recognise it as protected. " +
          "Refusing to serve it for free. This is a server configuration fault.",
      }),
    );
    return false;
  }

  const result = await http.processHTTPRequest(context as any);

  /*
   * Exhaustive over the three documented cases, with the default denying.
   * A fourth case added by a future version of the library must break
   * closed — a new enum member silently becoming "access granted" is how a
   * dependency upgrade gives away a paid resource.
   */
  switch (result.type) {
    case "payment-verified":
      return true;

    case "payment-error": {
      const r = result.response;
      res.writeHead(r.status ?? 402, { "Content-Type": "application/json", ...(r.headers ?? {}) });
      res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {}));
      return false;
    }

    case "no-payment-required":
    default:
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: `The x402 router returned "${(result as { type: string }).type}" for a route that must be paid. Refusing to serve it.`,
        }),
      );
      return false;
  }
}

/** What the endpoint costs, for the discovery text and the MCP tool. */
export function priceDescription(): string {
  const ccd = Number(REPORT_PRICE_MICRO_CCD) / 1e6;
  return `${ccd} CCD on Concordium testnet, gas sponsored by the facilitator`;
}
