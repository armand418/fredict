// Background loop that moves markets through their lifecycle:
// close → ask the creator for the outcome → finalize after the dispute window / vote → pay everyone.
import type { Bot } from "grammy";
import { Keypair, PublicKey } from "@solana/web3.js";
import { config } from "./config.js";
import { FredictClient, payoutOf, type Market } from "./chain.js";
import { db, save, userByPublicKey } from "./store.js";
import { walletOf } from "./wallets.js";
import { OUTCOME_LABEL, esc, mention, proposeKeyboard, sol } from "./format.js";

interface Deps {
  bot: Bot;
  client: FredictClient;
  treasury: Keypair;
  refreshCard: (address: PublicKey, known?: Market) => Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);

export function startScheduler(deps: Deps) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const [address, rec] of Object.entries(db.markets)) {
        if (rec.settled) continue;
        await step(deps, new PublicKey(address)).catch((e) => console.error(`scheduler ${address}:`, e));
      }
    } finally {
      running = false;
    }
  };
  setInterval(tick, config.tickSeconds * 1000);
  void tick();
}

async function step({ bot, client, treasury, refreshCard }: Deps, address: PublicKey) {
  const rec = db.markets[address.toBase58()];
  const m = await client.getMarket(address);
  if (!m) return;

  // 1. Betting just closed: ask the creator what happened.
  if (m.state === "open" && m.closeTs <= now() && !rec.closedNotified) {
    rec.closedNotified = true;
    save();
    await refreshCard(address, m);
    if (m.yesTotal + m.noTotal === 0n) {
      rec.settled = true;
      save();
      await bot.api.sendMessage(rec.chatId, `🔒 “${esc(m.question)}” closed with no bets.`, { parse_mode: "HTML" });
      return;
    }
    const creator = db.users[rec.creatorUserId];
    await bot.api.sendMessage(
      rec.chatId,
      [
        `⏰ Betting is closed on <b>“${esc(m.question)}”</b>.`,
        `${creator ? mention(rec.creatorUserId, creator.name) : "Creator"}, what happened? (you post a ${sol(m.bond)} bond, returned if nobody proves you wrong)`,
      ].join("\n"),
      { parse_mode: "HTML", reply_markup: proposeKeyboard(m) },
    );
    return;
  }

  const disputeOver = m.state === "proposed" && now() >= m.proposalTs + m.disputeWindow;
  const voteOver = m.state === "disputed" && now() >= m.voteEnd;
  if (disputeOver || voteOver || m.state === "resolved") {
    await settle({ bot, client, treasury, refreshCard }, m);
  }
}

/** Finalizes the market on-chain, claims for every bettor (the bot holds their devnet keys) and posts the results. */
async function settle({ bot, client, treasury, refreshCard }: Deps, market: Market) {
  const rec = db.markets[market.address.toBase58()];
  let m = market;
  if (m.state !== "resolved") {
    await client.finalize(treasury, m.address);
    for (let i = 0; i < 10 && m.state !== "resolved"; i++) {
      await sleep(1500);
      m = (await client.getMarket(m.address)) ?? m;
    }
    if (m.state !== "resolved") return; // retry on the next tick
  }

  const lines: string[] = [];
  for (const p of await client.getPositions(m.address)) {
    const amount = payoutOf(m, p);
    const owner = userByPublicKey(p.owner.toBase58());
    if (!p.claimed) {
      const kp = walletOf(p.owner);
      if (kp) await client.claim(kp, m.address).catch((e) => console.error("claim:", e));
    }
    if (amount > 0n) {
      const staked = p.yesAmount + p.noAmount;
      const who = owner ? mention(owner[0], owner[1].name) : p.owner.toBase58().slice(0, 6);
      lines.push(`• ${who}: ${sol(amount)} back (+${sol(amount - staked)})`);
    }
  }

  if (m.bondPayout > 0n) {
    const winner = m.bondWinner.equals(treasury.publicKey) ? treasury : walletOf(m.bondWinner);
    if (winner) await client.claimBond(winner, m.address).catch((e) => console.error("claim bond:", e));
  }

  rec.settled = true;
  save();
  await refreshCard(m.address, m);

  const outcome = OUTCOME_LABEL[m.finalOutcome!];
  const how = m.disputer.equals(PublicKey.default)
    ? "Nobody disputed the proposal."
    : `After a dispute, bettors voted YES ${m.votes[0]} / NO ${m.votes[1]} / INVALID ${m.votes[2]}.`;
  await bot.api.sendMessage(
    rec.chatId,
    [
      `🏁 <b>“${esc(m.question)}”</b> → ${outcome}`,
      how,
      m.finalOutcome === "invalid" ? "Everyone was refunded:" : "🏆 Payouts (already in your wallets):",
      ...(lines.length ? lines : ["• nobody won this one"]),
    ].join("\n"),
    { parse_mode: "HTML" },
  );
}
