import { PublicKey } from "@solana/web3.js";

const num = (name: string, fallback: number) => {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${v}"`);
  return n;
};

export const config = {
  botToken: process.env.BOT_TOKEN ?? "",
  rpcUrl: process.env.RPC_URL || "https://api.devnet.solana.com",
  programId: new PublicKey(process.env.PROGRAM_ID || "5VLbXee1gYpiN8QFrUVwB74873hnwLAxh4omagZSXafE"),
  dataDir: process.env.DATA_DIR || "data",
  /** Seconds bettors have to dispute a proposed outcome. */
  disputeWindow: num("DISPUTE_WINDOW", 600),
  /** Seconds the vote lasts once a proposal is disputed. */
  voteWindow: num("VOTE_WINDOW", 900),
  /** Bond posted to propose or dispute an outcome, in SOL. */
  bondSol: num("BOND_SOL", 0.01),
  /** Devnet SOL sent from the treasury to each new user. */
  welcomeSol: num("WELCOME_SOL", 0.3),
  /** Bet buttons shown on each market, in SOL. */
  betAmounts: (process.env.BET_AMOUNTS || "0.01,0.05,0.1").split(",").map(Number),
  /** How often the scheduler checks markets, in seconds. */
  tickSeconds: num("TICK_SECONDS", 15),
  explorerCluster: process.env.EXPLORER_CLUSTER || "devnet",
  /** Let an AI propose outcomes when betting closes (needs GEMINI_API_KEY or ANTHROPIC_API_KEY). */
  aiOracle: process.env.AI_ORACLE !== "false",
  /** "gemini" (free tier) or "claude". Defaults to whichever key is set, Gemini first. */
  aiProvider: (process.env.AI_PROVIDER || (process.env.GEMINI_API_KEY ? "gemini" : process.env.ANTHROPIC_API_KEY ? "claude" : "")) as
    | "gemini"
    | "claude"
    | "",
  /** Model override; defaults to gemini-2.5-flash or claude-opus-5-5. */
  aiModel: process.env.AI_MODEL || "",
  /** Below this confidence the oracle hands the decision back to the market creator. */
  aiMinConfidence: num("AI_MIN_CONFIDENCE", 0.8),
  /** Seconds the group has to send proof when the oracle can't find the answer online. */
  evidenceWindow: num("EVIDENCE_WINDOW", 600),
};

export const LAMPORTS_PER_SOL = 1_000_000_000;
export const toLamports = (sol: number) => BigInt(Math.round(sol * LAMPORTS_PER_SOL));
