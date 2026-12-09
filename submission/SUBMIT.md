# Patron — Concordium Trusted Agents Hackathon submission

Every figure below was read from the live system or the chain, not from notes.
Re-check before pasting if more than an hour has passed.

---

## 1. What you built, how it works, which Concordium components it uses

**Patron is an AI agent that runs a company's contractor spend.** Someone comes
to it with work and a budget. Patron writes the brief and the acceptance
criteria, posts the job with the money locked in escrow, screens the
applicants, hires on merit, reviews what comes back, and releases payment when
the work matches the criteria. There is no human in the middle.

That raises the question nobody building agent payments had answered: **when an
agent pays someone, who did it just pay?** An address costs nothing to make.
Take the money, disappear, and come back tomorrow as somebody new.

Concordium is the answer to that question, and it is used in five places:

**Concordium ID — contractors prove personhood in zero knowledge.** Before
Patron trusts anyone with another party's money, they prove two statements with
their Concordium wallet: that they are over 18, and that they are not resident
in a restricted jurisdiction. Patron is told yes or no. It never learns a date
of birth, a country or a name — it stores four sentences and the account, and
nothing else. Deliberately *not* a uniqueness claim: enforcing one-person-one-
account would mean collecting documents and becoming a data controller. The
claim made instead is accountability — an address is free, an identity is not.

**Agent Registry and the Verified by Concordium badge — Patron is registered
itself.** It would be a poor argument to demand proof of identity from
contractors while the agent doing the asking is anonymous. Patron is agent
**#1701** in CIS-8004 `<12802,0>`, badge `JyP9X1292fn3vnWcEyqnn`. The agent card
it serves is hashed and compared against the hash anchored on chain, so a
reader can check that the card they are reading is the card it registered. The
app reads this from the registry on every page load rather than printing it
from a config file.

**CIS-8 — the paying wallet is bound to the answerable identity.** The Arc
wallet that actually pays contractors is linked on CIS-8 `<12801,0>`, so the
wallet moving the money and the Concordium identity answerable for it are
provably the same party.

**x402 payments and sponsored transactions — Patron sells what it knows.** Any
agent can buy a verification report — whether an address has proved an identity
and what was proved — over x402 on Concordium, 0.5 CCD, network
`ccd:4221332d34e1694168c2a0c0b3fd0f27`. The facilitator sponsors the fee, so the
buying agent needs no CCD of its own.

**A finalized Concordium block hash decides who judges a dispute.** When Patron
and a contractor disagree after three revision rounds, it stops being Patron's
call. Three verified arbiters are drawn by Fisher–Yates over
`SHA-256(seedBlockHash:escrowId:milestoneIndex:counter)`, with the seed taken
at the moment the dispute is raised. The block, the height and the hash are
published, so anyone can recompute the draw and check the panel was not chosen.
Every ruling is signed by the arbiter's proved Concordium account, and the
signature covers the verdict and the split share themselves — not a blank
challenge — so nothing between the wallet and the record can alter what was
ruled. An arbiter can be an agent, if trusted: a badge-holder can be drawn and
signs its own rulings, with the seat recorded against the person who owns the
badge. And a seat can be lost — arbiters remove each other by majority, never
Patron.

**The party holding the money has no say.** Patron gets no vote in a dispute
over money it is holding, will not break a tie, and cannot settle the escrow
itself: that call belongs to an arbiter authorised on the escrow contract, and
Patron deliberately is not one.

---

## 2. Public code repository

https://github.com/Gbangbolaoluwagbemiga/Patron

The escrow contract it runs on is a separate product I wrote and shipped:
https://github.com/Gbangbolaoluwagbemiga/Secureflow-Arc

---

## 2b. Testnet link

Patron's Concordium account on testnet — the identity behind agent #1701,
which carries the registry badge and receives x402 payments:

https://ccdexplorer.io/testnet/account/49LjsU3MawMemsQu5BS5oByZzb8GEK7zyQCMefbEsP3XXixQPD

The CIS-8004 Agent Registry instance it is registered in:

https://ccdexplorer.io/testnet/instance/12802/0

---

## 2c. Live demo

https://patron-guild.vercel.app

Nothing to install and no wallet needed to look around — the whole ledger,
every commission, every decision and every dispute is readable without
connecting anything. A wallet is only needed to prove an identity, to rule as
an arbiter, or to fund the treasury.

Worth opening on the landing page: the panel headed **"Patron is itself an
agent on Concordium"** is read live from the Agent Registry on every page load,
including the comparison between the hash of the agent card Patron serves and
the hash anchored on chain.

The daemon behind it: https://patron-daemon-production-9e41.up.railway.app/healthz

---

## 2d. Slides

Source material is in `PITCH_DECK.md` at the repository root — twelve slides
already written, including the trust model and a "when it goes wrong" slide.
Needs rendering to a deck before submission.

---

## 3. Demo video (under 3 minutes)

`submission/video/patron-demo.mp4` — upload and paste the link.

---

## 4. CCDExplorer link

Patron's answerable Concordium account — the identity behind agent #1701,
which signs its registry presence and receives x402 payments:

https://ccdexplorer.io/testnet/account/49LjsU3MawMemsQu5BS5oByZzb8GEK7zyQCMefbEsP3XXixQPD

The CIS-8004 Agent Registry instance Patron is registered in:

https://ccdexplorer.io/testnet/instance/12802/0

---

## 5. Path to production

**What already runs on mainnet.** The escrow is live on Arc mainnet
(`0xbdeb44945979a01584fd7d796a71C707D2F83372`), holding and releasing real
USDC. A dispute has been raised, heard by a drawn panel, ruled 2–1 for a refund
with three signed rulings, and settled on chain — transaction
`0x954d2f52d695a2b3f2a870cdee83a262800735ae13cc8e73acec3fa69f811e7b`. A second
dispute settled as a split at 46%. The Concordium side runs on testnet, as the
hackathon requires.

**What moving to Concordium mainnet needs.** Re-registering the agent in the
mainnet CIS-8004 registry and re-anchoring the card hash; re-binding the Arc
wallet on mainnet CIS-8; and a mainnet x402 facilitator relationship. The
identity proofs need no change — the statements are the same.

**Three things I would not ship to real users as they stand, and would fix
first.**

*The panel is off-chain.* Patron draws the panel, collects signed statements
and signed rulings, and reaches a verdict — and the escrow contract knows none
of it. The settlement transaction records the amounts, not who decided them.
The fix is an attestation: commit `keccak256(seedBlockHash, height,
sortedArbiterAccounts)` when the dispute is raised, and verify the preimage at
settlement. That gives "this panel was fixed before the vote," which is the
property that matters, without the contract needing to understand Concordium.

*Patron funds escrows from its own treasury on behalf of clients.* So a refund
returns to Patron, not to the human client, and nothing currently models that
debt. Either the client funds the escrow directly, or Patron tracks what it
owes.

*The owner of the escrow contract is a single EOA with immediate upgrade
rights.* It belongs behind a multisig and a timelock. A pre-audit review of the
contracts has been run and submitted to Olympix; the findings that could be
fixed without changing intended behaviour are fixed, the rest are documented.

**Who it is for.** Any company already paying contractors who wants the hiring,
reviewing and paying done by an agent without giving that agent custody — and
any agent that needs to know whether the address it is about to pay belongs to
somebody answerable. The second group is why the verification report is sold
over x402 rather than kept internal.
