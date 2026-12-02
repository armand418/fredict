// Prints the treasury address and balance (creates the treasury keypair on first run).
// Fund it with devnet SOL at https://faucet.solana.com
import { Connection } from "@solana/web3.js";
import { config } from "../config.js";
import { sol } from "../format.js";
import { loadTreasury } from "../wallets.js";

const treasury = loadTreasury();
const balance = await new Connection(config.rpcUrl, "confirmed").getBalance(treasury.publicKey);
console.log(`Treasury: ${treasury.publicKey.toBase58()}`);
console.log(`Balance:  ${sol(balance)} (${config.rpcUrl.replace(/api-key=[^&]+/, "api-key=***")})`);
if (balance < 1e9) console.log("Send it devnet SOL from https://faucet.solana.com (5 SOL recommended).");
