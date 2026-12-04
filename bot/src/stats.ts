// Group leaderboard, computed from the on-chain markets and positions of a chat.
import { PublicKey } from "@solana/web3.js";
import { payoutOf, type FredictClient } from "./chain.js";
import { db, userByPublicKey } from "./store.js";

export interface PlayerStats {
  owner: string; // wallet address
  name: string;
  userId?: number;
  played: number; // resolved markets with a position
  won: number; // markets where the payout beat the stake
  staked: bigint;
  profit: bigint; // payout - staked, over resolved markets
}

export async function leaderboard(client: FredictClient, chatId: number): Promise<{ players: PlayerStats[]; markets: number }> {
  const addresses = Object.entries(db.markets)
    .filter(([, r]) => r.chatId === chatId)
    .map(([a]) => new PublicKey(a));

  const players = new Map<string, PlayerStats>();
  let markets = 0;
  for (const address of addresses) {
    const m = await client.getMarket(address);
    if (!m || m.state !== "resolved") continue;
    markets++;
    for (const p of await client.getPositions(address)) {
      const staked = p.yesAmount + p.noAmount;
      if (staked === 0n) continue;
      const key = p.owner.toBase58();
      let s = players.get(key);
      if (!s) {
        const user = userByPublicKey(key);
        s = { owner: key, name: user?.[1].name ?? `${key.slice(0, 4)}…${key.slice(-4)}`, userId: user?.[0], played: 0, won: 0, staked: 0n, profit: 0n };
        players.set(key, s);
      }
      const payout = payoutOf(m, p);
      s.played++;
      if (payout > staked) s.won++;
      s.staked += staked;
      s.profit += payout - staked;
    }
  }
  const ranked = [...players.values()].sort((a, b) => (b.profit > a.profit ? 1 : b.profit < a.profit ? -1 : b.won - a.won));
  return { players: ranked, markets };
}
