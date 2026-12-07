/**
 * balances — what each known wallet actually holds on Arc, right now.
 *
 * USDC is the NATIVE token on Arc, so a balance here is getBalance, not an
 * ERC-20 call. Reading it off a dashboard or inferring it from the daemon's
 * ledger both go wrong the moment the ledger and the chain disagree — which
 * they do, because the daemon's database was recreated and the chain was not.
 *
 * Run:  npx tsx scripts/balances.ts
 */
import "dotenv/config";
import { createPublicClient, http, formatEther } from "viem";
import { config, rpcUrl } from "../src/config.js";

async function main() {
  const pub = createPublicClient({ transport: http(rpcUrl) });

  /*
   * The worker list comes from the daemon, not from a hand-kept array.
   *
   * The first version typed the addresses in from a screenshot, and one of
   * them had been truncated in the middle — so it was padded with zeros, read
   * as a real address, and reported $0. A balance for an address nobody holds
   * is not a zero balance, it is a wrong answer that looks like one.
   */
  const daemon = process.env.PATRON_DAEMON_URL?.trim() || "https://patron-daemon-production-9e41.up.railway.app";
  const workers = (await fetch(`${daemon}/api/workers`).then((r) => r.json())) as {
    handle: string;
    address: string | null;
  }[];

  const wallets: [string, string][] = [
    ["treasury (Patron)", config.circleWalletAddress],
    ...workers.filter((w) => w.address).map((w) => [w.handle, w.address!] as [string, string]),
  ];

  console.log(`\nArc balances (USDC is native)  rpc=${rpcUrl}\n`);
  let total = 0;
  for (const [name, addr] of wallets) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) {
      console.log(`  ${name.padEnd(18)} ${addr}  (not a valid address, skipped)`);
      continue;
    }
    const wei = await pub.getBalance({ address: addr as `0x${string}` }).catch(() => null);
    if (wei === null) {
      console.log(`  ${name.padEnd(18)} ${addr}  (could not read)`);
      continue;
    }
    const usd = Number(formatEther(wei));
    total += usd;
    console.log(`  ${name.padEnd(18)} ${addr}  $${usd.toFixed(6)}`);
  }
  console.log(`\n  ${"total".padEnd(18)} ${" ".repeat(42)}$${total.toFixed(6)}\n`);
}

main().catch((e) => {
  console.error("balances failed:", e?.message ?? e);
  process.exit(1);
});
