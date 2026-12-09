import {
  AccountAddress,
  CIS4,
  ConcordiumGRPCClient,
  sha256,
  verifyMessageSignature,
  verifyPresentation,
  getPublicData,
  type AccountCredentialStatement,
  type AccountTransactionSignature,
  type AtomicStatementV2,
  type AttributeKey,
  type CryptographicParameters,
  type Network,
  type VerifiablePresentation,
} from "@concordium/web-sdk";
import { GrpcWebFetchTransport } from "@protobuf-ts/grpcweb-transport";

/**
 * Concordium ID — proving a verified human stands behind a contractor.
 *
 * WHAT THIS PROVES, AND WHAT IT DELIBERATELY DOES NOT
 *
 * It does NOT prove unique personhood. We asked Concordium directly, and the
 * answer was that on-chain privacy is a design principle of their ID system:
 * uniqueness can only be established by having people REVEAL name, dob,
 * document type, country and document number at sign-up and comparing them to
 * existing users — and even then one person can hold identities under
 * different document types. Any system doing that is holding identifying
 * personal data and becomes a data controller under GDPR and friends.
 *
 * Patron pays strangers it has never met. The requirement is not "these are 26
 * distinct humans"; it is "if a payout turns out to be fraud, someone is
 * answerable". So this module proves three things and retains none of them:
 *
 *   1. ACCOUNT CONTROL   — they hold the keys to the account they claim,
 *                          proved by signing a fresh, time-limited challenge.
 *   2. POLICY COMPLIANCE — over 18, and not resident in a restricted
 *                          jurisdiction. Proved in zero knowledge: the wallet
 *                          returns yes/no, never the date or the country.
 *   3. ANSWERABILITY     — the account derives from a real Concordium
 *                          identity, which an anonymity revoker can unmask
 *                          through due process if it ever has to.
 *
 * Point 2 is not decoration. A marketplace that pays strangers cannot pay
 * minors or sanctioned jurisdictions, and that obligation is the thing that
 * stands between this and a production deployment. Concordium lets Patron
 * satisfy it while holding nothing it would have to protect.
 *
 * ON SYBIL, SINCE IT IS ALWAYS THE NEXT QUESTION
 *
 * One identity can derive several accounts. All of them pass the proofs above
 * and Patron cannot link them, so nothing in this file should ever be
 * described as one-person-one-account. What it does instead is PRICE the
 * attack rather than block it: a keypair costs nothing and a Concordium
 * identity costs a document check with an issuer, so a hundred personas means
 * a hundred of those rather than a second of key generation. Point 3 carries
 * the other half — the cost is not only paid up front, because a real person
 * remains reachable behind each account if one of them has to be answered
 * for. A disposable address gives you neither.
 *
 * Weaker than uniqueness, and the only claim here that is actually true.
 *
 * EVERYTHING HERE RUNS SERVER-SIDE. A proof verified in the browser is a proof
 * verified by the party being checked.
 */

export const nodeUrl =
  process.env.CONCORDIUM_NODE_URL?.trim() || "https://grpc.testnet.concordium.com:20000";

/** 'Testnet' | 'Mainnet' — must agree with registry.ts's expectedNetwork. */
export const network: Network =
  (process.env.CONCORDIUM_NETWORK?.trim() || "testnet").toLowerCase() === "mainnet"
    ? "Mainnet"
    : "Testnet";

/**
 * Domain separator baked into every challenge.
 *
 * Without it, a proof a contractor generated for some other Concordium dApp
 * could be replayed at Patron: same chain, same wallet, same statements, and
 * the signature verifies. The context string makes a Patron challenge
 * meaningless anywhere else.
 */
const CONTEXT_STRING = process.env.CONCORDIUM_CONTEXT?.trim() || "PATRON_CONTRACTOR_V1";

/**
 * How far behind the best block the challenge anchor sits.
 *
 * The block hash is what makes a proof expire. Too recent and honest users
 * fail while the node catches up; too old and a stolen proof stays usable.
 * Ten is what Concordium's own tutorial uses.
 */
const RECENT_BLOCK_DEPTH = 10n;

/** How long an issued challenge stays answerable. */
const CHALLENGE_TTL_MS = Number(process.env.CONCORDIUM_CHALLENGE_TTL_MS ?? 5 * 60_000);

/** Jurisdictions Patron will not pay into. ISO 3166-1 alpha-2. */
export const restrictedCountries = (
  process.env.CONCORDIUM_RESTRICTED_COUNTRIES?.trim() || "KP,IR,SY,CU"
)
  .split(",")
  .map((c) => c.trim().toUpperCase())
  .filter(Boolean);

let client: ConcordiumGRPCClient | undefined;

export function grpc(): ConcordiumGRPCClient {
  if (!client) {
    /*
     * ConcordiumGRPCWebClient('host', port) builds a scheme-less base URL that
     * fetch cannot resolve. The transport has to be constructed with a full
     * https:// baseUrl, which is also what the official tutorial does.
     */
    client = new ConcordiumGRPCClient(new GrpcWebFetchTransport({ baseUrl: nodeUrl }));
  }
  return client;
}

// ---------------------------------------------------------------------------
// Challenges
// ---------------------------------------------------------------------------

export interface IssuedChallenge {
  /** Hex digest the wallet signs / proves against. */
  challenge: string;
  /** Block the challenge is anchored to, for the audit trail. */
  blockHash: string;
  blockHeight: string;
  expiresAt: number;
  /** The ZK statements the contractor is being asked to prove. */
  statements: AtomicStatementV2<AttributeKey>[];
}

/**
 * Issued challenges, held until answered once or until they expire.
 *
 * In memory on purpose: a challenge outliving a daemon restart buys nothing
 * and a persisted one is a replay window. Single-use is enforced by DELETING
 * on consumption — a challenge that can be answered twice is not a challenge,
 * and this is exactly the hole a captured proof would walk through.
 */
const outstanding = new Map<string, IssuedChallenge>();

function sweep(now = Date.now()) {
  for (const [k, v] of outstanding) if (v.expiresAt <= now) outstanding.delete(k);
}

/** Upper bound for "18 or older": today minus 18 years, as YYYYMMDD. */
export function age18UpperBound(now: Date = new Date()): string {
  const d = new Date(now);
  d.setFullYear(d.getFullYear() - 18);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * The statements a contractor must prove. No attribute value is revealed —
 * the wallet answers the predicate and nothing else.
 */
export function buildStatements(now: Date = new Date()): AtomicStatementV2<AttributeKey>[] {
  return [
    { type: "AttributeInRange", attributeTag: "dob", lower: "18000101", upper: age18UpperBound(now) },
    { type: "AttributeNotInSet", attributeTag: "countryOfResidence", set: [...restrictedCountries] },
  ];
}

/** Wraps the statements for an account credential, accepting all ID providers. */
export function buildCredentialStatement(
  statements: AtomicStatementV2<AttributeKey>[] = buildStatements(),
): AccountCredentialStatement {
  return { idQualifier: { type: "cred", issuers: [0, 1, 2, 3, 4, 5, 6, 7] }, statement: statements };
}

/**
 * Mint a fresh challenge: SHA-256(recent block hash ‖ context string).
 *
 * The block hash is the clock. A proof built against a block from ten minutes
 * ago cannot be presented tomorrow, because the verifier recomputes against
 * what it issued and the record has expired.
 */
export async function issueChallenge(): Promise<IssuedChallenge> {
  sweep();
  const c = grpc();
  const status = await c.getConsensusStatus();
  const height = status.bestBlockHeight - RECENT_BLOCK_DEPTH;
  const hashes = await c.getBlocksAtHeight(height);
  const blockHash = hashes[0];
  if (!blockHash) throw new Error(`no block at height ${height}`);

  const digest = sha256([blockHash.buffer, Buffer.from(CONTEXT_STRING, "utf8")]);
  const challenge = Buffer.from(digest).toString("hex");

  const issued: IssuedChallenge = {
    challenge,
    blockHash: blockHash.toString(),
    blockHeight: height.toString(),
    expiresAt: Date.now() + CHALLENGE_TTL_MS,
    statements: buildStatements(),
  };
  outstanding.set(challenge, issued);
  return issued;
}

/**
 * Claim a challenge, which consumes it.
 *
 * Returns null when it was never issued here, has expired, or has already been
 * answered. All three are the same answer to the caller: this proof does not
 * get to count.
 */
function consume(challenge: string): IssuedChallenge | null {
  sweep();
  const found = outstanding.get(challenge);
  if (!found) return null;
  outstanding.delete(challenge);
  return found;
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/** Same tri-state as registry.ts: unreadable is never unqualified. */
export type ProofVerdict = "verified" | "unverified" | "unknown";

export interface ProofResult {
  verdict: ProofVerdict;
  /** What was proven, in words, for the decision ledger. Never raw attributes. */
  proved: string[];
  reasons: string[];
  challenge: string | null;
  blockHeight: string | null;
}

let cachedParams: CryptographicParameters | undefined;
async function globalContext(): Promise<CryptographicParameters> {
  if (!cachedParams) cachedParams = await grpc().getCryptographicParameters();
  return cachedParams;
}

/**
 * Verify a wallet's verifiable presentation, server-side, against the chain.
 *
 * Four things have to hold, and the order matters:
 *   1. the challenge was one WE issued, is unexpired, and is unused
 *   2. the credentials behind the proof are real and currently active
 *      (getPublicData verifies the on-chain metadata as it collects inputs)
 *   3. the cryptography checks out (verifyPresentation throws otherwise)
 *   4. the request the proof answers carries OUR challenge
 *
 * Step 4 looks redundant after step 1 and is not. Step 1 proves the string was
 * ours; step 4 proves the PROOF is bound to it rather than to some other
 * challenge submitted alongside it.
 */
async function checkPresentation(
  presentation: VerifiablePresentation,
  issued: IssuedChallenge,
): Promise<ProofResult> {
  let publicData;
  try {
    publicData = await getPublicData(grpc(), network, presentation);
  } catch (err: any) {
    /*
     * Could not reach the chain, or the credential metadata did not verify.
     * These are different, and the SDK does not cleanly separate them — so
     * this degrades to "unknown" rather than condemning the contractor on
     * what may be our own outage. A node that is down is not a person who
     * lied. The same rule governs an unreadable cover letter.
     */
    return {
      verdict: "unknown",
      proved: [],
      reasons: [`could not fetch or verify credential metadata: ${err?.message ?? err}`],
      challenge: issued.challenge,
      blockHeight: issued.blockHeight,
    };
  }

  /*
   * CredentialStatus is a NUMERIC enum — Active = 0, Revoked = 1, Expired = 2,
   * NotActivated = 3. Comparing it to the string "Active" type-errors, and
   * had it been `any` it would have marked every credential inactive and
   * rejected every honest contractor, while reading in review as a correct
   * strict check. Compare against the enum, and name the value in the reason
   * so the ledger does not record a bare "status is 1".
   */
  const inactive = publicData.filter((d) => d.status !== CIS4.CredentialStatus.Active);
  if (inactive.length > 0) {
    return {
      verdict: "unverified",
      proved: [],
      reasons: [
        `credential status is ${inactive
          .map((d) => CIS4.CredentialStatus[d.status] ?? String(d.status))
          .join(", ")}, not Active`,
      ],
      challenge: issued.challenge,
      blockHeight: issued.blockHeight,
    };
  }

  try {
    const request = verifyPresentation(
      presentation,
      await globalContext(),
      publicData.map((d) => d.inputs),
    );

    /*
     * The proof verified — but against which challenge? A valid presentation
     * for a DIFFERENT challenge is a captured proof being replayed, and it
     * would sail through every check above.
     */
    const answered = String((request as any)?.challenge ?? "").toLowerCase();
    if (answered !== issued.challenge.toLowerCase()) {
      return {
        verdict: "unverified",
        proved: [],
        reasons: [`proof answers challenge ${answered || "(none)"}, not the one issued`],
        challenge: issued.challenge,
        blockHeight: issued.blockHeight,
      };
    }

    return {
      verdict: "verified",
      proved: [
        "holds a Concordium identity credential that is currently Active",
        "is 18 or older (proved in zero knowledge; date of birth not revealed)",
        `is not resident in ${restrictedCountries.join(", ")} (proved in zero knowledge; country not revealed)`,
      ],
      reasons: [],
      challenge: issued.challenge,
      blockHeight: issued.blockHeight,
    };
  } catch (err: any) {
    /* verifyPresentation throws on a bad proof. That IS a negative answer. */
    return {
      verdict: "unverified",
      proved: [],
      reasons: [`proof did not verify: ${err?.message ?? err}`],
      challenge: issued.challenge,
      blockHeight: issued.blockHeight,
    };
  }
}

/**
 * Prove control of an account by signing a challenge.
 *
 * Separate from the ZK proof and not interchangeable with it. The presentation
 * says "a verified human is behind this"; the signature says "and it is the
 * holder of THIS account". Without the second, a contractor can paste someone
 * else's verified address and inherit their standing — which is precisely the
 * farming this whole layer exists to stop.
 *
 * Note this consumes the challenge too, so a single challenge buys one check.
 * Issue one per step.
 */
async function checkAccountControl(
  account: string,
  signature: AccountTransactionSignature,
  issued: IssuedChallenge,
): Promise<ProofResult> {
  let info;
  try {
    info = await grpc().getAccountInfo(AccountAddress.fromBase58(account));
  } catch (err: any) {
    return {
      verdict: "unknown",
      proved: [],
      reasons: [`could not read account ${account}: ${err?.message ?? err}`],
      challenge: issued.challenge,
      blockHeight: issued.blockHeight,
    };
  }

  /*
   * verifyMessageSignature THROWS on a malformed signature rather than
   * returning false, and the throw escaped to the server's generic handler —
   * so a contractor proving their identity was answered with a 500 reading
   * "Could not open this commission", which is both wrong and frightening.
   *
   * A signature that cannot be parsed is a failed proof, not a server fault.
   * It belongs here, as "unverified" with a reason, exactly like a signature
   * that parses and does not match.
   */
  let ok = false;
  try {
    ok = await verifyMessageSignature(issued.challenge, signature, info);
  } catch (err: any) {
    return {
      verdict: "unverified",
      proved: [],
      reasons: [`signature could not be read: ${err?.message ?? err}`],
      challenge: issued.challenge,
      blockHeight: issued.blockHeight,
    };
  }

  return {
    verdict: ok ? "verified" : "unverified",
    proved: ok ? [`controls Concordium account ${account}`] : [],
    reasons: ok ? [] : ["signature does not verify against the account's on-chain credentials"],
    challenge: issued.challenge,
    blockHeight: issued.blockHeight,
  };
}

/** For tests and the verify script: how many challenges are live right now. */
export function outstandingCount(): number {
  sweep();
  return outstanding.size;
}

/**
 * Verify account control AND the ZK statements against ONE challenge.
 *
 * This is the call the API uses, and the separation of the two below is why.
 * Run as two requests, each consumes its own challenge — so a signature proving
 * control of account A and a presentation proving "someone verified is over 18"
 * are two unrelated facts, and nothing stops them coming from two different
 * people. Binding both to the same single-use challenge is what makes the pair
 * mean "the holder of this account is a verified adult outside the restricted
 * list".
 *
 * The challenge is consumed exactly once, here, before either check runs. If
 * the signature passes and the proof fails, the challenge is still spent —
 * which is correct: a challenge is one attempt, not one success.
 */
export async function verifyIdentity(input: {
  account: string;
  signature: AccountTransactionSignature;
  presentation: VerifiablePresentation;
  challenge: string;
}): Promise<ProofResult> {
  const issued = consume(input.challenge);
  if (!issued) {
    return {
      verdict: "unverified",
      proved: [],
      reasons: ["challenge was not issued by this daemon, has expired, or has already been used"],
      challenge: input.challenge,
      blockHeight: null,
    };
  }

  const control = await checkAccountControl(input.account, input.signature, issued);
  if (control.verdict !== "verified") return control;

  const proof = await checkPresentation(input.presentation, issued);
  if (proof.verdict !== "verified") return proof;

  return {
    verdict: "verified",
    proved: [...control.proved, ...proof.proved],
    reasons: [],
    challenge: issued.challenge,
    blockHeight: issued.blockHeight,
  };
}

/**
 * Prove control of an account by signing a challenge, with no ZK proof.
 *
 * Used where the identity has ALREADY been proved and what is needed now is
 * attribution: an arbiter casting a ruling has verified once, at enrolment,
 * and does not need to re-prove their age every time they vote. Asking them
 * to would be security theatre that makes voting annoying enough to skip.
 *
 * Still consumes the challenge, so one challenge buys one vote.
 */
export async function verifySignedChallenge(
  account: string,
  signature: AccountTransactionSignature,
  claimedChallenge: string,
  /**
   * The exact text the signature must cover, when it is more than the bare
   * challenge.
   *
   * An arbiter's ruling used to be signed as a bare challenge: the verdict,
   * the reasoning and the contractor's share travelled beside the signature
   * rather than inside it, so a valid signature attested only that someone
   * controlled the account at that moment — not to what they had ruled.
   * Anything between the wallet and the database could have recorded a
   * different verdict under a signature that still verified.
   *
   * Pass the full ruling text here and the signature covers it. The challenge
   * is still consumed either way, so one challenge still buys one action, and
   * the challenge is embedded in the bound text so replay protection is not
   * weakened by binding.
   */
  boundMessage?: string,
): Promise<ProofResult> {
  const issued = consume(claimedChallenge);
  if (!issued) {
    return {
      verdict: "unverified",
      proved: [],
      reasons: ["challenge was not issued by this daemon, has expired, or has already been used"],
      challenge: claimedChallenge,
      blockHeight: null,
    };
  }
  return checkAccountControl(
    account,
    signature,
    boundMessage ? { ...issued, challenge: boundMessage } : issued,
  );
}
