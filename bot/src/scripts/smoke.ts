// End-to-end check of the bot's Solana client against devnet, without Telegram:
// create → bet → propose → finalize → claim. Needs a funded treasury (~0.5 SOL).
import { Connection, Keypair, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { config, toLamports } from "../config.js";
import { FredictClient, type Market } from "../chain.js";
import { sol } from "../format.js";
import { loadTreasury } from "../wallets.js";

const connection = new Connection(config.rpcUrl, "confirmed");
const client = new FredictClient(connection, config.programId);
const treasury = loadTreasury();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);

async function until(label: string, check: () => Promise<boolean>, tries = 30) {
  for (let i = 0; i < tries; i++) {
    if (await check()) return;
    await sleep(2000);
  }
  throw new Error(`timed out waiting for: ${label}`);
}
const market = async (a: Market["address"]) => (await client.getMarket(a))!;

const alice = Keypair.generate();
const bob = Keypair.generate();
const tx = new Transaction().add(
  SystemProgram.transfer({ fromPubkey: treasury.publicKey, toPubkey: alice.publicKey, lamports: toLamports(0.1) }),
  SystemProgram.transfer({ fromPubkey: treasury.publicKey, toPubkey: bob.publicKey, lamports: toLamports(0.1) }),
);
await sendAndConfirmTransaction(connection, tx, [treasury], { commitment: "confirmed" });
console.log("funded Alice and Bob");

const { market: address } = await client.createMarket(alice, {
  chatId: -42, marketId: Date.now(), question: "Smoke test: does the bot client work?",
  closeTs: now() + 25, disputeWindow: 10, voteWindow: 10, bond: toLamports(0.01),
});
console.log("market", address.toBase58());

await client.placeBet(alice, address, "yes", toLamports(0.03));
await client.placeBet(bob, address, "no", toLamports(0.02));
await until("both bets visible", async () => (await market(address)).noTotal === toLamports(0.02) && (await market(address)).yesTotal === toLamports(0.03));
console.log("bets placed: 0.03 YES / 0.02 NO");

const m0 = await market(address);
await until("close time", async () => now() > m0.closeTs + 2, 40);
await client.propose(alice, address, "yes");
await until("proposal recorded", async () => (await market(address)).state === "proposed");
const m1 = await market(address);
await until("dispute window over", async () => now() > m1.proposalTs + m1.disputeWindow + 2, 40);

await client.finalize(treasury, address);
await until("resolved", async () => (await market(address)).state === "resolved");
const m2 = await market(address);
console.log("resolved:", m2.finalOutcome);

const before = BigInt(await connection.getBalance(alice.publicKey, "confirmed"));
await client.claim(alice, address);
await client.claimBond(alice, address);
await until("Alice paid", async () => BigInt(await connection.getBalance(alice.publicKey, "confirmed")) > before + toLamports(0.05));
console.log("Alice received", sol(BigInt(await connection.getBalance(alice.publicKey, "confirmed")) - before), "(expected ≈ 0.06 SOL: pool 0.05 + bond 0.01)");
console.log("✅ smoke test passed");
