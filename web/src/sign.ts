/**
 * Concordium registry admin — a local-only signing page.
 *
 * WHY THIS EXISTS
 *
 * The Agent Registry web app can register an agent and revoke one, and nothing
 * in between. There is no way in its UI to re-pin an Agent Card's SHA-256 after
 * the card changes — which every agent must do, because the badge block can
 * only be added to the card AFTER registration returns a badge. So a freshly
 * registered agent is always, briefly, invalid against its own anchor, and the
 * official UI offers no way out of that state.
 *
 * The MCP service exposes `build_set_agent_uri`, which returns a sign-ready
 * payload. It does not submit. So the missing step is purely "put this in front
 * of the wallet", which is what this page is.
 *
 * It is served by `npm run dev` and never deployed. The alternative — exporting
 * the wallet's seed phrase so a script could sign — would take a key that
 * currently exists only inside the extension and copy it onto disk, to save a
 * few minutes. That trade is not worth making for an account that owns the
 * badge.
 */
import { detectConcordiumProvider } from "@concordium/browser-wallet-api-helpers";
import {
  AccountAddress,
  AccountTransactionType,
  CcdAmount,
  ConcordiumGRPCClient,
  ContractAddress,
  ContractName,
  Energy,
  EntrypointName,
  ReceiveName,
  getEmbeddedModuleSchema,
} from "@concordium/web-sdk";
import { GrpcWebFetchTransport } from "@protobuf-ts/grpcweb-transport";

const MCP = "https://agent-registry-mcp.concordium.com";
const NODE = "https://grpc.testnet.concordium.com:20000";
const REGISTRY = { index: 12802, subindex: 0 };
const BADGE = "JyP9X1292fn3vnWcEyqnn";
const CARD_URL =
  "https://raw.githubusercontent.com/Gbangbolaoluwagbemiga/Patron/main/web/public/agent-card.json";

const app = document.getElementById("app")!;
const el = (html: string) => {
  const d = document.createElement("div");
  d.innerHTML = html.trim();
  return d.firstElementChild as HTMLElement;
};

let grpc: ConcordiumGRPCClient | undefined;
function node() {
  if (!grpc) grpc = new ConcordiumGRPCClient(new GrpcWebFetchTransport({ baseUrl: NODE }));
  return grpc;
}

/**
 * The parameter schema the wallet needs to render what it is signing.
 *
 * Pulled from the deployed module rather than committed to this repo. A schema
 * checked in beside the code can drift from the contract it claims to describe,
 * and the wallet would then show the signer a confident, wrong summary of the
 * transaction they are approving. Reading it from the chain the transaction
 * will land on makes that impossible.
 */
const schemaCache = new Map<string, string>();
async function moduleSchemaFor(index: number, subindex: number): Promise<string> {
  const key = `${index},${subindex}`;
  const hit = schemaCache.get(key);
  if (hit) return hit;
  const info = await node().getInstanceInfo(ContractAddress.create(index, subindex));
  const source = await node().getModuleSource(info.sourceModule);
  const schema = await getEmbeddedModuleSchema(source);
  const b64 = toBase64(new Uint8Array((schema as any).buffer));
  schemaCache.set(key, b64);
  return b64;
}

/** The CIS-8004 registry's own schema — the common case. */
const moduleSchema = () => moduleSchemaFor(REGISTRY.index, REGISTRY.subindex);

/**
 * Base64 without Buffer.
 *
 * `Buffer.from(...).toString("base64")` type-checks here because @types/node is
 * a devDependency, and then throws at runtime because this is a browser. A
 * green tsc on code that cannot run is worse than a red one — it moves the
 * failure to the moment someone is standing in front of a wallet popup.
 *
 * Chunked because String.fromCharCode(...spread) blows the argument limit on a
 * schema this size (~11KB of bytes), which would fail only for large modules.
 */
function toBase64(bytes: Uint8Array): string {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

async function getJson(url: string) {
  const res = await fetch(url);
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

/** SHA-256 of exactly the bytes a client would be served. */
async function servedHash(url: string): Promise<string> {
  const bytes = new Uint8Array(await (await fetch(url, { cache: "no-store" })).arrayBuffer());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function main() {
  app.textContent = "Looking for the Concordium wallet…";

  let provider: Awaited<ReturnType<typeof detectConcordiumProvider>>;
  try {
    provider = await detectConcordiumProvider(4000);
  } catch {
    app.innerHTML =
      `<section><h2 class="bad">No Concordium wallet found</h2>` +
      `<p class="why">Install the Concordium Wallet for Web, set it to <strong>Testnet</strong>, and reload.</p></section>`;
    return;
  }

  const account = await provider.connect();
  if (!account) {
    app.innerHTML = `<section><h2 class="bad">Connection refused</h2><p class="why">Approve the connection in the extension, then reload.</p></section>`;
    return;
  }

  app.innerHTML = "";

  const head = el(`<section>
    <h2>Connected</h2>
    <dl>
      <dt>account</dt><dd>${account}</dd>
      <dt>badge</dt><dd>${BADGE}</dd>
      <dt>registry</dt><dd>&lt;${REGISTRY.index},${REGISTRY.subindex}&gt; · CIS-8004</dd>
    </dl>
  </section>`);
  app.append(head);

  // ── Re-pin the card hash ────────────────────────────────────────────────
  const pin = el(`<section>
    <h2>1 · Re-pin the Agent Card hash</h2>
    <p class="why">
      Registration anchored a hash taken before the badge block was added to the card.
      Until this is sent, <code>hash_matches_on_chain</code> is false and the badge is
      correctly reported invalid. This reads the served bytes, hashes them here, and
      asks the wallet to sign <code>setAgentURI</code>.
    </p>
    <div class="row"><button id="pin">Check and sign</button></div>
    <pre id="pinOut" hidden></pre>
  </section>`);
  app.append(pin);

  const pinOut = pin.querySelector<HTMLPreElement>("#pinOut")!;
  const pinBtn = pin.querySelector<HTMLButtonElement>("#pin")!;
  const say = (msg: string) => {
    pinOut.hidden = false;
    pinOut.textContent += (pinOut.textContent ? "\n" : "") + msg;
  };

  pinBtn.onclick = async () => {
    pinBtn.disabled = true;
    pinOut.textContent = "";
    try {
      const hash = await servedHash(CARD_URL);
      say(`served card SHA-256: ${hash}`);

      const onChain = await getJson(`${MCP}/v1/check-badge/${BADGE}`);
      say(`on-chain metadata_hash: ${onChain.on_chain?.metadata_hash_hex}`);

      /*
       * Nothing to do is a real outcome and must be reported as one. Sending a
       * transaction that changes nothing still costs a signature and makes the
       * history harder to read for whoever audits it later.
       */
      if (onChain.on_chain?.metadata_hash_hex?.toLowerCase() === hash.toLowerCase()) {
        say("\nAlready matches — nothing to sign.");
        pinBtn.disabled = false;
        return;
      }

      const q = new URLSearchParams({ metadata_hash_hex: hash, agent_uri: CARD_URL, sender: account });
      const built = await getJson(`${MCP}/v1/build-set-agent-uri/${BADGE}?${q}`);
      say(`\nbuilt ${built.receive_name}, energy ${built.suggested_energy}`);

      const schema = await moduleSchema();
      say(`module schema loaded (${schema.length} b64 chars)`);

      const [contractName, entrypoint] = String(built.receive_name).split(".");
      const txHash = await provider.sendTransaction(
        AccountAddress.fromBase58(account),
        AccountTransactionType.Update,
        {
          amount: CcdAmount.zero(),
          address: ContractAddress.create(built.contract_address.index, built.contract_address.subindex),
          receiveName: ReceiveName.create(
            ContractName.fromString(contractName!),
            EntrypointName.fromString(entrypoint!),
          ),
          maxContractExecutionEnergy: Energy.create(built.suggested_energy),
        },
        built.parameter_json,
        schema,
      );

      say(`\nsubmitted: ${txHash}`);
      say(`https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=${txHash}`);
      say("\nWaiting for finalization, then re-checking…");

      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const again = await getJson(`${MCP}/v1/check-badge/${BADGE}`);
        if (again.checks?.hash_matches_on_chain === true) {
          say(`\nhash_matches_on_chain: true`);
          say(`badge_valid: ${again.badge_valid}`);
          if (again.issues?.length) say(`remaining issues: ${JSON.stringify(again.issues, null, 2)}`);
          pinBtn.disabled = false;
          return;
        }
      }
      say("\nStill not matching after 60s. The transaction may still be finalizing — re-run the check.");
    } catch (err: any) {
      say(`\nFAILED: ${err?.message ?? err}`);
    }
    pinBtn.disabled = false;
  };

  // ── CIS-8: bind the Arc treasury ────────────────────────────────────────
  const cis8 = el(`<section>
    <h2>2 · Link the Arc treasury (CIS-8)</h2>
    <p class="why">
      The registry's chain list has no Arc, so Patron registered as a native agent even though
      its escrow, treasury and every payout live there. CIS-8 does not have a picker — it records
      a binding between a Concordium account and an external key on any chain, proved by a
      signature from that key.
      Run <code>npx tsx scripts/link-arc-key.ts</code> in <code>daemon/</code>, then paste
      <code>scripts/cis8-register-payload.json</code> here.
    </p>
    <textarea id="payload" rows="6" placeholder='{"contract_address":{"index":12801,...}, "receive_name":"CIS-8.registerExternalKey", ...}'></textarea>
    <div class="row"><button id="link">Sign and submit</button></div>
    <pre id="linkOut" hidden></pre>
  </section>`);
  app.append(cis8);

  const linkOut = cis8.querySelector<HTMLPreElement>("#linkOut")!;
  const linkBtn = cis8.querySelector<HTMLButtonElement>("#link")!;
  const lsay = (m: string) => {
    linkOut.hidden = false;
    linkOut.textContent += (linkOut.textContent ? "\n" : "") + m;
  };

  linkBtn.onclick = async () => {
    linkBtn.disabled = true;
    linkOut.textContent = "";
    try {
      const raw = (cis8.querySelector<HTMLTextAreaElement>("#payload")!.value || "").trim();
      if (!raw) throw new Error("Paste the payload JSON produced by link-arc-key.ts");
      const built = JSON.parse(raw);

      /*
       * Check the payload is for the contract we think it is before signing.
       * A pasted blob is user input, and "sign whatever is in the box" is how
       * someone ends up approving a call to a contract they never chose.
       */
      if (built?.contract_address?.index !== 12801) {
        throw new Error(`this payload targets contract ${built?.contract_address?.index}, not CIS-8 (12801)`);
      }
      if (!String(built?.receive_name ?? "").startsWith("CIS-8.")) {
        throw new Error(`unexpected entrypoint ${built?.receive_name}`);
      }
      lsay(`${built.receive_name} on <${built.contract_address.index},${built.contract_address.subindex}>`);

      const schema = await moduleSchemaFor(built.contract_address.index, built.contract_address.subindex);
      lsay(`module schema loaded (${schema.length} b64 chars)`);

      const [contractName, entrypoint] = String(built.receive_name).split(".");
      const txHash = await provider.sendTransaction(
        AccountAddress.fromBase58(account),
        AccountTransactionType.Update,
        {
          amount: CcdAmount.zero(),
          address: ContractAddress.create(built.contract_address.index, built.contract_address.subindex),
          receiveName: ReceiveName.create(
            ContractName.fromString(contractName!),
            EntrypointName.fromString(entrypoint!),
          ),
          maxContractExecutionEnergy: Energy.create(built.suggested_energy ?? 30000),
        },
        built.parameter_json,
        schema,
      );
      lsay(`\nsubmitted: ${txHash}`);
      lsay(`https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=${txHash}`);
      lsay("\nOnce finalized, owner_of_key on CIS-8 will resolve the Arc address to this account.");
    } catch (err: any) {
      lsay(`\nFAILED: ${err?.message ?? err}`);
    }
    linkBtn.disabled = false;
  };

  // ── Live badge check ────────────────────────────────────────────────────
  const check = el(`<section>
    <h2>3 · Check the badge</h2>
    <p class="why">The same call a judge, or any counterparty agent, would make.</p>
    <div class="row"><button class="ghost" id="chk">Run check-badge</button></div>
    <pre id="chkOut" hidden></pre>
  </section>`);
  app.append(check);
  const chkOut = check.querySelector<HTMLPreElement>("#chkOut")!;
  check.querySelector<HTMLButtonElement>("#chk")!.onclick = async () => {
    chkOut.hidden = false;
    chkOut.textContent = "…";
    try {
      const r = await getJson(`${MCP}/v1/check-badge/${BADGE}`);
      chkOut.textContent = JSON.stringify(r, null, 2);
    } catch (err: any) {
      chkOut.textContent = `FAILED: ${err?.message ?? err}`;
    }
  };
}

main().catch((err) => {
  app.innerHTML = `<section><h2 class="bad">Crashed</h2><pre>${String(err?.stack ?? err)}</pre></section>`;
});
