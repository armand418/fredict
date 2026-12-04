<p align="center"><img src="assets/logo-512.png" alt="Fredict" width="160"></p>

<h1 align="center">Fredict</h1>

<p align="center"><b>Bet on anything with your friends, right in your Telegram group.<br>An AI oracle settles it, the group keeps the last word, Solana holds the money.</b></p>

<p align="center">
  <a href="https://t.me/Fredictbot">Try @Fredictbot</a> ·
  <a href="https://explorer.solana.com/address/5VLbXee1gYpiN8QFrUVwB74873hnwLAxh4omagZSXafE?cluster=devnet">Program on devnet</a> ·
  <a href="#how-a-market-is-settled">How it settles</a> ·
  <a href="#run-it-yourself">Run it</a>
</p>

---

## The problem: prediction markets only cover the head of the curve

Polymarket will list the US election. It will never list *"Will Lucas pass his semester?"*,
*"Will Tom be late tonight?"* or *"Will our team ship before Friday?"*. Yet those are the bets
people actually make with each other, every day, in group chats.

They're missing for one reason: **settling a market is expensive**. Someone trusted has to decide
what happened (a team of moderators, or an optimistic oracle like UMA with token-holder votes and
days of delay). That cost only makes sense for questions millions of people bet on, so the long
tail of small, personal, local questions has no market at all.

## Fredict: settlement that costs (almost) nothing

Fredict makes a market cheap enough to exist for 5 friends and one question:

- **Anyone creates a market in one line** in their Telegram group: `/new Will Lucas pass his semester? | 3d`
- **Everyone bets in one tap.** The bot gives each player a wallet and a little test SOL, so there is nothing to install.
- **An AI oracle settles it**: it searches the news for public questions, and for private ones it
  **asks the group for proof** (photos, screenshots) and judges it.
- **Nobody has to trust the AI.** Every proposal, AI or human, is backed by a bond and can be disputed;
  a dispute goes to a vote of the bettors, one person one vote, and the loser forfeits their bond.
- **Solana holds the money**: bets sit in a program escrow, payouts are computed and paid on-chain.

It's an optimistic oracle where the first proposer is an AI and the jury is the group itself,
which brings the cost of settling a market from "a team of moderators" to "a few seconds of a free model".

## How a market is settled

```mermaid
flowchart TD
    A[Betting closes] --> B{AI oracle<br/>searches the news}
    B -- confident --> P[AI proposes YES / NO / INVALID<br/>on-chain, with a bond]
    B -- private or unknown --> C[📸 Proof time<br/>the group replies with photos, screenshots, text]
    C --> D{AI judges<br/>the evidence}
    D -- convincing --> P
    D -- not enough --> E[The creator proposes,<br/>with a bond]
    E --> W
    P --> W{Dispute window}
    W -- nobody disputes --> F[Finalized: winners paid automatically]
    W -- a bettor disputes<br/>with a bond --> V[Bettors vote<br/>one person, one vote]
    V --> F
```

- **Public questions** (*"Did Bitcoin trade above $50k on Dec 1?"*): the AI writes search queries,
  the bot reads Google News, and the AI judges only those articles and cites them. It answers
  "unknown" rather than guess.
- **Private questions** (*"Will Tom be late tonight?"*): the bot posts *"📸 Proof time!"* and the
  group replies with evidence. The AI is told that anyone may be lying, so it weighs a screenshot
  over a bare claim, and contradicting claims without proof come out as "unknown". Tested on a screenshot
  of Tom saying he's 40 minutes late versus Tom claiming it's fake: **YES, 90%** (*"Léa's screenshot
  shows Tom admitting he is 40 minutes late, which outweighs Tom's bare claim"*).
- **Incentives**: proposing and disputing both cost a bond; whoever the final outcome proves
  right takes both. A wrong AI call costs the bot's treasury its bond, a lying friend loses theirs.

## What it looks like in a group

```
📊 Will Lucas pass his semester?

✅ YES ▓▓▓▓▓▓▓▓░░ 75% · pays ×1.33
❌ NO  ▓▓▓░░░░░░░ 25% · pays ×4.00
💰 Pool 0.4 SOL (YES 0.3 SOL · NO 0.1 SOL) · 👥 4 bettors
⏳ Closes in 2d 23h

[YES 0.01] [YES 0.05] [YES 0.1]
[NO 0.01]  [NO 0.05]  [NO 0.1]
```

| Feature | |
|---|---|
| **One-line markets** | `/new question \| duration`. The AI checks the wording right after: a vague question (*"Will BTC pump?"*) gets a settleable rewording (*"Will BTC rise at least 5% by Dec 31, 2026?"*) the creator can swap in with one tap. |
| **Live odds** | Each card shows the crowd's implied probability and what 1 SOL pays on each side. |
| **Closing reminder** | Before betting closes, the bot posts the odds to pull in last-minute bets. |
| **AI oracle + proof mode** | See above. |
| **Disputes and votes** | Buttons in the chat; the program enforces bonds, windows and one vote per bettor. |
| **Automatic payouts** | The bot finalizes and claims for everyone, then posts who won what. |
| **`/leaderboard`** | Profit and win rate of every bettor in the group, and the sharpest predictor. |
| **`/withdraw`** | Send your SOL to your own wallet (Phantom on devnet). |

## Architecture

```
Telegram group ──► Fredict bot (TypeScript, grammY)
                     ├─ per-user devnet wallets, signs for one-tap bets
                     ├─ scheduler: reminders, close, oracle, evidence, finalize, payouts
                     └─ AI oracle ── Gemma 4 + Google News (free)  │  Claude Opus 5.5 + web search (paid)
                             │
                             ▼
                  Fredict program (Anchor, Solana devnet)
                     market + position PDAs, escrow, bonds, dispute window, vote, parimutuel payouts
```

- `program/src/lib.rs`: the Solana program. Funds never sit in the bot: bets, bonds and payouts are
  lamport transfers in and out of each market's PDA.
- `bot/`: the Telegram bot. It talks to the program with a hand-written client (Anchor
  discriminators + Borsh), so it needs no IDL tooling.

## From hackathon to mainnet

What's devnet-only today, and how it changes for real money:

- **Wallets**: the bot holds each player's devnet key to make betting one tap. On mainnet this
  becomes non-custodial: a Telegram Mini App with an embedded wallet (or Phantom), where the
  user signs each bet. `/withdraw` already lets players take their funds out.
- **Currency**: bets in USDC instead of SOL, so odds and payouts read in dollars.
- **Business model**: a 1-2% fee on winning payouts, shared with the market creator to reward
  people who start the markets their group bets on.
- **Oracle**: a paid model with real web search (Claude, already supported) and an on-chain record
  of the oracle's track record, so groups can see how often it was disputed and overturned.
- **Distribution**: markets are born where people already talk. Every market card is an
  invitation, and every friend who bets gets onboarded in one tap.

---

## Run it yourself

Requirements: Node.js 20.6+.

1. Create a bot with [@BotFather](https://t.me/BotFather) (`/newbot`) and copy its token.
   In BotFather, `/setjoingroups` → Enable, so the bot can be added to groups.
2. ```bash
   cd bot
   npm install
   cp .env.example .env      # then paste BOT_TOKEN (and a free GEMINI_API_KEY for the oracle)
   npm run treasury          # creates the treasury wallet and prints its address
   ```
3. Send ~5 devnet SOL to the treasury address with https://faucet.solana.com
   (it gives 0.3 SOL to each new player and posts the oracle's bonds).
4. `npm start`, add the bot to a Telegram group, and type `/new Will it rain tomorrow? | 10m`.

Useful scripts: `npm run smoke` checks the Solana client end to end on devnet (no Telegram),
`npm run oracle -- "question"` asks the oracle without touching the chain.
To host the bot on a Linux VM, see [deploy/README.md](deploy/README.md).

### Oracle providers

- **Free** (`GEMINI_API_KEY` from [AI Studio](https://aistudio.google.com/apikey)): web search
  isn't part of Google's free tier, so the bot does the research itself. Gemma 4 writes search
  queries, the bot reads the matching headlines from Google News' public RSS feed, and Gemma
  judges only those articles. Gemma also reads the photos sent in proof mode. Free-tier models are
  slow and often busy, so a resolution can take 1-3 minutes.
- **Paid** (`ANTHROPIC_API_KEY`, used when no Gemini key is set): Claude Opus 5.5 with its own
  web search, more accurate on niche questions.

Settings in `bot/.env`: `AI_MIN_CONFIDENCE` (default 0.8) is the confidence below which the AI hands
over; `EVIDENCE_WINDOW`, `DISPUTE_WINDOW` and `VOTE_WINDOW` (seconds) set the length of each phase,
and short values are handy for demos.

### Bot wallets

The bot creates one devnet wallet per Telegram user and signs for them, so betting is one tap
(like Jupiter's Telegram bot). Bets still go into the program's escrow, not to the bot. Keys are
stored in `bot/data/store.json`: devnet only, never real funds. Free top-ups stop after a
withdrawal, so the treasury can't be farmed.

## The Solana program

Deploy and test it from the browser with Solana Playground:

1. Open https://beta.solpg.io/github/https://github.com/armand418/fredict/tree/main/program
   and click **Import** (this loads both `src/lib.rs` and the tests).
2. **Wallet**: click "Not connected" at the bottom left → create the Playground wallet.
   Check at the bottom that the network is **devnet**.
3. **Test SOL**: get about **5 SOL** on https://faucet.solana.com with the Playground wallet
   address (the `solana airdrop` command is disabled on devnet). Deployment needs ~2-3 SOL
   temporarily, each test run uses ~1 SOL.
4. **Build**, then **Deploy**. Playground fills in the program ID (`declare_id!`) automatically.
   On the public devnet RPC, deployment can take ~10 minutes because of rate limits.
5. **Test** (next to "Client"). Both scenarios take 2 to 3 minutes: they actually wait for
   the close times. Playground's test sandbox has no `setTimeout` and rejects the word
   "w-i-n-d-o-w", and the public RPC can return stale data, so the tests poll and retry.

The tests cover an undisputed market (YES wins, payouts checked) and a disputed
one (the vote overturns the proposal, double votes are rejected, the wrong proposer can't take
the bonds). All passing on devnet.

| Instruction | Who | When |
|---|---|---|
| `create_market` | anyone | creates a market for a group (`chat_id`) |
| `open_position` + `place_bet` | bettor | before the close time (sent together by the bot) |
| `propose` | AI oracle / creator | after the close time, with a bond |
| `dispute` | a bettor | during the dispute window, same bond |
| `vote` | each bettor, once | during the vote (one person = one vote) |
| `finalize` | anyone (the bot) | when the dispute window or the vote ends |
| `claim` | bettor | collects winnings (or a refund) |
| `claim_bond` | whoever was right | collects the bonds |

Rules:
- Parimutuel, no fees: payout = winning stake × total pool ÷ winning side total.
- Vote: the majority wins; on a tie or with no votes, the proposal stands.
  Whoever was right (proposer or disputer) takes both bonds.
- "Invalid" outcome (ambiguous question) or nobody on the winning side: everyone is refunded.
- Market address: PDA `["market", chat_id (i64 LE), market_id (u64 LE)]`.
  Position address: PDA `["position", market, user]`.

Known limitation: anyone can make the first proposal after the close time; a wrong proposal is
corrected through the dispute and the vote, and costs its author the bond.
