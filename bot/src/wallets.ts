// Bot-managed devnet wallets: one keypair per Telegram user, plus a treasury that
// tops up new users and pays for housekeeping transactions (finalize).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { config, toLamports } from "./config.js";
import { db, save } from "./store.js";

const treasuryFile = join(config.dataDir, "treasury.json");

/** Loads the treasury keypair (Solana CLI JSON format), creating it on first run. */
export function loadTreasury(): Keypair {
  if (existsSync(treasuryFile)) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(treasuryFile, "utf8"))));
  }
  mkdirSync(config.dataDir, { recursive: true });
  const kp = Keypair.generate();
  writeFileSync(treasuryFile, JSON.stringify(Array.from(kp.secretKey)));
  return kp;
}

export function getWallet(userId: number, name: string): Keypair {
  const existing = db.users[userId];
  if (existing) {
    if (existing.name !== name) { existing.name = name; save(); }
    return Keypair.fromSecretKey(bs58.decode(existing.secretKey));
  }
  const kp = Keypair.generate();
  db.users[userId] = { name, secretKey: bs58.encode(kp.secretKey), publicKey: kp.publicKey.toBase58() };
  save();
  return kp;
}

export function walletOf(pk: PublicKey): Keypair | undefined {
  for (const u of Object.values(db.users)) {
    if (u.publicKey === pk.toBase58()) return Keypair.fromSecretKey(bs58.decode(u.secretKey));
  }
  return undefined;
}

const MIN_BALANCE = toLamports(0.02);
const TOP_UP_COOLDOWN_MS = 60 * 60 * 1000;

/**
 * Sends `welcomeSol` from the treasury if the user is (almost) empty and was not
 * topped up in the last hour. Returns the amount sent in SOL, or 0.
 */
export async function ensureFunded(connection: Connection, treasury: Keypair, userId: number): Promise<number> {
  const u = db.users[userId];
  if (!u || u.withdrewAt) return 0;
  const balance = BigInt(await connection.getBalance(new PublicKey(u.publicKey), "confirmed"));
  if (balance >= MIN_BALANCE) return 0;
  if (u.fundedAt && Date.now() - u.fundedAt < TOP_UP_COOLDOWN_MS) return 0;

  const tx = new Transaction().add(SystemProgram.transfer({
    fromPubkey: treasury.publicKey,
    toPubkey: new PublicKey(u.publicKey),
    lamports: toLamports(config.welcomeSol),
  }));
  await sendAndConfirmTransaction(connection, tx, [treasury], { commitment: "confirmed" });
  u.fundedAt = Date.now();
  save();
  return config.welcomeSol;
}

const TRANSFER_FEE = 5000n; // lamports, one signature

/**
 * Sends SOL from a user's bot wallet to an address of their choice (e.g. Phantom on devnet).
 * `amount` in lamports; omit it to send everything. Returns the amount sent and the signature.
 */
export async function withdraw(connection: Connection, from: Keypair, to: PublicKey, amount?: bigint) {
  const balance = BigInt(await connection.getBalance(from.publicKey, "confirmed"));
  const max = balance - TRANSFER_FEE;
  if (max <= 0n) throw new Error("Your wallet is empty");
  const lamports = amount ?? max;
  if (lamports <= 0n) throw new Error("The amount must be positive");
  if (lamports > max) throw new Error("Not enough SOL in your wallet for that amount (plus the network fee)");
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports }));
  const signature = await sendAndConfirmTransaction(connection, tx, [from], { commitment: "confirmed" });
  return { lamports, signature };
}
