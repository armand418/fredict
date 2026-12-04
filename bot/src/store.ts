// Tiny JSON-file store. Good enough for a hackathon bot on devnet.
// ⚠️ It holds the users' devnet secret keys in clear text: never use real funds with it.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

export interface UserRecord {
  name: string;
  secretKey: string; // base58
  publicKey: string;
  fundedAt?: number; // ms timestamp of the last treasury top-up
  /** Set once the user withdraws to their own wallet: no more free top-ups after that. */
  withdrewAt?: number;
}

/** A piece of proof a group member sent for a private question. */
export interface Evidence {
  userId: number;
  name: string;
  text?: string;
  photoFileId?: string;
  at: number; // unix seconds
}

export interface MarketRecord {
  chatId: number;
  cardMessageId?: number;
  creatorUserId: number;
  /** Unix seconds; used to time the "closing soon" reminder. */
  createdAt?: number;
  reminded?: boolean;
  /** A clearer wording proposed by the AI, until the creator uses it or someone bets. */
  suggestion?: string;
  /** Evidence mode: the message people reply to with proof, and until when (unix seconds). */
  evidenceMessageId?: number;
  evidenceUntil?: number;
  evidence?: Evidence[];
  evidenceJudged?: boolean;
  closedNotified?: boolean;
  proposalAnnounced?: boolean;
  disputeAnnounced?: boolean;
  /** Set when the AI oracle proposed the outcome. */
  oracleProposed?: boolean;
  settled?: boolean;
}

interface Data {
  users: Record<string, UserRecord>;
  chats: Record<string, { nextMarketId: number }>;
  markets: Record<string, MarketRecord>;
}

const file = join(config.dataDir, "store.json");

function load(): Data {
  if (!existsSync(file)) return { users: {}, chats: {}, markets: {} };
  return JSON.parse(readFileSync(file, "utf8"));
}

export const db = load();

export function save() {
  mkdirSync(config.dataDir, { recursive: true });
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(db, null, 2));
  renameSync(tmp, file);
}

export function nextMarketId(chatId: number): number {
  const chat = (db.chats[chatId] ??= { nextMarketId: 1 });
  const id = chat.nextMarketId++;
  save();
  return id;
}

export function userByPublicKey(pk: string): [number, UserRecord] | undefined {
  for (const [id, u] of Object.entries(db.users)) if (u.publicKey === pk) return [Number(id), u];
  return undefined;
}
