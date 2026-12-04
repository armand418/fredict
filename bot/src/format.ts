// Message texts and inline keyboards (Telegram HTML parse mode).
import { InlineKeyboard } from "grammy";
import { config, LAMPORTS_PER_SOL } from "./config.js";
import type { Market, Outcome } from "./chain.js";

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const mention = (userId: number, name: string) => `<a href="tg://user?id=${userId}">${esc(name)}</a>`;

export const sol =(lamports: bigint | number) => {
  const v = Number(lamports) / LAMPORTS_PER_SOL;
  return `${v.toLocaleString("en-US", { maximumFractionDigits: 4 })} SOL`;
};

export const OUTCOME_LABEL: Record<Outcome, string> = { yes: "✅ YES", no: "❌ NO", invalid: "🚫 INVALID" };
export const OUTCOME_CODE: Record<Outcome, string> = { yes: "y", no: "n", invalid: "i" };
export const CODE_OUTCOME: Record<string, Outcome> = { y: "yes", n: "no", i: "invalid" };

export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${s}s`;
}

/** Parses "30m", "2h", "3d", "1h30m". Returns seconds, or null. */
export function parseDuration(text: string): number | null {
  const re = /(\d+)\s*([smhd])/gi;
  let total = 0, matched = "";
  for (const m of text.matchAll(re)) {
    total += Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2].toLowerCase() as "s" | "m" | "h" | "d"];
    matched += m[0];
  }
  return matched.replace(/\s/g, "") === text.replace(/\s/g, "") && total > 0 ? total : null;
}

/** Share of the pool on each side, in percent (rounded, summing to 100). */
export function odds(m: Pick<Market, "yesTotal" | "noTotal">) {
  const total = m.yesTotal + m.noTotal;
  if (total === 0n) return null;
  const yes = Number((m.yesTotal * 1000n) / total) / 10;
  return { yes: Math.round(yes), no: 100 - Math.round(yes) };
}

/** What 1 SOL on a side pays back if it wins (parimutuel: pool / side total), e.g. "×2.35". */
const multiplier = (side: bigint, pool: bigint) =>
  side === 0n ? "—" : `×${(Number(pool) / Number(side)).toFixed(2)}`;

const bar = (pct: number) => {
  const filled = Math.round(pct / 10);
  return `${"▓".repeat(filled)}${"░".repeat(10 - filled)}`;
};

/** Two-line probability view: implied odds from the bets, and the payout multiplier of each side. */
export function oddsLines(m: Pick<Market, "yesTotal" | "noTotal">): string[] {
  const o = odds(m);
  if (!o) return ["░░░░░░░░░░ no bets yet: be the first!"];
  const pool = m.yesTotal + m.noTotal;
  return [
    `✅ YES ${bar(o.yes)} <b>${o.yes}%</b> · pays ${multiplier(m.yesTotal, pool)}`,
    `❌ NO  ${bar(o.no)} <b>${o.no}%</b> · pays ${multiplier(m.noTotal, pool)}`,
  ];
}

export const explorer = (address: string) =>
  `https://explorer.solana.com/address/${address}?cluster=${config.explorerCluster}`;

const now = () => Math.floor(Date.now() / 1000);

export function cardText(m: Market, bettors: number): string {
  const lines = [
    `📊 <b>${esc(m.question)}</b>`,
    "",
    ...oddsLines(m),
    `💰 Pool <b>${sol(m.yesTotal + m.noTotal)}</b> (YES ${sol(m.yesTotal)} · NO ${sol(m.noTotal)}) · 👥 ${bettors} bettor${bettors === 1 ? "" : "s"}`,
  ];
  switch (m.state) {
    case "open":
      lines.push(m.closeTs > now() ? `⏳ Closes in ${duration(m.closeTs - now())}` : "🔒 Betting closed, waiting for the outcome");
      break;
    case "proposed":
      lines.push(`🗳 Proposed outcome: ${OUTCOME_LABEL[m.proposed!]} · dispute window ends in ${duration(m.proposalTs + m.disputeWindow - now())}`);
      break;
    case "disputed":
      lines.push(`⚖️ Disputed · vote ends in ${duration(m.voteEnd - now())} · votes YES ${m.votes[0]} / NO ${m.votes[1]} / INVALID ${m.votes[2]}`);
      break;
    case "resolved":
      lines.push(`🏁 Resolved: ${OUTCOME_LABEL[m.finalOutcome!]}`);
      break;
  }
  lines.push(`<a href="${explorer(m.address.toBase58())}">on-chain</a> · #${m.marketId}`);
  return lines.join("\n");
}

export function cardKeyboard(m: Market): InlineKeyboard | undefined {
  if (m.state !== "open" || m.closeTs <= now()) return undefined;
  const a = m.address.toBase58();
  const kb = new InlineKeyboard();
  config.betAmounts.forEach((amt, i) => kb.text(`YES ${amt}`, `b:${a}:y:${i}`));
  kb.row();
  config.betAmounts.forEach((amt, i) => kb.text(`NO ${amt}`, `b:${a}:n:${i}`));
  kb.row().text("🔄 Refresh", `r:${a}`);
  return kb;
}

export const proposeKeyboard = (m: Market) => {
  const a = m.address.toBase58();
  return new InlineKeyboard()
    .text(OUTCOME_LABEL.yes, `p:${a}:y`).text(OUTCOME_LABEL.no, `p:${a}:n`).row()
    .text(OUTCOME_LABEL.invalid + " (refund all)", `p:${a}:i`);
};

export const disputeKeyboard = (m: Market) =>
  new InlineKeyboard().text(`⚖️ Dispute (bond ${sol(m.bond)})`, `d:${m.address.toBase58()}`);

export const voteKeyboard = (m: Market) => {
  const a = m.address.toBase58();
  return new InlineKeyboard()
    .text(OUTCOME_LABEL.yes, `v:${a}:y`).text(OUTCOME_LABEL.no, `v:${a}:n`).text(OUTCOME_LABEL.invalid, `v:${a}:i`);
};
