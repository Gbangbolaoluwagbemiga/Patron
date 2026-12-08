/**
 * fund-wallet — top a managed worker wallet up with gas, from the treasury.
 *
 * On Arc the gas and the money are the same token, so a worker whose balance
 * is spent cannot even submit their work — the transaction that records the
 * delivery costs more than they have left. The daemon drips once at signup;
 * this is the manual version for when one drip is not enough.
 *
 * Run:  npx tsx scripts/fund-wallet.ts <0xaddress> <amountUsdc>
 */
import "dotenv/config";
import { createPublicClient, http, parseUnits, formatEther } from "viem";
import { config, rpcUrl, arcTestnet } from "../src/config.js";
import { createCircleSigner } from "../src/circle/circleSigner.js";

const erc20Abi = [
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

async function main() {
  const to = process.argv[2] as `0x${string}` | undefined;
  const amount = process.argv[3];
  if (!to || !/^0x[0-9a-fA-F]{40}$/.test(to) || !amount) {
    throw new Error("usage: npx tsx scripts/fund-wallet.ts <0xaddress> <amountUsdc>");
  }

  const pub = createPublicClient({ transport: http(rpcUrl) });
  const before = await pub.getBalance({ address: to });
  const treasuryBefore = await pub.getBalance({ address: config.circleWalletAddress as `0x${string}` });

  console.log(`\n  treasury  ${config.circleWalletAddress}  $${Number(formatEther(treasuryBefore)).toFixed(6)}`);
  console.log(`  recipient ${to}  $${Number(formatEther(before)).toFixed(6)}`);
  console.log(`  sending   $${amount}\n`);

  if (Number(formatEther(treasuryBefore)) < Number(amount) + 0.02) {
    throw new Error("the treasury does not hold enough to send this and still pay its own gas");
  }

  const signer = createCircleSigner();
  const hash = await signer.walletClient.writeContract({
    chain: arcTestnet,
    account: signer.address,
    address: config.usdcAddress,
    abi: erc20Abi,
    functionName: "transfer",
    args: [to, parseUnits(amount, 6)],
  });
  await pub.waitForTransactionReceipt({ hash });

  const after = await pub.getBalance({ address: to });
  console.log(`  tx        ${hash}`);
  console.log(`  recipient now $${Number(formatEther(after)).toFixed(6)}\n`);
}

main().catch((e) => {
  console.error("\nfund-wallet failed:", e?.message ?? e);
  process.exit(1);
});
