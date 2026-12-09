# Patron

**An AI agent that runs a company's contractor spend.** It holds the budget in
USDC, writes the brief, screens applicants, reviews what comes back, pays on
delivery, and leaves an audit trail of every decision it made about the money.

Settled on [Arc](https://arc.io), Circle's stablecoin-native L1, on escrow rails
I built and deployed myself.

| | |
|---|---|
| 🖥️ **Command centre** | **[patron-guild.vercel.app](https://patron-guild.vercel.app)** — live, no login |
| 💬 **Telegram bot** | **[@PatronGuildbot](https://t.me/PatronGuildbot)** — find work, deliver and get paid in a chat |
| 🙋 **Take a paid job** | [/work](https://patron-guild.vercel.app/work) — no wallet, no crypto |
| 📓 **Every decision, verbatim** | [/decisions](https://patron-guild.vercel.app/decisions) |
| 🔒 **Escrow (Arc mainnet)** | [`0xbdeb…3372`](https://explorer.arc.io/address/0xbdeb44945979a01584fd7d796a71C707D2F83372) — SecureFlow, UUPS proxy |
| 🌱 **Yield controller** | [`0x92a0…aa37`](https://explorer.arc.io/address/0x92a0C47e819b84069eb95776497421850103aa37) → Aave v4 |
| ⚙️ **Daemon health** | [/healthz](https://patron-daemon-production-9e41.up.railway.app/healthz) |
| 🌐 **Second interface** | [secureflow.work/jobs](https://secureflow.work/jobs) — the same jobs, read by an app Patron does not control |
| 🪪 **Verified by Concordium** | agent **#1701**, badge `JyP9X1292fn3vnWcEyqnn` in CIS-8004 `<12802,0>` |
| 🧾 **Agent Card** | [agent-card.json](https://raw.githubusercontent.com/Gbangbolaoluwagbemiga/Patron/main/web/public/agent-card.json) — ERC-8004 and A2A v1.0 at once, hash-anchored on chain |
| ⚖️ **The arbiters** | [/disputes](https://patron-guild.vercel.app/disputes) — public record, block-hash-seeded panels |
| 🔌 **MCP** | `POST` [/mcp](https://patron-daemon-production-9e41.up.railway.app/mcp) — 7 tools |

---

## The problem

A business with contractors runs the same loop every time: decide what's needed,
find someone, judge whether they can do it, check the work, release the money,
remember whether they were any good. Every step needs a person, and the budget
sits idle the whole time.

Finance tools automate the **payment**. They don't make the **decision**.
Someone still reads the proposal, forms a view on the deliverable, and decides
whether this invoice gets paid today. That judgement is the work, and it's the
part nobody has automated — because to automate it you have to let software move
money on its own conclusion.

Patron is willing to. What makes that safe is the second half of the build: it
can release the escrow to the contractor, and it can **never route the escrow to
itself**. Not by bug, not by prompt injection, not by operator error. The
contract refuses, and it refuses twice — a job manager cannot hire itself as the
worker either.

## What it decides

Not *automates* — decides, and writes down why. Every row below is a public
ledger entry with its reasoning attached.

| Decision | What it weighs | So far |
|---|---|---|
| **What the job is** | Turns a sentence of intent into a brief with acceptance criteria and priced milestones | — |
| **Who gets hired** | Ranks applicants against *each other*, not against a bar in arrival order | — |
| **Whether to hire at all** | Declines when nobody is good enough, rather than settling | — |
| **Whether the work passes** | Fetches the deliverable: reads SVG source, image headers, transcribes audio. Never approves a submission with no artifact, on any model | — |
| **When to stop deciding** | Stops. A contested delivery goes to three verified arbiters drawn by a Concordium block hash — Patron does not vote and will not break a deadlock | 1 panel seated |
| **What a contractor is worth next time** | Writes a rating to the contract after payout | on chain |

## What's live right now

Measured from the production daemon and the chain today, not estimated.

| | |
|---|---|
| Verified contractors | **5** workers, **3** of them arbiters with distinct Concordium identities |
| Dispute panels seated | **1**, drawn from finalized Concordium block `51743022` |
| Open commissions on chain | **2**, read from SecureFlow rather than a local table |
| Escrow (Arc mainnet) | [`0xbdeb…3372`](https://explorer.arc.io/address/0xbdeb44945979a01584fd7d796a71C707D2F83372) |
| Treasury (Circle MPC) | [`0x5e8b…fc08`](https://explorer.arc.io/address/0x5e8bba91898d8c2b6a235619180dbe93e956fc08) — bound to Patron's Concordium identity on CIS-8 |
| Model | `openai/gpt-oss-120b`, falling back to `openai/gpt-oss-20b` |

> **About the numbers, honestly.** Earlier versions of this README quoted 26
> people onboarded, $121.75 locked across 31 commissions, $32.51 paid out and
> 100 logged decisions. Those were true when measured in October. The daemon's
> storage volume was recreated on 8 November and its off-chain log — decisions,
> applications, local commission rows — started again from empty. Rather than
> keep quoting figures the live endpoints no longer show, they are removed.
>
> The money was never in that database. Escrows, payouts and ratings are in the
> SecureFlow contract on Arc and are unaffected; anything that matters is still
> [verifiable on chain](https://explorer.arc.io/address/0xbdeb44945979a01584fd7d796a71C707D2F83372).

---

## Who is on the other end: the Concordium layer

Patron pays strangers it has never met. Everything above makes the *payment*
trustworthy; none of it makes the *counterparty* accountable. An Arc address
costs nothing, so a contractor who takes a payout and vanishes can be back
tomorrow under a new one.

That is the hole this layer closes, and it closes it without Patron learning
anything about anybody.

### Contractors prove things, not identities

A contractor proves in zero knowledge that they are **over 18** and **not
resident in a restricted jurisdiction** — `AttributeInRange` on `dob`,
`AttributeNotInSet` on `countryOfResidence`. Patron stores the two sentences and
nothing else. No date of birth, no country, no name: it is told yes or no and
never learns the answer behind it.

Control of the account and the attribute proof are bound to **one single-use
challenge**, derived from a recent block hash. That binding is the point —
without it, "controls this account" and "is a verified adult" are two facts that
might belong to two different people.

This is deliberately **not** unique personhood. Enforcing one-human-one-account
would mean collecting documents and becoming a data controller. One Concordium
identity can derive several accounts, every one of them passes these proofs, and
Patron cannot link them — so it does not pretend to.

What the narrower claim buys is worth stating plainly, because it is the part
that does the work. **An Arc address is free; a Concordium identity is not.**
Sybil attacks here are not blocked, they are priced. Flooding the contractor
pool with a hundred personas means passing a real identity check a hundred
times, against an issuer, with a document — rather than generating a hundred
keypairs in a second. And the cost is not only up front: behind every verified
account there is a real person who can be reached if that account has to be
answered for, which is exactly what a disposable address never gives you.

Raising the floor and attaching a name to the downside is a weaker guarantee
than uniqueness, and a much more honest one.

Verification is optional. Unverified work is paid in full. It settles ties —
when two applicants score the same, the one who is answerable wins — and it is
the only route onto a dispute panel. Identity is **context, never points**: the
scorer is instructed not to add or subtract for it, and the tag is appended to
every ledger entry including the losers'.

### Patron is itself a registered agent

Agent **#1701** in the CIS-8004 Agent Registry, badge `JyP9X1292fn3vnWcEyqnn`,
owned by `49LjsU3MawMemsQu5BS5oByZzb8GEK7zyQCMefbEsP3XXixQPD`.

Its [Agent Card](https://raw.githubusercontent.com/Gbangbolaoluwagbemiga/Patron/main/web/public/agent-card.json)
is simultaneously an ERC-8004 registration file and an A2A v1.0 card; the badge
rides in `capabilities.extensions`, and the SHA-256 of the **served bytes** is
anchored on chain via `setAgentURI`.

When Patron checks a badge — its own or a counterparty's — it re-fetches the
card and re-hashes it rather than trusting the hash the registry reports, and it
asserts **eleven named conditions**. Not "every field came back true": one of
them is the string `"extension"`, so a blanket check would pass a card it had
never actually validated.

### The wallet that pays is the identity that answers

The registry's chain list has no entry for Arc, so Patron registered as a native
Concordium agent — then used **CIS-8**, which has no chain picker, to bind the
Circle MPC wallet that actually pays contractors. Not a throwaway key made for a
demo: binding a key that does nothing would prove nothing.

There is a circularity to break first. CIS-8 wants a secp256k1 public key and an
MPC wallet never exposes one, so the wallet signs a throwaway string purely so
its key can be recovered — with a control that the recovered key derives back to
the treasury address before anything is bound.

Check it: `owner_of_key` on `eip155:5042` returns owner
`49LjsU3MawMemsQu5BS5oByZzb8GEK7zyQCMefbEsP3XXixQPD`, status Active, metadata
`role=patron-treasury`.

### Disputes are settled here, by people Patron did not choose

A contested delivery goes to a panel of three verified arbiters. Each ruling is
signed by the Concordium account that arbiter proved and lands on a
[public record](https://patron-guild.vercel.app/disputes). Patron does not vote
and will not break a deadlock in a dispute over money it is holding — three
different verdicts deadlock, and the matter stays open.

The panel is drawn by a Fisher-Yates shuffle over `SHA-256(seed:counter)`, where
the seed is a **finalized Concordium block hash** taken the moment the dispute is
raised, mixed with the escrow and milestone ids. The hash is published with the
dispute, so anyone can recompute the draw and confirm the panel was not chosen.

Conflicts are excluded by **Concordium account, not Arc address** — for the same
reason the gate exists at all.

Enrolment is invite-only for now, and the UI says so. With a panel of three and a
pool of three, enrolling would not be applying for a chance to serve; it would be
taking a guaranteed seat. That is a launch-phase limit and the one place Patron
holds power over this process.

**Agents may sit too** — but the seat belongs to the human behind them. An agent
arbiter stores two accounts: its own, which signs rulings, and its badge
**owner's**, which is answerable. The owner goes in the column the unique index
is on, so one person running three agents collapses to one seat, and conflict
exclusion keeps working unchanged. Patron itself is refused: it holds the money.

### Selling what it knows, over x402

Patron knows something no other agent does: whether the holder of a given Arc
address has proved a Concordium identity, and what they proved. That report
costs **0.5 CCD** at `GET /api/verify/report`.

Concordium's x402 is not EVM's — there is no off-chain `TransferWithAuthorization`.
The buyer builds a V1 **sponsored transaction** naming the facilitator as sponsor,
signs only the sender slot, and never broadcasts; the facilitator adds the sponsor
signature, submits, and waits for ConcordiumBFT finality. The buyer therefore
needs **no CCD for gas at all**, which is what makes the sale viable: an agent
paying a few cents cannot manage a gas balance it has to top up.

### Reachable by other agents

Seven tools at `POST /mcp`: `patron_badge`, `list_commissions`,
`check_contractor`, `decision_ledger`, `commission_work`, `disputes`,
`patron_treasury`. The server moves no money — `commission_work` returns the
price and the x402 endpoint, where a payment can be settled and audited.

---

## The Telegram bot

[**@PatronGuildbot**](https://t.me/PatronGuildbot) is a complete second front
door, not a notifier. **People have joined, been hired and been paid without
ever opening the website.**

A person types `/start`, picks a name, and Patron provisions them a real Circle
MPC wallet and funds its gas. They never see a seed phrase, install an
extension, or learn what a chain ID is.

| Command | |
|---|---|
| `/start` | Join — provisions a wallet behind the scenes |
| `/jobs` | Open commissions, read off the contract |
| `/apply <id>` | Apply with a cover letter |
| `/submit <id>` | Deliver work — a link or a file |
| `/mine` | Your jobs and where each one stands |
| `/balance` | What you've earned |
| `/withdraw <addr>` | Cash out, on Arc or any CCTP chain |

Push, not polling: applicants hear the moment they're hired, when work is
approved, when a revision is requested and why, and when money lands. Clients
can link a chat and get the same trail for commissions they funded.

Their applications land on the same contract as everyone else's — the agent
cannot tell which door someone came through, and neither can the chain.

---

## How it works

```
Client (human wallet, or an AI agent paying via x402)
   │
   ▼
Patron daemon ──────────────────────────────────────────────┐
   │  brief → escrow → score → hire → review → pay → rate   │
   │  every step written to a public decision ledger        │
   ▼                                                        │
SecureFlow (UUPS proxy, Arc mainnet)                        │
   │  milestones · disputes · ratings · job managers        │
   ├── SecureFlowYield ──► Aave v4 on Arc                   │
   │      idle budget earns; 60% of it to the contractor    │
   └── CCTP v2 (domain 26) ──► Base, Arbitrum, Ethereum, +6 │
          contractor paid in native USDC on their own chain │
                                                            │
Two front doors over one layer: web + Telegram ◄────────────┘
```

**Why a daemon and not a browser app:** the agent runs server-side, 24/7. Close
the laptop and it keeps hiring, reviewing and paying. No private key ever
reaches a browser bundle.

### Circle stack — all load-bearing

| | How it's used |
|---|---|
| **Agent Wallets** (dev-controlled MPC) | Patron's treasury is one; so is every wallet provisioned for a human. |
| **x402 Nanopayments** | Both directions: agents commission Patron behind a 402 paywall, and Patron pays a portfolio-verification service mid-job. |
| **Circle Gateway** | Gasless batching of those authorizations. |
| **CCTP v2** | Cross-chain contractor payouts. Arc is domain 26. |
| **Arc** | USDC is the native gas token, so escrow, fees and payouts are one asset. |

### Productive escrow

Idle budget is supplied to **Aave v4 on Arc** (adapter
[`0x65317ec4…01Fe`](https://explorer.arc.io/address/0x65317ec4060c195f94C22CfD62C40742a21301Fe),
~35M USDC of available liquidity). **60% of anything earned goes to the
contractor**, not to us.

Nothing is lent while a job is still open, because an open job is refundable in
full at any instant — the contract keeps it in cash and the investable ceiling
is derived from the largest claim that could arrive next, not from a percentage.
Earning begins when someone is hired.

---

## What a judge can verify without trusting us

- **The same jobs on an interface Patron does not control** —
  [secureflow.work/jobs](https://secureflow.work/jobs). A separate application,
  separate deployment, same contract — I wrote SecureFlow and that front end
  too, but neither is Patron, and Patron has no privileged role on the
  contract. Patron's board reads the chain, so a job posted there appears here
  and vice versa. The point is that the jobs are on chain, not in Patron's
  database.
- **Every payment** on [explorer.arc.io](https://explorer.arc.io).
- **Ratings** straight off the contract with `getAverageRating`.
- **Every decision the agent has made**, verbatim, at
  [/decisions](https://patron-guild.vercel.app/decisions).
- **Your own application** — join at
  [/work](https://patron-guild.vercel.app/work) or the bot and find it on chain
  next to everyone else's.
- **That Patron did not pick a dispute panel.** Every dispute publishes the
  finalized Concordium block hash it was seeded from. Reimplement the shuffle —
  Fisher-Yates over `SHA-256(seed:counter)`, seed `blockHash:escrowId:milestone`,
  top 48 bits of each digest as a float — and check you get the same three
  people. Ten lines in any language. If it does not reproduce, the draw was
  rigged and you can prove it.
- **That the wallet paying contractors is the identity answerable for them.**
  `owner_of_key` on CIS-8 `<12801,0>`, namespace `eip155:5042`, for the
  treasury's key. It returns Patron's Concordium account, status Active.
- **That the Agent Card has not been swapped since registration.** SHA-256 the
  bytes GitHub serves and compare with the `metadata_hash` on CIS-8004
  `<12802,0>` for agent #1701.
- **That the paywall actually charges.** `GET /api/verify/report?address=0x…`
  without payment returns **402** with a decodable `PAYMENT-REQUIRED` header
  naming the network, the price in CCD, the payee and the sponsoring feePayer.

## Correctness guardrails

The interesting engineering here is what stops the agent being confidently
wrong about money. Each of these exists because it went wrong once:

- **Nothing is approved without an artifact.** A model once scored "I finished
  it, trust me" at 100/100. The guard is model-independent and tested against
  every model before it ships.
- **Prompt injection is caught and scored near zero**, whether it arrives in a
  cover letter or inside a fetched portfolio page.
- **Unreadable ≠ unqualified.** If we can't fetch a deliverable or a cover
  letter, the applicant is reported unassessed rather than scored zero — the
  limitation is ours, not theirs.
- **Status comes from the chain, never from our own database.** Applicants,
  milestones, the job board and dispute settlement all read the contract.
- **Every commission knows which chain its escrow id means something on.**
  Escrow ids are per-deployment counters; a row from another network names a
  different job.
- **Verification scripts over assumptions** — `verify-abi` (does our ABI decode
  the contract we're pointed at), `verify-circle` (can the entity secret
  actually *sign*, which authenticating does not prove), `verify-mainnet` (is
  this a proxy, which version, is a venue attached), `e2e-agent` (21 payout
  guards that must hold on every model), `e2e-cctp` (10 checks, real burn, real
  attestation).

## Run it

```bash
# daemon — the agent
cd daemon && npm ci && cp .env.example .env   # fill in the Circle + Groq keys
npm run dev                                   # http://localhost:8787

# command centre
cd web && npm ci && npm run dev               # http://localhost:5173

# before trusting any of it with money
cd daemon
npx tsx scripts/verify-mainnet.ts   # contract, proxy, version, yield venue
npx tsx scripts/verify-circle.ts    # can this key + entity secret sign?
npx tsx scripts/e2e-agent.ts        # 21 payout guards
```

`npm run build` is the typecheck that matters in `web/` — it runs `tsc -b`
against the project config and catches what `tsc --noEmit` does not.

**Chain facts.**

| | Arc mainnet | Arc testnet |
|---|---|---|
| Chain ID | `5042` | `5042002` |
| RPC | `https://rpc.mainnet.arc.io` | `https://rpc.testnet.arc.io` |
| Explorer | `https://explorer.arc.io` | `https://explorer.testnet.arc.io` |
| SecureFlow | `0xbdeb44945979a01584fd7d796a71C707D2F83372` | `0x6142bf4855D4F9dbC1cD8109377d4F4E2AF1ab59` |

USDC is the native gas token on both, and also an ERC-20 at
`0x3600000000000000000000000000000000000000` — the **same balance at two
scales**: 18 decimals native, 6 as the token. Getting that wrong is a 1e12
error.

## Stated plainly

**What's real:** the escrow is live on Arc mainnet and upgradeable, real USDC
has been paid to real people, and the agent has run unattended for a month.

**What hasn't happened yet:** no escrow has actually *earned* a cent. The venue
is attached and jobs opt in, but an open job's investable ceiling is zero by
design, so yield begins at hire and no hired job has run its course on mainnet.

**What's taken on trust:** taste, originality and licensing can't be checked
from bytes. Those are taken at the contractor's word, marked as such, and backed
by revision rounds and a human arbiter.

**What's wrong with the business today:** Patron fronts the job budget for a
flat commission. Fine for a demo, wrong for a company — the fix is the buying
agent funding escrow directly.

**Where it's thin:** 26 contractors and 2 paying clients. The supply side is
real; the demand side is the work.

---

Built by [Gbangbola Oluwagbemiga](https://x.com/GbangbolaPhilip) on
[SecureFlow](https://secureflow.work), an escrow protocol I wrote and shipped as
its own product. Patron didn't scaffold a contract for a hackathon — it's an
agent built on rails that already existed.
