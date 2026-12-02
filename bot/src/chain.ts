// Minimal hand-written client for the Fredict Anchor program (no IDL needed).
// Instruction data = 8-byte discriminator (sha256("global:<name>")) + Borsh-encoded args.
import { createHash } from "node:crypto";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";

export type Outcome = "yes" | "no" | "invalid";
export type MarketState = "open" | "proposed" | "disputed" | "resolved";

const OUTCOMES: Outcome[] = ["yes", "no", "invalid"];
const STATES: MarketState[] = ["open", "proposed", "disputed", "resolved"];

export interface Market {
  address: PublicKey;
  creator: PublicKey;
  chatId: bigint;
  marketId: bigint;
  question: string;
  closeTs: number;
  disputeWindow: number;
  voteWindow: number;
  bond: bigint;
  state: MarketState;
  yesTotal: bigint;
  noTotal: bigint;
  proposed: Outcome | null;
  proposer: PublicKey;
  proposalTs: number;
  disputer: PublicKey;
  voteEnd: number;
  votes: [number, number, number];
  finalOutcome: Outcome | null;
  bondWinner: PublicKey;
  bondPayout: bigint;
}

export interface Position {
  address: PublicKey;
  market: PublicKey;
  owner: PublicKey;
  yesAmount: bigint;
  noAmount: bigint;
  voted: boolean;
  claimed: boolean;
}

const sha = (s: string) => createHash("sha256").update(s).digest();
const ixDisc = (name: string) => sha(`global:${name}`).subarray(0, 8);
const MARKET_DISC = sha("account:Market").subarray(0, 8);
const POSITION_DISC = sha("account:Position").subarray(0, 8);

// ───────────── Borsh encoding helpers ─────────────
const i64 = (n: bigint | number) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(n));
  return b;
};
const u64 = (n: bigint | number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const str = (s: string) => {
  const bytes = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(bytes.length);
  return Buffer.concat([len, bytes]);
};
const outcomeByte = (o: Outcome) => Buffer.from([OUTCOMES.indexOf(o)]);

// ───────────── Decoding ─────────────
class Reader {
  constructor(private d: Buffer, public o = 0) {}
  pk() { const v = new PublicKey(this.d.subarray(this.o, this.o + 32)); this.o += 32; return v; }
  i64() { const v = this.d.readBigInt64LE(this.o); this.o += 8; return v; }
  u64() { const v = this.d.readBigUInt64LE(this.o); this.o += 8; return v; }
  u32() { const v = this.d.readUInt32LE(this.o); this.o += 4; return v; }
  u8() { return this.d[this.o++]; }
  str() { const n = this.u32(); const v = this.d.subarray(this.o, this.o + n).toString("utf8"); this.o += n; return v; }
  optOutcome(): Outcome | null { return this.u8() ? OUTCOMES[this.u8()] : null; }
}

export function decodeMarket(address: PublicKey, data: Buffer): Market {
  const r = new Reader(data, 8);
  return {
    address,
    creator: r.pk(),
    chatId: r.i64(),
    marketId: r.u64(),
    question: r.str(),
    closeTs: Number(r.i64()),
    disputeWindow: Number(r.i64()),
    voteWindow: Number(r.i64()),
    bond: r.u64(),
    state: STATES[r.u8()],
    yesTotal: r.u64(),
    noTotal: r.u64(),
    proposed: r.optOutcome(),
    proposer: r.pk(),
    proposalTs: Number(r.i64()),
    disputer: r.pk(),
    voteEnd: Number(r.i64()),
    votes: [r.u32(), r.u32(), r.u32()],
    finalOutcome: r.optOutcome(),
    bondWinner: r.pk(),
    bondPayout: r.u64(),
  };
}

export function decodePosition(address: PublicKey, data: Buffer): Position {
  const r = new Reader(data, 8);
  return {
    address,
    market: r.pk(),
    owner: r.pk(),
    yesAmount: r.u64(),
    noAmount: r.u64(),
    voted: r.u8() === 1,
    claimed: r.u8() === 1,
  };
}

// ───────────── Client ─────────────
export class FredictClient {
  constructor(public connection: Connection, public programId: PublicKey) {}

  marketPda(chatId: bigint | number, marketId: bigint | number) {
    return PublicKey.findProgramAddressSync([Buffer.from("market"), i64(chatId), u64(marketId)], this.programId)[0];
  }

  positionPda(market: PublicKey, user: PublicKey) {
    return PublicKey.findProgramAddressSync([Buffer.from("position"), market.toBuffer(), user.toBuffer()], this.programId)[0];
  }

  async getMarket(address: PublicKey): Promise<Market | null> {
    const info = await this.connection.getAccountInfo(address, "confirmed");
    return info ? decodeMarket(address, info.data) : null;
  }

  async getPosition(market: PublicKey, user: PublicKey): Promise<Position | null> {
    const address = this.positionPda(market, user);
    const info = await this.connection.getAccountInfo(address, "confirmed");
    return info ? decodePosition(address, info.data) : null;
  }

  /** All markets of a Telegram group. */
  async getMarketsForChat(chatId: bigint | number): Promise<Market[]> {
    const accounts = await this.connection.getProgramAccounts(this.programId, {
      commitment: "confirmed",
      filters: [
        { memcmp: { offset: 0, bytes: bs58.encode(MARKET_DISC) } },
        { memcmp: { offset: 8 + 32, bytes: bs58.encode(i64(chatId)) } },
      ],
    });
    return accounts.map((a) => decodeMarket(a.pubkey, a.account.data));
  }

  /** All positions on a market. */
  async getPositions(market: PublicKey): Promise<Position[]> {
    const accounts = await this.connection.getProgramAccounts(this.programId, {
      commitment: "confirmed",
      filters: [
        { memcmp: { offset: 0, bytes: bs58.encode(POSITION_DISC) } },
        { memcmp: { offset: 8, bytes: market.toBase58() } },
      ],
    });
    return accounts.map((a) => decodePosition(a.pubkey, a.account.data));
  }

  private ix(name: string, keys: [PublicKey, boolean, boolean][], args: Buffer[] = []) {
    return new TransactionInstruction({
      programId: this.programId,
      keys: keys.map(([pubkey, isSigner, isWritable]) => ({ pubkey, isSigner, isWritable })),
      data: Buffer.concat([ixDisc(name), ...args]),
    });
  }

  private async send(signer: Keypair, ...ixs: TransactionInstruction[]) {
    const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5_000 }), ...ixs);
    return sendAndConfirmTransaction(this.connection, tx, [signer], { commitment: "confirmed" });
  }

  async createMarket(creator: Keypair, p: {
    chatId: bigint | number; marketId: bigint | number; question: string;
    closeTs: number; disputeWindow: number; voteWindow: number; bond: bigint;
  }) {
    const market = this.marketPda(p.chatId, p.marketId);
    const sig = await this.send(creator, this.ix("create_market",
      [[market, false, true], [creator.publicKey, true, true], [SystemProgram.programId, false, false]],
      [i64(p.chatId), u64(p.marketId), str(p.question), i64(p.closeTs), i64(p.disputeWindow), i64(p.voteWindow), u64(p.bond)]));
    return { market, sig };
  }

  /** Opens the position if needed and bets, in one transaction. */
  async placeBet(user: Keypair, market: PublicKey, side: "yes" | "no", lamports: bigint) {
    const position = this.positionPda(market, user.publicKey);
    const ixs: TransactionInstruction[] = [];
    if (!(await this.connection.getAccountInfo(position, "confirmed"))) {
      ixs.push(this.ix("open_position",
        [[market, false, false], [position, false, true], [user.publicKey, true, true], [SystemProgram.programId, false, false]]));
    }
    ixs.push(this.ix("place_bet",
      [[market, false, true], [position, false, true], [user.publicKey, true, true], [SystemProgram.programId, false, false]],
      [outcomeByte(side), u64(lamports)]));
    return this.send(user, ...ixs);
  }

  propose(proposer: Keypair, market: PublicKey, outcome: Outcome) {
    return this.send(proposer, this.ix("propose",
      [[market, false, true], [proposer.publicKey, true, true], [SystemProgram.programId, false, false]],
      [outcomeByte(outcome)]));
  }

  dispute(disputer: Keypair, market: PublicKey) {
    return this.send(disputer, this.ix("dispute",
      [[market, false, true], [this.positionPda(market, disputer.publicKey), false, false],
       [disputer.publicKey, true, true], [SystemProgram.programId, false, false]]));
  }

  vote(user: Keypair, market: PublicKey, outcome: Outcome) {
    return this.send(user, this.ix("vote",
      [[market, false, true], [this.positionPda(market, user.publicKey), false, true], [user.publicKey, true, false]],
      [outcomeByte(outcome)]));
  }

  finalize(payer: Keypair, market: PublicKey) {
    return this.send(payer, this.ix("finalize", [[market, false, true]]));
  }

  claim(user: Keypair, market: PublicKey) {
    return this.send(user, this.ix("claim",
      [[market, false, true], [this.positionPda(market, user.publicKey), false, true], [user.publicKey, true, true]]));
  }

  claimBond(user: Keypair, market: PublicKey) {
    return this.send(user, this.ix("claim_bond", [[market, false, true], [user.publicKey, true, true]]));
  }
}

/** Amount a position receives at claim time, mirroring the program's math. */
export function payoutOf(m: Market, p: Position): bigint {
  const pool = m.yesTotal + m.noTotal;
  switch (m.finalOutcome) {
    case "invalid": return p.yesAmount + p.noAmount;
    case "yes": return m.yesTotal === 0n ? 0n : (p.yesAmount * pool) / m.yesTotal;
    case "no": return m.noTotal === 0n ? 0n : (p.noAmount * pool) / m.noTotal;
    default: return 0n;
  }
}

/** Extracts the program's custom error message from a failed transaction, if any. */
export function programErrorMessage(err: unknown): string {
  const text = String((err as any)?.message ?? err);
  const logs: string[] = (err as any)?.logs ?? (err as any)?.transactionLogs ?? [];
  const anchorLine = logs.find((l) => l.includes("Error Message:"));
  if (anchorLine) return anchorLine.split("Error Message:")[1].trim().replace(/\.$/, "");
  if (text.includes("insufficient lamports") || text.includes("insufficient funds")) return "Not enough SOL in your wallet";
  return text.length > 160 ? text.slice(0, 160) + "…" : text;
}
