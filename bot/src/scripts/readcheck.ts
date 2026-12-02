// Read-only check: decodes the markets created by the Playground tests (no SOL needed).
import { Connection } from "@solana/web3.js";
import { config } from "../config.js";
import { FredictClient, payoutOf } from "../chain.js";

const client = new FredictClient(new Connection(config.rpcUrl, "confirmed"), config.programId);
const markets = await client.getMarketsForChat(-1001234567890);
console.log(`${markets.length} markets for the Playground test chat`);
for (const m of markets) {
  const ps = await client.getPositions(m.address);
  console.log(
    m.address.toBase58().slice(0, 6), JSON.stringify(m.question), m.state,
    "yes", m.yesTotal, "no", m.noTotal, "final", m.finalOutcome, "votes", m.votes,
    "pda ok", client.marketPda(m.chatId, m.marketId).equals(m.address),
    "| positions", ps.map((p) => `${p.owner.toBase58().slice(0, 4)} ${p.yesAmount}/${p.noAmount}${p.claimed ? " claimed" : ""} payout ${payoutOf(m, p)}`).join(", "),
  );
}
