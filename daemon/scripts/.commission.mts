/**
 * Post a commission as a human client, signing with that client's wallet.
 *
 * /api/instruct will not take Patron's word for who is paying: the depositor
 * signs the exact sentence naming their address and the budget, and the
 * daemon checks it with viem's verifyMessage. That is the same guard that
 * stops someone spending another depositor's balance by typing their address,
 * so it has to be satisfied properly rather than worked around.
 */
import "dotenv/config";
import { initiateDeveloperControlledWalletsClient } from "@circle-fin/developer-controlled-wallets";
import { config } from "../src/config.js";

const DAEMON = "https://patron-daemon-production-9e41.up.railway.app";
const CLIENT = "0x09c7c86207f51cf6788a351c0e9d200c8cffcad3"; // cdev
const BUDGET = "0.02";
const TITLE = "Fantasy football scoring explainer";
const INSTRUCTION =
  "Write a short explainer for a Premier League fantasy football app: how per-player points are calculated, " +
  "covering goals, assists, clean sheets and bonus points, with one worked example for a midfielder. " +
  "Plain English, around 300 words, no jargon. Budget $0.02";

function commissionMessage(address: string, amountUsdc: string): string {
  return `Patron commission\nAddress: ${address.toLowerCase()}\nBudget: ${amountUsdc} USDC`;
}

async function main() {
  const circle = initiateDeveloperControlledWalletsClient({
    apiKey: config.circleApiKey,
    entitySecret: config.circleEntitySecret,
  });

  /* Which Circle wallet is cdev's. The daemon knows; this script has to ask. */
  const wallets: any = await circle.listWallets({ blockchain: config.circleBlockchain as any, pageSize: 50 } as any);
  const list = wallets?.data?.wallets ?? [];
  const wallet = list.find((w: any) => (w.address ?? "").toLowerCase() === CLIENT.toLowerCase());
  if (!wallet) {
    throw new Error(`No Circle wallet found for ${CLIENT}. Found: ${list.map((w: any) => w.address).join(", ")}`);
  }

  const message = commissionMessage(CLIENT, Number(BUDGET).toFixed(6));
  const signed: any = await circle.signMessage({ walletId: wallet.id, message } as any);
  const signature = signed?.data?.signature;
  if (typeof signature !== "string") throw new Error(`Circle returned no signature: ${JSON.stringify(signed?.data)}`);

  console.log(`  client    ${CLIENT}`);
  console.log(`  budget    $${BUDGET}`);
  console.log(`  signature ${signature.slice(0, 20)}…\n`);

  const res = await fetch(`${DAEMON}/api/instruct`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      instruction: INSTRUCTION,
      title: TITLE,
      clientAddress: CLIENT,
      message,
      signature: signature.startsWith("0x") ? signature : `0x${signature}`,
    }),
  });
  const body = await res.json();
  console.log(`  HTTP ${res.status}`);
  console.log(JSON.stringify(body, null, 2).slice(0, 1500));
}

main().catch((e) => {
  console.error("\ncommission failed:", e?.message ?? e);
  process.exit(1);
});
