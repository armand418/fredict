<p align="center"><img src="assets/logo-512.png" alt="Fredict" width="160"></p>

# Fredict — predict with your friends

Private prediction markets for Telegram groups, on Solana (devnet, bets in test SOL).
The group creates its own questions, everyone bets YES or NO, and the outcome is proposed
(by the AI or the creator) and can then be disputed: in case of a dispute, the bettors vote.
Funds stay in the Solana program, never in the bot.

**Devnet program:** [`5VLbXee1gYpiN8QFrUVwB74873hnwLAxh4omagZSXafE`](https://explorer.solana.com/address/5VLbXee1gYpiN8QFrUVwB74873hnwLAxh4omagZSXafE?cluster=devnet)
— end-to-end tests passing on devnet (3/3).

## Structure

```
fredict/
  program/
    src/lib.rs              ← the Solana program (Anchor)
    tests/fredict.test.ts   ← end-to-end test (2 scenarios)
  bot/                      ← the Telegram bot (TypeScript, grammY)
```

## Run the Telegram bot

Requirements: Node.js 20.6+.

1. Create a bot with [@BotFather](https://t.me/BotFather) (`/newbot`) and copy its token.
   In BotFather, `/setjoingroups` → Enable, so the bot can be added to groups.
2. ```bash
   cd bot
   npm install
   cp .env.example .env      # then paste BOT_TOKEN in .env
   npm run treasury          # creates the treasury wallet and prints its address
   ```
3. Send ~5 devnet SOL to the treasury address with https://faucet.solana.com
   (it gives 0.3 SOL to each new player and pays for `finalize`).
4. `npm start`, add the bot to a Telegram group, and type `/new Will it rain tomorrow? | 10m`.

`npm run smoke` checks the bot's Solana client end to end on devnet (no Telegram needed).

### How the bot works

- **Wallets**: the bot creates one devnet wallet per Telegram user and signs for them, so
  betting is one tap (like Jupiter's Telegram bot). Bets still go into the Fredict program's
  escrow, not to the bot. Keys are stored in `bot/data/store.json`: devnet only, never real funds.
- **AI oracle** 🔮: when betting closes, an AI looks up what happened and the bot proposes
  that outcome on-chain from the treasury, with its bond,
  its reasoning and its sources. The AI is never the final judge: its proposal goes through the
  same dispute window as a human one, so a wrong call can be overturned by the group's vote
  (and the AI loses its bond). If the question is private ("Will Tom be late tonight?") or the
  AI is not confident enough (`AI_MIN_CONFIDENCE`, default 0.8), it hands over to the creator.
  - **Free mode** (`GEMINI_API_KEY` from [AI Studio](https://aistudio.google.com/apikey)):
    web search isn't part of Google's free tier, so the bot does the research itself. Gemma 4
    writes search queries, the bot reads the matching headlines from Google News' public RSS
    feed, and Gemma judges only those articles, citing them. It answers "unknown" rather than
    guess. Free-tier models are slow and often busy, so a resolution can take 1-3 minutes.
  - **Paid mode** (`ANTHROPIC_API_KEY`, used when no Gemini key is set): Claude Opus 5.5 with
    its own web search, more accurate on niche questions.

  `npm run oracle -- "question"` tests the oracle alone, without touching the chain.
- **Lifecycle**: otherwise the bot asks the market creator for the outcome
  (with a bond). Bettors get a *Dispute* button; a dispute opens a vote (one person = one vote).
  When the window or the vote ends, the bot finalizes the market and claims for everyone,
  then posts the payouts in the group.
- **Odds on every card**: each market card shows the crowd's implied probability (share of the
  pool on each side) and what 1 SOL pays back on each side (×pool / side), updated on every bet.
- **Clearer questions**: right after `/new`, the AI checks the wording. If the question is vague
  ("Will BTC pump?"), it suggests a settleable one ("Will BTC rise at least 5% by Dec 31, 2026?")
  that the creator can swap in with one tap while nobody has bet yet.
- **Closing reminder**: 10 minutes before betting closes (or a quarter of the market's life for
  short markets), the bot posts the current odds to pull in last-minute bets.
- **`/leaderboard`**: ranks the group's bettors by profit over resolved markets, with win rates.
- **`/withdraw <address> [amount]`**: sends a player's SOL from their bot wallet to their own
  wallet (e.g. Phantom on devnet), so the bot never has the last word on anyone's funds.
  Free top-ups stop after a withdrawal, so the treasury can't be farmed.

## Deploy with Solana Playground

1. Open https://beta.solpg.io/github/https://github.com/armand418/fredict/tree/main/program
   and click **Import** (this loads both `src/lib.rs` and the tests).
3. **Wallet**: click "Not connected" at the bottom left → create the Playground wallet.
   Check at the bottom that the network is **devnet**.
4. **Test SOL**: get about **5 SOL** on https://faucet.solana.com with the Playground wallet
   address (the `solana airdrop` command is disabled on devnet). Deployment needs ~2-3 SOL
   temporarily, each test run uses ~1 SOL.
5. **Build**, then **Deploy**. Playground fills in the program ID (`declare_id!`) automatically.
   On the public devnet RPC, deployment can take ~10 minutes because of rate limits.
6. **Test** (next to "Client"). Both scenarios take 2 to 3 minutes: they actually wait for
   the close times. Playground's test sandbox has no `setTimeout` and rejects the word
   "w-i-n-d-o-w", and the public RPC can return stale data, so the tests poll and retry.

## How the program works

| Instruction | Who | When |
|---|---|---|
| `create_market` | anyone | creates a market for a group (`chat_id`) |
| `open_position` + `place_bet` | bettor | before the close time (sent together by the bot) |
| `propose` | AI agent / creator | after the close time, with a bond |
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

Known limitation (acceptable for the demo): anyone can make the first proposal after the
close time; a wrong proposal is corrected through the dispute and the vote.
