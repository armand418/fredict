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
```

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
