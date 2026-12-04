# Hackathon submission draft

Copy each block into the matching field of the submission form. Replace every `[…]` before
submitting.

---

## Project name

Fredict

## One-liner

Prediction markets for the long tail: bet on anything with your friends in Telegram, an AI
oracle settles it, the group keeps the last word, Solana holds the money.

## Links

- Bot: https://t.me/Fredictbot
- Code: https://github.com/armand418/fredict
- Program (devnet): https://explorer.solana.com/address/5VLbXee1gYpiN8QFrUVwB74873hnwLAxh4omagZSXafE?cluster=devnet
- Demo video: […]

## Description

**Problem.** Prediction markets only exist for questions millions of people care about. Polymarket
will list an election, never "Will Lucas pass his semester?" or "Will Tom be late tonight?", even
though those are the bets people make every day in their group chats. The blocker is settlement:
someone trusted has to decide what happened, and moderators or token-holder oracles only pay off
for huge markets.

**Solution.** Fredict is a Telegram bot backed by a Solana program that makes a market cheap enough
to exist for five friends and one question. Anyone types `/new question | duration` in their group,
everyone bets YES or NO in one tap, and when betting closes an AI oracle proposes the outcome:

- for public questions it searches the news and cites its sources;
- for private ones it asks the group for proof (photos, screenshots) and judges it, skeptically;
- if neither settles it, the market creator decides.

Nobody has to trust the AI: every proposal is backed by a bond and can be disputed by any bettor,
which opens a one-person-one-vote among the bettors; whoever the final outcome proves right takes
both bonds. It is an optimistic oracle where the first proposer is an AI and the jury is the
group itself.

**What's built (all working on devnet):**
- Anchor program: per-group market and position PDAs, escrow, parimutuel payouts, proposal bond,
  dispute window, one vote per bettor, invalid/refund path, bond claims. End-to-end tests passing.
- Telegram bot: one-tap betting with bot-managed devnet wallets, live odds and payout multipliers
  on each market card, closing reminders, AI oracle (Google News + Gemma 4 for free, or Claude with
  web search), proof mode with image understanding, AI rewording of vague questions at creation,
  dispute and vote buttons, automatic finalize and payouts, `/leaderboard`, `/withdraw` to the
  player's own wallet.

**Traction.** […e.g. "Used by N groups / N players during the hackathon: N markets, N bets,
N settled by the AI oracle, N disputes." Remove this paragraph if there is nothing to show.]

**Next steps to mainnet.** Non-custodial wallets in a Telegram Mini App, USDC bets, a 1-2% fee
on winnings shared with market creators, and an on-chain track record of the oracle's proposals
and overturns.

## How it uses Solana

All money moves on-chain. Each market is a PDA derived from the Telegram group id and a market
number; bets, bonds and payouts are lamport transfers in and out of that PDA, enforced by the
program: betting deadline, dispute window, one vote per bettor, majority rule with the proposal
standing on a tie, parimutuel payouts, refunds on "invalid". The bot only signs transactions; it
never holds the pool. Solana's fees and speed are what make one-tap micro-bets between friends viable.

## Tech stack

Anchor 0.29 (Rust), TypeScript, grammY (Telegram), @solana/web3.js with a hand-written Anchor
client, Gemma 4 via the Gemini API with Google News RSS, Claude Opus 5.5 (optional), Helius devnet RPC.

## Team

[Your name, school, role]
