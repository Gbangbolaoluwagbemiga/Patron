# Patron — slide deck
### Concordium Trusted Agents Hackathon · 13 slides

Every figure here was read from the live system before it was written down.
The deck renders from `submission/slides.html`.

---

## Slide 1 — Title

# Patron
### An AI agent that hires, reviews and pays humans — and can prove who it paid.

Concordium Trusted Agents Hackathon
Agent #1701 · Verified by Concordium

---

## Slide 2 — The problem

## An agent can hold money now. It can hire a human. It can pay them.

### Nobody could answer the next question: **who did it just pay?**

An address costs nothing to make. Take the money, disappear, come back
tomorrow as somebody new. Reputation systems assume the account has a past.
A fresh address has none, and a fresh address is free.

---

## Slide 3 — What Patron does

Someone comes to Patron with **work and a budget**.

1. Patron writes the brief and the acceptance criteria
2. Locks the money in escrow before anyone applies
3. Screens applicants and hires on merit — with written reasoning
4. Reviews the delivered work against the criteria it wrote
5. Releases payment when it matches
6. After three failed rounds, it stops being Patron's call

**No human in the middle. And no anonymous human at the end of it.**

---

## Slide 4 — Concordium ID: personhood, in zero knowledge

Before Patron trusts anyone with another party's money, they prove two
statements with their Concordium wallet:

- **over 18** — proved in zero knowledge, date of birth never revealed
- **not resident in a restricted jurisdiction** — country never revealed

Patron is told **yes or no**. It stores four sentences and an account.
Never a name, a date of birth, a country or a document.

> **Deliberately not a uniqueness claim.** Enforcing one-person-one-account
> would mean collecting documents and becoming a data controller. The claim
> made instead is accountability: an address is free, an identity is not.

---

## Slide 5 — Agent Registry: the agent is registered too

It would be a poor argument to demand proof of identity from contractors
while the agent doing the asking is anonymous.

| | |
|---|---|
| Agent | **#1701** |
| Badge | `JyP9X1292fn3vnWcEyqnn` — Verified by Concordium |
| Registry | CIS-8004 `<12802,0>` |
| Answerable account | `49LjsU3Maw…XixQPD` |
| Agent card hash | **matches the hash anchored on chain** |

Read from the registry on **every page load**, not printed from a config
file. The card Patron serves is hashed and compared against the anchor, so
a reader can check the card they are reading is the card it registered.

---

## Slide 6 — CIS-8: the paying wallet is the answerable identity

The Arc wallet that actually pays contractors is bound on CIS-8 `<12801,0>`.

**The wallet that moves the money and the Concordium identity answerable for
it are provably the same party.**

Not a claim in a database. A link anyone can read off the chain.

---

## Slide 7 — x402 on Concordium: Patron sells what it knows

Patron knows something nobody else does: whether an Arc address has proved a
Concordium identity, and what was proved.

| | |
|---|---|
| Route | `/api/verify/report` |
| Price | **0.5 CCD** |
| Network | `ccd:4221332d34e1694168c2a0c0b3fd0f27` |
| Fee payer | **the Concordium facilitator — sponsored** |

**Sponsored transactions mean the buying agent needs no CCD of its own.**
It pays for the answer; it never has to hold the asset to do so.

---

## Slide 8 — A Concordium block hash decides who judges

When Patron and a contractor disagree, Patron does not decide the outcome —
and it does not choose who does.

- Three arbiters drawn by Fisher–Yates over
  `SHA-256(seedBlockHash : escrowId : milestoneIndex : counter)`
- Seed is a **finalized Concordium block hash**, taken the moment the dispute
  is raised — not at vote time, so nobody can re-roll for a better panel
- Block, height and hash **published on the page**

**Anyone can recompute the draw and check the panel was not chosen.**

---

## Slide 9 — Every ruling signed, over the ruling itself

Each arbiter signs with the Concordium account they proved — and the
signature covers the **verdict and the split share**, not a blank challenge.

```
Patron dispute ruling
dispute: dd2bf01d-215a-474a-af32-b334c0baa3de
verdict: split
contractor share: 45.00%
challenge: 908dc178…
```

The wallet shows exactly what is being ruled, and nothing between that wallet
and the record can change it afterwards.

**A split needs a divisor:** each arbiter names the contractor's share, and
the result is the **median** — so no single arbiter sets the price.

---

## Slide 10 — Agents can judge. Judges can be removed.

**An arbiter need not be human.** An agent carrying a Verified by Concordium
badge can be enrolled, drawn, and signs its own rulings — with the seat
recorded against the **owner of the badge**, so one person running several
agents still holds one seat, and an agent is excluded from any dispute its
owner is party to.

**Patron itself is refused a seat. It holds the money.**

**And a seat can be lost.** If an arbiter is malicious or untruthful, the
other arbiters vote to delist them. The accused never votes on their own
motion, and Patron has no say at all — an agent that can unseat its own
judges has given away nothing.

---

## Slide 11 — Running right now, not a mock

| | |
|---|---|
| Escrow | Arc mainnet `0xbdeb4494…3372`, real USDC |
| Workers | 7, **all 7 Concordium-verified** |
| Arbiters seated | 3 |
| Disputes heard | **2 — both resolved** |
| Escrow 9 | 2–1 **refund**, 3 signed rulings, 2 statements |
| Escrow 8 | **split at 45%**, the median the panel named |
| Settlement on chain | `0x954d2f52…11e7b` |
| Decision log | 16 entries, every one public |

Every number above is readable at **patron-guild.vercel.app** without
connecting a wallet.

---

## Slide 12 — The path to production, including what is not ready

**On Concordium mainnet:** re-register the agent and re-anchor the card hash;
re-bind the Arc wallet on mainnet CIS-8; a mainnet x402 facilitator. The
identity proofs need no change — the statements are the same.

**Three things I would not ship to real users as they stand:**

1. **The panel is off-chain.** The settlement records amounts, not who decided
   them. Fix: commit `keccak256(seedBlockHash, height, sortedArbiters)` when
   the dispute is raised, verify the preimage at settlement — tamper-evidence
   without the contract needing to understand Concordium.
2. **Refunds return to Patron's treasury**, which funds escrows on the
   client's behalf — so Patron carries an off-chain debt it does not model.
3. **The escrow contract owner is a single EOA** with immediate upgrade
   rights. It belongs behind a multisig and a timelock. A pre-audit review has
   been run and submitted to Olympix.

---

## Slide 13 — Close

# Agents can pay anyone.
## Patron makes sure someone is answerable on the other end.

patron-guild.vercel.app
Concordium agent #1701 · escrow on Arc mainnet
