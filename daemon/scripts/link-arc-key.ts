/**
 * link-arc-key — bind Patron's Arc treasury to its Concordium identity, on CIS-8.
 *
 * WHY THIS IS WORTH A SCRIPT
 *
 * The Agent Registry's chain list does not include Arc, so Patron had to
 * register as a native Concordium agent even though it plainly is not one:
 * the escrow, the treasury and every payout live on Arc. CIS-8 is the part
 * that does not care. It records a binding between a Concordium account and
 * an external key on any chain, proved by a signature from that key — so the
 * cross-chain claim the dropdown refused can be made on-chain anyway.
 *
 * WHICH KEY, AND WHY IT MATTERS
 *
 * The key linked here is the Circle MPC wallet that actually pays people. Not
 * a throwaway EOA made for the demo. Binding a key that does nothing would
 * prove nothing; binding the treasury means the account that moves the money
 * on Arc and the identity that is answerable on Concordium are provably the
 * same party.
 *
 * THE CIRCULARITY, AND HOW IT IS BROKEN
 *
 * CIS-8 wants the secp256k1 PUBLIC KEY, and an MPC wallet never exposes one —
 * Circle holds the shares. But a public key is recoverable from any signature,
 * so the first step is to have the wallet sign a throwaway string purely to
 * recover its own public key, and only then ask for the canonical bytes that
 * depend on it.
 *
 * Run:  npx tsx scripts/link-arc-key.ts
 *
 * It does NOT submit anything. It prints a sign-ready payload for the
 * Concordium wallet, because the second signature must come from the
 * Concordium account and that key lives in the browser extension.
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { recoverPublicKey, hashMessage } from "viem";
import { publicKeyToAddress } from "viem/accounts";
import { config, chainId } from "../src/config.js";
/*
 * Reuse the project's own signer rather than building a second provider. The
 * first attempt constructed createEIP1193Provider({ walletId }) and died on
 * "Unsupported chain undefined" — it wants `chain`, and circleSigner.ts has
 * known that since it was written.
 */
import { initiateDeveloperControlledWalletsClient } from "@circle-fin/developer-controlled-wallets";

const MCP = "https://agent-registry-mcp.concordium.com/mcp";

/** CAIP-2 for Arc. Not in the registry's picker; CIS-8 does not have a picker. */
const ARC_CAIP2 = `eip155:${chainId}`;

async function mcp(name: string, args: Record<string, unknown>): Promise<any> {
  const res = await fetch(MCP, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = (await res.json()) as any;
  if (body.error) throw new Error(`${name}: ${body.error.message}`);
  const text = body.result?.content?.[0]?.text ?? "";
  if (body.result?.isError) throw new Error(`${name}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function main() {
  const account = process.env.CONCORDIUM_ACCOUNT?.trim();
  const treasury = config.circleWalletAddress as `0x${string}`;
  if (!account) throw new Error("CONCORDIUM_ACCOUNT is not set");
  if (!treasury) throw new Error("CIRCLE_WALLET_ADDRESS is not set — there is no Arc key to link");

  console.log("\nlink-arc-key — CIS-8 binding\n");
  console.log(`  concordium account : ${account}`);
  console.log(`  arc treasury       : ${treasury}`);
  console.log(`  arc chain          : ${ARC_CAIP2}\n`);

  /*
   * The SDK's signMessage, not the EIP-1193 provider.
   *
   * Circle's provider implements signTypedData and transactions but NOT
   * personal_sign — viem reports 'Method "personal_sign" is not supported'.
   * The REST endpoint does EIP-191 directly, which is precisely the
   * ethereum-personal-sign scheme CIS-8 asks for.
   */
  const circle = initiateDeveloperControlledWalletsClient({
    apiKey: config.circleApiKey,
    entitySecret: config.circleEntitySecret,
  });
  const sign = async (message: string, encodedByHex = false): Promise<`0x${string}`> => {
    const r: any = await circle.signMessage({
      walletId: config.circleWalletId,
      message,
      ...(encodedByHex ? { encodedByHex: true } : {}),
    } as any);
    const sig = r?.data?.signature;
    if (typeof sig !== "string") throw new Error(`Circle returned no signature: ${JSON.stringify(r?.data ?? r).slice(0, 300)}`);
    return (sig.startsWith("0x") ? sig : `0x${sig}`) as `0x${string}`;
  };

  // 1. Recover the public key, since MPC will not hand one over.
  const probe = `patron: recovering the public key of ${treasury} for a CIS-8 binding`;
  console.log("  signing a throwaway message to recover the public key…");
  const probeSig = await sign(probe);
  const publicKey = await recoverPublicKey({ hash: hashMessage(probe), signature: probeSig });

  /*
   * CONTROL. If the recovered key does not derive back to the treasury
   * address, something else signed — a different wallet in the same Circle
   * set, say — and binding it would record a false claim on chain. Stop.
   */
  const derived = publicKeyToAddress(publicKey);
  if (derived.toLowerCase() !== treasury.toLowerCase()) {
    throw new Error(
      `the recovered public key derives to ${derived}, not the treasury ${treasury} — refusing to bind a key that is not the one that pays`,
    );
  }
  console.log(`  ok: public key recovers to ${derived}\n`);

  /*
   * The FULL 65-byte SEC1 encoding, 0x04 prefix included.
   *
   * The first version stripped the 0x04 "this is an uncompressed point" tag,
   * on the assumption that CIS-8 wanted the bare coordinates. It does not:
   * `secp256k1-uncompressed` names the SEC1 uncompressed encoding, and 64
   * bytes is not one. The contract rejected registerExternalKey with -7102,
   * MalformedExternalKey — "the encoding does not match the declared
   * key_type" — after the transaction had already been signed and paid for.
   *
   * It is checkable for free before spending a signature: ownerOfKey rejects a
   * malformed key with the same -7102, and answers null for a well-formed one
   * that simply is not registered. Hence the assertion below.
   */
  const publicKeyHex = publicKey.slice(2);
  if (publicKeyHex.length !== 130 || !publicKeyHex.startsWith("04")) {
    throw new Error(
      `expected a 65-byte SEC1 uncompressed key beginning 04, got ${publicKeyHex.length / 2} bytes starting ${publicKeyHex.slice(0, 2)}`,
    );
  }

  /*
   * PRE-FLIGHT. Ask the contract whether it will even parse this key, before
   * building canonical bytes, spending a Circle signature and asking a human
   * to approve a transaction. A malformed key rejects with -7102 here just as
   * it does in registerExternalKey, for free and without a wallet prompt.
   */
  const probeOwner = await mcp("owner_of_key", {
    network: "testnet",
    external_key: { namespace: ARC_CAIP2, key_type: "secp256k1-uncompressed", public_key_hex: publicKeyHex },
  }).catch((e) => {
    throw new Error(`the contract will not parse this key, so registering it would fail the same way: ${e?.message ?? e}`);
  });
  console.log(`  ok: contract parses the key (current owner: ${probeOwner === null || probeOwner === "null" ? "none yet" : JSON.stringify(probeOwner).slice(0, 80)})\n`);

  // 2. The exact bytes CIS-8 wants signed.
  const canonical = await mcp("build_cis8_canonical_bytes", {
    network: "testnet",
    concordium_account: account,
    external_namespace: ARC_CAIP2,
    external_key_namespace: ARC_CAIP2,
    external_key_type: "secp256k1-uncompressed",
    external_public_key_hex: publicKeyHex,
    proof_scheme: "ethereum-personal-sign",
  });
  const bytesHex: string = canonical.canonical_bytes_hex ?? canonical.bytes_hex ?? canonical.hex ?? "";
  if (!/^[0-9a-fA-F]+$/.test(bytesHex)) {
    throw new Error(`could not find canonical bytes in the response: ${JSON.stringify(canonical).slice(0, 400)}`);
  }
  console.log(`  canonical bytes    : ${bytesHex.length / 2} bytes`);

  // 3. Sign those bytes with the treasury, as raw bytes under EIP-191.
  /* encodedByHex tells Circle the message IS bytes, not a utf-8 string. */
  const proofSig = await sign(`0x${bytesHex}`, true);
  console.log(`  arc signature      : ${proofSig.slice(0, 20)}…\n`);

  // 4. The sign-ready Concordium transaction.
  const payload = await mcp("build_cis8_register", {
    network: "testnet",
    sender: account,
    external_key: {
      namespace: ARC_CAIP2,
      key_type: "secp256k1-uncompressed",
      public_key_hex: publicKeyHex,
    },
    proof: { scheme: "ethereum-personal-sign", signature_hex: proofSig.slice(2) },
    metadata: [
      { key: "role", value: "patron-treasury" },
      { key: "chain", value: "Arc (Circle) — USDC is the native gas token" },
    ],
  });

  const out = "scripts/cis8-register-payload.json";
  writeFileSync(out, JSON.stringify(payload, null, 2) + "\n");
  console.log(`  payload written to ${out}`);
  console.log(`  contract ${JSON.stringify(payload.contract_address)} · ${payload.receive_name}`);
  console.log(`\n  Next: open the sign page (vite prints the port) and sign it with ${account}.\n`);
}

main().catch((err) => {
  console.error(`\nlink-arc-key failed: ${err?.message ?? err}\n`);
  process.exit(1);
});
