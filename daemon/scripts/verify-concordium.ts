/**
 * verify-concordium — does our badge verifier actually verify anything?
 *
 * Same family as verify-mainnet, verify-circle and verify-abi: it drives the
 * real service rather than asserting against a fixture, because the failures
 * that have cost us time were never logic errors. They were measurements that
 * silently answered a different question and returned a plausible number.
 *
 * So every check here is PRE-REGISTERED. Before reading a result, state what
 * would make it look good for an uninteresting reason:
 *
 *   - A verifier that returns "verified" for everything passes the positive
 *     control perfectly. Hence the negative controls: a badge that does not
 *     exist, and a string that is not a badge, must NOT come back verified.
 *   - A verifier that never checks the network passes every test above, while
 *     happily accepting a mainnet badge as evidence in a testnet demo. Hence
 *     the mismatch control: pointed at the wrong network, the known-good badge
 *     must FAIL. If it still passes, the network check is decoration.
 *   - A verifier that treats an outage as a rejection also passes everything
 *     above, while quietly blacklisting honest contractors. Hence the
 *     unreachable control: a dead host must yield "unknown", never
 *     "unverified".
 *
 * Run:  npx tsx scripts/verify-concordium.ts
 */

/* Patron's own badge — CIS-8004 agent #1701 on Concordium testnet. */
const KNOWN_GOOD = process.env.CONCORDIUM_BADGE?.trim() || "JyP9X1292fn3vnWcEyqnn";

/* Well-formed base58, but no such token. */
const NOT_REGISTERED = "ZzZzZzZzZzZzZzZzZzZzZ";

let failures = 0;

function report(name: string, pass: boolean, detail: string) {
  if (!pass) failures++;
  console.log(`${pass ? "  ok  " : " FAIL "} ${name}`);
  if (detail) console.log(`        ${detail}`);
}

async function main() {
  console.log("\nverify-concordium — Agent Registry badge verification\n");

  /* Imported inside main so the env overrides below take effect per-case. */
  const mod = await import("../src/concordium/registry.js");
  console.log(`  registry: ${mod.registryBase}`);
  console.log(`  network:  ${mod.expectedNetwork}`);
  console.log(`  cis8004:  ${mod.expectedCis8004}\n`);

  // 1. POSITIVE CONTROL — a real badge must verify, with an independent hash.
  const good = await mod.checkBadge(KNOWN_GOOD);
  report(
    "a registered, Active badge verifies",
    good.verdict === "verified",
    `${good.verdict} — ${mod.describe(good)}`,
  );

  // 2. The independent hash must have actually been computed, and must match
  //    the on-chain anchor. A null here means we reported "verified" on the
  //    service's own say-so.
  report(
    "the served card was hashed here and matches the on-chain anchor",
    !!good.cardSha256 && !!good.onChainHash && good.cardSha256 === good.onChainHash,
    `ours=${good.cardSha256} on-chain=${good.onChainHash}`,
  );

  // 3. NEGATIVE CONTROL — an unregistered badge must not verify.
  const missing = await mod.checkBadge(NOT_REGISTERED);
  report(
    "an unregistered badge is a definite no, not an outage",
    missing.verdict === "unverified",
    `${missing.verdict} — ${missing.reasons.join("; ") || "(no reason given)"}`,
  );

  // 4. NEGATIVE CONTROL — garbage is rejected on shape, without a network call.
  const junk = await mod.checkBadge("not a badge!!");
  report(
    "a malformed badge is rejected",
    junk.verdict === "unverified",
    `${junk.verdict} — ${junk.reasons.join("; ")}`,
  );

  // 5. A non-verified verdict must always carry a reason, or the decision
  //    ledger records a refusal with no stated cause.
  report(
    "every non-verified verdict states why",
    [missing, junk].every((r) => r.reasons.length > 0),
    `missing=${missing.reasons.length} junk=${junk.reasons.length}`,
  );

  // 6. MISMATCH CONTROL — the same good badge, judged against the wrong
  //    network, must fail. This is the check that proves checks 1-5 were not
  //    all passing for an uninteresting reason.
  {
    process.env.CONCORDIUM_NETWORK = "mainnet";
    const fresh = await import(`../src/concordium/registry.js?wrongnet=${Date.now()}`);
    const wrongNet = await fresh.checkBadge(KNOWN_GOOD, { independentHash: false });
    report(
      "a testnet badge FAILS when mainnet is expected",
      wrongNet.verdict === "unverified",
      `${wrongNet.verdict} — ${wrongNet.reasons.join("; ") || "(network never checked!)"}`,
    );
    delete process.env.CONCORDIUM_NETWORK;
  }

  // 7. OUTAGE CONTROL — unreachable registry is "unknown", never "unverified".
  //    Unreadable is not unqualified: the limitation is ours, not theirs.
  {
    process.env.CONCORDIUM_REGISTRY_URL = "https://registry.invalid.localhost.test";
    process.env.CONCORDIUM_TIMEOUT_MS = "2000";
    const fresh = await import(`../src/concordium/registry.js?down=${Date.now()}`);
    const down = await fresh.checkBadge(KNOWN_GOOD, { independentHash: false });
    report(
      "an unreachable registry yields unknown, not unverified",
      down.verdict === "unknown",
      `${down.verdict} — ${down.reasons.join("; ")}`,
    );
    delete process.env.CONCORDIUM_REGISTRY_URL;
    delete process.env.CONCORDIUM_TIMEOUT_MS;
  }

  console.log(
    failures === 0
      ? "\nAll checks passed, including the negative and mismatch controls.\n"
      : `\n${failures} check(s) FAILED.\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("\nverify-concordium crashed:", err);
  process.exit(1);
});
