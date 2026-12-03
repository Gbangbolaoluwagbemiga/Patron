import { createHash } from "node:crypto";

/**
 * Concordium Agent Registry — the identity layer in front of Patron's escrow.
 *
 * WHY THIS LIVES OUTSIDE THE ESCROW CHAIN
 *
 * Patron's escrow stays on Arc and it stays non-custodial: a Solidity contract
 * holds the money, the agent can release it to the contractor, and the agent
 * can never route it to itself. That guarantee only exists because a contract
 * custodies the asset.
 *
 * Concordium smart contracts cannot hold PLTs, so an escrow moved there would
 * have to run through a custodial account and the one-way key would be gone.
 * So: the money stays on Arc, and Concordium answers the question Arc cannot —
 * "is there a verified human behind this account, and is it a DIFFERENT human
 * from the last one?"
 *
 * Nothing in this file signs, spends or holds anything. It reads.
 *
 * SERVICE
 *
 *   https://agent-registry-mcp.concordium.com
 *     GET /v1/check-badge/{badge|account}   verify a badge, or every badge an account owns
 *     GET /v1/verify-agent-card/{badge}     card SHA-256 vs the on-chain metadata_hash
 *     GET /v1/get-badge-JSON/{badge}        the A2A extension block for an Agent Card
 *     POST /mcp                             the same tools over JSON-RPC 2.0
 *
 * No auth, CORS open, rate-limited per IP.
 */

const DEFAULT_BASE = "https://agent-registry-mcp.concordium.com";

export const registryBase = (
  process.env.CONCORDIUM_REGISTRY_URL?.trim() || DEFAULT_BASE
).replace(/\/+$/, "");

/**
 * Which Concordium network a badge must be on to count.
 *
 * Defaults to testnet because that is where this integration was built, and an
 * unset variable should fail toward the network we are actually running
 * against rather than silently accept a badge from the other one. Same rule as
 * config.ts applies to the Arc address: the network is never guessed.
 */
export const expectedNetwork = process.env.CONCORDIUM_NETWORK?.trim() || "testnet";

/**
 * The CIS-8004 registry contract we trust, as the service formats it.
 *
 * A badge is a CIS-2 token, and ANY contract can mint one. "This token says it
 * is a Verified by Concordium badge" is worth nothing until you have checked
 * which registry minted it — otherwise an attacker deploys their own CIS-8004
 * lookalike, mints themselves a badge with every field set to Active, and the
 * card validates perfectly against its own contract.
 *
 * testnet: 12802,0   (CIS-8 key linking lives next door at 12801,0)
 */
export const expectedCis8004 =
  process.env.CONCORDIUM_CIS8004?.trim() || "12802,0";

const TIMEOUT_MS = Number(process.env.CONCORDIUM_TIMEOUT_MS ?? 10_000);

/**
 * The checks that must ALL be strictly true for a badge to count.
 *
 * Spelled out rather than "every value in checks is true", because the service
 * is free to add a check tomorrow that is false for a reason we do not care
 * about, and a verifier that fails closed on an unknown field would start
 * rejecting good contractors with no code change on our side. Equally, a
 * verifier that ignores a field it has never heard of is accepting something
 * it has not inspected. Naming them is the only honest option: this list is
 * what WE checked, and it is reviewable.
 */
const REQUIRED_CHECKS = [
  "on_chain_agent_found",
  "status_active",
  "has_agent_uri",
  "card_fetched",
  "hash_matches_on_chain",
  "badge_present",
  "badge_well_formed",
  "token_address_matches",
  "owner_matches",
  "contracts_match",
  "extension_conformant",
] as const;

/**
 * verified   — a real badge on the registry we trust, every required check true
 * unverified — the service answered, and the answer is no
 * unknown    — we could not find out (network, rate limit, malformed response)
 *
 * The third state is not padding. Patron's existing doctrine is that
 * UNREADABLE IS NOT UNQUALIFIED: when a cover letter or a deliverable cannot be
 * fetched, the applicant is reported unassessed rather than scored zero,
 * because the limitation is ours and not theirs. A verifier that collapses
 * "the registry timed out" into "this person is not a real human" would
 * silently blacklist honest contractors every time Concordium has a bad
 * minute, and the decision ledger would record it as a judgement about them.
 */
export type Verdict = "verified" | "unverified" | "unknown";

export interface BadgeResult {
  verdict: Verdict;
  /** Base58 CIS-2 token address of the badge, when there is one. */
  badge: string | null;
  /** The Concordium account answerable for this agent. */
  ownerAccount: string | null;
  /** The account the registry says the agent signs with. */
  agentWallet: string | null;
  /** Where the Agent Card is served from. */
  agentUri: string | null;
  /** SHA-256 we computed ourselves over the served card bytes. */
  cardSha256: string | null;
  /** SHA-256 anchored on chain. Equal to cardSha256 on a healthy badge. */
  onChainHash: string | null;
  network: string | null;
  /** Human-readable reasons, for the decision ledger. Never empty on a non-verified verdict. */
  reasons: string[];
  /** The raw service response, so a reviewer can audit our conclusion. */
  raw: unknown;
}

function fail(verdict: Exclude<Verdict, "verified">, reason: string, raw: unknown = null): BadgeResult {
  return {
    verdict,
    badge: null,
    ownerAccount: null,
    agentWallet: null,
    agentUri: null,
    cardSha256: null,
    onChainHash: null,
    network: null,
    reasons: [reason],
    raw,
  };
}

async function getJson(
  path: string,
): Promise<{ ok: true; body: any } | { ok: false; why: string; definitive?: boolean }> {
  const url = `${registryBase}${path}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      headers: { accept: "application/json" },
    });
    const text = await res.text();

    /*
     * A 200 is not a pass and a 404 is not "no badge".
     *
     * This is the exact shape of bug that has bitten this codebase twice: the
     * CCTP loop read `attestation: "PENDING"`, found it truthy, and reported
     * PASS at zero seconds. The lesson was to assert on the field that carries
     * the meaning, never on the call having succeeded. So the HTTP layer is
     * allowed to say one thing only — did bytes come back that parse as JSON.
     */
    if (!res.ok) {
      /*
       * 4xx and 5xx are different answers and must not share a verdict.
       *
       * A 400 or 404 is the service saying "no such agent" — a definitive no,
       * about them. A 5xx, a 429 or a timeout is the service saying nothing at
       * all — about us. Collapsing the two means either a nonexistent badge is
       * recorded as merely unassessed, or every rate-limited minute is
       * recorded as a contractor failing verification. The first is too
       * generous, the second defames people.
       */
      const definitive = res.status === 400 || res.status === 404;
      return {
        ok: false,
        why: `registry HTTP ${res.status} for ${path}`,
        definitive,
      };
    }
    try {
      return { ok: true, body: JSON.parse(text) };
    } catch {
      return { ok: false, why: `registry returned non-JSON for ${path} (${text.slice(0, 120)})` };
    }
  } catch (err: any) {
    const why = err?.name === "AbortError" ? `registry timed out after ${TIMEOUT_MS}ms` : String(err?.message ?? err);
    return { ok: false, why };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch the Agent Card ourselves and hash the bytes.
 *
 * The service already reports a `card_sha256` and compares it to the on-chain
 * hash — but that is one party fetching the card, hashing it, and grading its
 * own answer. If the registry is the thing we are trusting, the one check
 * worth doing independently is the one that proves the card a CLIENT sees is
 * the card that was anchored. So we fetch from `agent_uri` directly and
 * compute it here.
 *
 * Returns null when the card cannot be fetched, which is "unknown", not "bad".
 */
async function hashServedCard(agentUri: string): Promise<string | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(agentUri, { signal: ac.signal });
    if (!res.ok) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    return createHash("sha256").update(bytes).digest("hex");
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verify one badge, by its base58 token address.
 *
 * `independentHash` re-fetches the card and hashes it here rather than taking
 * the service's word. Leave it on for anything that gates money; turn it off
 * only for bulk reads where the extra round trip is not worth it.
 */
export async function checkBadge(
  badge: string,
  opts: { independentHash?: boolean } = {},
): Promise<BadgeResult> {
  const independentHash = opts.independentHash ?? true;

  if (!badge || !/^[1-9A-HJ-NP-Za-km-z]{10,64}$/.test(badge)) {
    return fail("unverified", `"${badge}" is not a base58 token address`);
  }

  const got = await getJson(`/v1/check-badge/${encodeURIComponent(badge)}`);
  if (!got.ok) return fail(got.definitive ? "unverified" : "unknown", got.why);

  const body = got.body ?? {};
  const checks = body.checks ?? {};
  const onChain = body.on_chain ?? {};
  const reasons: string[] = [];

  /*
   * Strict `=== true`, not truthiness.
   *
   * An absent field is undefined, and `!undefined` reads as "failed" while
   * `undefined` itself reads as falsy — but a field the service stopped
   * sending must never silently pass, and must never silently fail either. By
   * requiring the literal boolean true, a missing check lands in `reasons`
   * with its own name, which is the only outcome that tells us the SHAPE
   * changed rather than the answer.
   */
  for (const key of REQUIRED_CHECKS) {
    if (checks[key] !== true) {
      reasons.push(`check ${key} is ${JSON.stringify(checks[key])}`);
    }
  }

  if (body.badge_valid !== true) {
    reasons.push(`badge_valid is ${JSON.stringify(body.badge_valid)}`);
  }
  if (onChain.status !== "Active") {
    reasons.push(`on-chain status is ${JSON.stringify(onChain.status)}, not Active`);
  }

  /*
   * Right answer, wrong chain.
   *
   * A badge that is perfectly valid on mainnet is not evidence for a testnet
   * demo, and vice versa. Checking this is the same discipline as tagging
   * every commission with the chain its escrow id means something on: an id,
   * or a badge, is only meaningful next to the network it was issued on.
   */
  if (expectedNetwork && body.network !== expectedNetwork) {
    reasons.push(`badge is on ${JSON.stringify(body.network)}, expected ${expectedNetwork}`);
  }

  const cis8004 = body?.expected?.contracts?.cis8004;
  if (expectedCis8004 && cis8004 !== expectedCis8004) {
    reasons.push(`registry contract is ${JSON.stringify(cis8004)}, expected ${expectedCis8004}`);
  }

  let cardSha256: string | null = body.card_sha256 ?? null;
  const onChainHash: string | null = onChain.metadata_hash_hex ?? null;

  if (independentHash && typeof body.agent_uri === "string" && body.agent_uri) {
    const ours = await hashServedCard(body.agent_uri);
    if (ours === null) {
      /*
       * We could not fetch the card the client would fetch. That is not proof
       * of a bad badge — the host could be down — so it degrades the verdict
       * to unknown rather than condemning the contractor.
       */
      reasons.push("could not fetch the Agent Card independently");
      return {
        verdict: "unknown",
        badge: body.token_address ?? badge,
        ownerAccount: onChain.owner_account ?? null,
        agentWallet: body.agent_wallet ?? null,
        agentUri: body.agent_uri ?? null,
        cardSha256: null,
        onChainHash,
        network: body.network ?? null,
        reasons,
        raw: body,
      };
    }
    cardSha256 = ours;
    if (onChainHash && ours.toLowerCase() !== String(onChainHash).toLowerCase()) {
      /*
       * The served card does not hash to what is anchored on chain. This is
       * the one failure here that is genuinely adversarial rather than
       * operational: the card was swapped after registration.
       */
      reasons.push(`served card hashes to ${ours}, on-chain anchor is ${onChainHash}`);
    }
  }

  return {
    verdict: reasons.length === 0 ? "verified" : "unverified",
    badge: body.token_address ?? badge,
    ownerAccount: onChain.owner_account ?? null,
    agentWallet: body.agent_wallet ?? null,
    agentUri: body.agent_uri ?? null,
    cardSha256,
    onChainHash,
    network: body.network ?? null,
    reasons,
    raw: body,
  };
}

/**
 * Every badge an account owns.
 *
 * The same endpoint takes an account address, which is the direction Patron
 * actually needs: a contractor tells us their Concordium account, and we ask
 * the registry what it is answerable for.
 *
 * NOTE ON WHAT THIS DOES NOT PROVE. An account being named by a contractor is
 * not the contractor controlling it — anyone can paste someone else's address.
 * Control is proved separately, by having them sign a fresh challenge (see
 * proof.ts). This function answers "is this account verified", never "is this
 * person that account".
 */
export async function badgesForAccount(account: string): Promise<BadgeResult[] | { verdict: "unknown"; reasons: string[] }> {
  const got = await getJson(`/v1/check-badge/${encodeURIComponent(account)}`);
  if (!got.ok) {
    /* A 400/404 here means the account owns nothing, which is an empty list. */
    if (got.definitive) return [];
    return { verdict: "unknown", reasons: [got.why] };
  }

  const body = got.body;
  const list = Array.isArray(body) ? body : Array.isArray(body?.badges) ? body.badges : [body];

  const out: BadgeResult[] = [];
  for (const entry of list) {
    const addr = entry?.token_address;
    if (typeof addr === "string" && addr) {
      out.push(await checkBadge(addr));
    }
  }
  return out;
}

/** True only for a badge that passed every check. Never swallows "unknown". */
export function isVerified(r: BadgeResult): boolean {
  return r.verdict === "verified";
}

/** One line for the decision ledger, so the reasoning is on the record. */
export function describe(r: BadgeResult): string {
  if (r.verdict === "verified") {
    return `Verified by Concordium — badge ${r.badge}, owner ${r.ownerAccount}, card hash matches the on-chain anchor (${r.network}).`;
  }
  if (r.verdict === "unknown") {
    return `Concordium verification UNAVAILABLE (${r.reasons.join("; ")}). Treated as unassessed, not as unverified.`;
  }
  return `Not verified on Concordium: ${r.reasons.join("; ")}.`;
}
