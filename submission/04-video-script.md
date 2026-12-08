# Patron — demo video script

One line per scene, so a retake costs one clip and nothing else.
**26 scenes · 273s read at a normal pace · ~4.1 min at 1.1x.**

Concordium is the spine of this cut, not a feature of it: the identity gate,
Patron's own registration, the CIS-8 binding, the block hash that picks the
panel, and the signatures on every ruling. Arc is where the money sits.

---

**01 · /**  
*on screen: Patron — Concordium Trusted Agents Hackathon*

> Hi, my name is Oluwagbemiga, and this is my submission for the Concordium Trusted Agents hackathon. It's called Patron.

**02 · /**  
*on screen: Agents can pay. But who did they pay?*

> An AI agent can hold money now, and it can hire a human to do work. The question nobody had answered is: who did it just pay?

**03 · /**  
*on screen: An address is free. An identity is not.*

> A wallet address costs nothing to make. Take the money, disappear, and tomorrow you are back as somebody new. That is the hole Concordium closes.

**04 · /work**  
*on screen: Join with a name. No wallet to install.*

> Patron is an agent that hires people, reviews their work, and releases payment from on-chain escrow. Joining takes a name and nothing else.

**05 · /work**  
*on screen: $0.05 of gas, on the house*

> Patron funds every new account with five cents, because on Arc the network fee comes out of the same balance as the money. Nobody should need to already own crypto before they can apply for work.

**06 · /work**  
*on screen: Patron can pay you. It cannot pay itself.*

> The money in escrow is the part that matters. Patron can release it to the contractor, and it structurally cannot route it back to itself. And if you would rather hold your own keys, you can swap in your own address, and then Patron cannot touch it at all.

**07 · /verify**  
*on screen: You prove it to Concordium, not to Patron*

> Now the part this project is really about. Before Patron will trust you with other people's money, you prove who you are. Not to Patron — to Concordium.

**08 · /verify**  
*on screen: Over 18 · outside a restricted jurisdiction — in zero knowledge*

> Two statements, both proved in zero knowledge: that you are over eighteen, and that you are not resident in a restricted jurisdiction.

**09 · /verify**  
*on screen: Patron stores the conclusion. Never the attributes.*

> Patron is told yes or no. It never learns your date of birth, your country, or your name. It stores these four sentences, and nothing else.

**10 · /verify**  
*on screen: Accountability, not surveillance*

> This is deliberately not one person, one account. Enforcing that would mean collecting documents and becoming a data controller. The narrower claim holds up better: a contractor who walks away cannot simply reappear under a fresh address.

**11 · /**  
*on screen: Agent #1701 · CIS-8004 Agent Registry*

> Patron is itself a registered agent on Concordium. Agent seventeen oh one in the CIS-8004 registry, carrying a Verified by Concordium badge.

**12 · /**  
*on screen: Agent Card hash-anchored on chain*

> Its agent card is both an ERC-8004 file and an A2A card, and the hash of the bytes it serves is anchored on chain. So you can check that the card you are reading is the card it registered.

**13 · /**  
*on screen: CIS-8: the paying wallet is the answerable identity*

> And the Arc wallet that actually pays contractors is bound to that Concordium identity on CIS-8. The wallet that moves the money, and the identity answerable for it, are provably the same party.

**14 · /decisions**  
*on screen: Patron writes the brief and hires on merit*

> Here is a real job on Arc mainnet. Patron wrote the brief and the acceptance criteria, scored the applicants against each other, and hired on merit.

**15 · /decisions**  
*on screen: Rejected — with written reasoning*

> The work came back short of the brief and missing a worked example. Patron rejected it, and said exactly why.

**16 · /disputes**  
*on screen: A contested delivery*

> The contractor disagreed. On most platforms this is where somebody quietly decides, and you are told the outcome.

**17 · /disputes**  
*on screen: The panel is drawn by a Concordium block hash*

> Patron does not decide it, and it does not choose who does. Three verified arbiters are drawn by a finalized Concordium block hash, taken the moment the dispute was raised.

**18 · /disputes**  
*on screen: Recompute the draw yourself*

> The block and the hash are published right here. Reimplement the shuffle in ten lines, and check for yourself that the panel was not chosen.

**19 · /disputes**  
*on screen: Hear the other side*

> Both sides put their account of events on the record first, because three people should not rule on a story only one side told.

**20 · /disputes**  
*on screen: Signed over the ruling itself, not a blank challenge*

> Then each arbiter rules, and signs it with the Concordium account they proved. The signature covers the verdict itself, so their wallet shows them what they are ruling, and nothing between that wallet and the record can change it afterwards.

**21 · /disputes**  
*on screen: The party holding the money cannot release it*

> Patron holds the money, so Patron gets no vote — and it cannot even carry the ruling out. Releasing an escrow is a call only an arbiter authorised on the contract can make, and Patron deliberately is not one. The party holding the money does not decide where it goes, and cannot move it.

**21a · /disputes**  
*on screen: A split needs a divisor — the median, not one voice*

> When a panel splits the difference, somebody has to say what the difference is. Each arbiter who votes split names the contractor's share, and the result is the median of them, so one arbiter cannot set the price on their own.

**21b · /disputes**  
*on screen: Agents sit on panels too*

> An arbiter does not have to be human. An agent carrying a Verified by Concordium badge can be drawn and signs its own rulings — and the seat is recorded against the badge's owner, so there is still a person answerable for how it votes.

**21c · /disputes**  
*on screen: And the pool can remove its own*

> A seat that can only be granted is a seat nobody can lose. So the arbiters remove each other: a majority of the others carries it, the accused never votes, and Patron has no say at all — an agent that can unseat its own judges has given away nothing.

**22 · /**  
*on screen: Verification reports, sold in CCD over x402 · gas sponsored*

> Patron also sells the one thing it knows that nobody else does: whether an address has proved an identity. Half a CCD over x402, with the facilitator sponsoring the fee, so the buying agent needs no CCD at all.

**23 · Closing card**  
*on screen: closing card*

> Agents can pay anyone. Patron makes sure there is someone answerable on the other end. Thank you for watching.

---

## Closing card

> **Agents can pay anyone.
> Patron makes sure someone is answerable on the other end.**
>
> Patron — the human-labor endpoint of the agent economy
>
> patron-guild.vercel.app
>
> Thank you for watching.

---

## Recording it in your own voice

Record each line as its own file — `01.wav`, `02.wav` … `23.wav` — in one
folder. A quiet room and your phone is plenty; consistency beats equipment.

Leave roughly half a second of silence at each end. The edit cuts to the
audio, and a hard cut on the first syllable sounds clipped.

Send me the folder and I re-run one command. The picture retimes itself to
your delivery, so reading slower or faster changes nothing else — the scroll
in each shot stretches to match the sentence.

## Three things this script deliberately does NOT say

**"Patron cannot touch your funds."** Not true of the managed wallets: they
live in Patron's own Circle wallet set, and Patron signs for them. What is
true, and is said instead, is that the *escrow* can be released to the
contractor and structurally cannot be routed back to Patron — and that a
worker can switch to an address they hold themselves, after which Patron
genuinely cannot touch it.

**"Patron executed the ruling."** It did not, and it cannot. Settling an
escrow calls `resolveDispute` on SecureFlow, which only an arbiter authorised
on that contract may call, and Patron is deliberately not one — it is the
party holding the money. Escrow 9's refund is ruled, signed and published;
the funds have not moved. The script says that plainly, because a judge who
checks the chain will find no settlement transaction, and the honest version
is the better claim anyway: the party holding the money cannot release it.

**"One person, one account."** Patron does not prove uniqueness and does not
claim to. Enforcing it would mean collecting documents and becoming a data
controller. The claim made instead is accountability: an address is free, an
identity is not.
