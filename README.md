# Fredict — predict with your friends

Private prediction markets for Telegram groups, on Solana (devnet, bets in test SOL).
The group creates its own questions, everyone bets YES or NO, and the outcome is proposed
(by the AI or the creator) and can then be disputed: in case of a dispute, the bettors vote.
Funds stay in the Solana program, never in the bot.

## Structure

```
fredict/
  program/
    src/lib.rs              ← the Solana program (Anchor)
    tests/fredict.test.ts   ← end-to-end test (2 scenarios)
```

## Deploy with Solana Playground

1. Open https://beta.solpg.io and create an **Anchor (Rust)** project named `fredict`.
2. Replace the content of `src/lib.rs` with `program/src/lib.rs`.
3. **Wallet**: click "Not connected" at the bottom left → create the Playground wallet.
   Check at the bottom that the network is **devnet**.
4. **Test SOL**: you need about **5 SOL** (deployment uses 2 to 3, the tests about 1).
   - In the Playground terminal: `solana airdrop 2` (repeat it, it is rate-limited), or
   - on https://faucet.solana.com with the Playground wallet address.
5. **Build & Deploy** tab → **Build**, then **Deploy**.
   Playground fills in the program ID (`declare_id!`) automatically.
6. **Tests**: in the file explorer, replace the file in the `tests/` folder with
   `program/tests/fredict.test.ts`, then click **Test** (or type `test` in the terminal).
   Both scenarios take 2 to 3 minutes: they actually wait for the close times.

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
