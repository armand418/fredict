// Background loop that moves markets through their lifecycle:
// close → the AI oracle (or the creator) proposes the outcome → finalize after the dispute window / vote → pay everyone.
import type { Bot } from "grammy";
import { Keypair, PublicKey } from "@solana/web3.js";
import { config } from "./config.js";
import { FredictClient, payoutOf, type Market } from "./chain.js";
import { db, save, userByPublicKey } from "./store.js";
import { walletOf } from "./wallets.js";
import { OUTCOME_LABEL, disputeKeyboard, duration, esc, mention, odds, proposeKeyboard, sol } from "./format.js";
import { judgeEvidenceWithAI, oracleEnabled, resolveWithAI, type EvidenceItem, type Verdict } from "./oracle.js";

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

  // 0. Closing soon: nudge the group (10 min before, or a quarter of the market's life if shorter).
  if (m.state === "open" && !rec.reminded && rec.createdAt) {
    const life = m.closeTs - rec.createdAt;
    const left = m.closeTs - now();
    if (life >= 5 * 60 && left > 0 && left <= Math.min(600, life / 4)) {
      rec.reminded = true;
      save();
      const o = odds(m);
      await bot.api.sendMessage(
        rec.chatId,
        [
          `⏳ <b>${duration(left)} left</b> to bet on “${esc(m.question)}”`,
          o ? `Crowd says YES ${o.yes}% · NO ${o.no}% · pool ${sol(m.yesTotal + m.noTotal)}. Think they're wrong?` : "No bets yet. Be the first!",
        ].join("\n"),
        { parse_mode: "HTML", reply_parameters: rec.cardMessageId ? { message_id: rec.cardMessageId, allow_sending_without_reply: true } : undefined },
      );
    }
  }

  // 1. Betting just closed: the oracle (or the creator) proposes the outcome.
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
    // The oracle can take a few minutes on the free tier: run it without blocking the other markets.
    void proposeOutcome({ bot, client, treasury, refreshCard }, m).catch((e) => console.error(`propose ${address.toBase58()}:`, e));
    return;
  }

  // 2. Evidence window over: the oracle judges the proof the group sent.
  if (m.state === "open" && rec.evidenceUntil && !rec.evidenceJudged && now() >= rec.evidenceUntil) {
    rec.evidenceJudged = true;
    save();
    void judgeEvidence({ bot, client, treasury, refreshCard }, m).catch((e) => console.error(`evidence ${address.toBase58()}:`, e));
    return;
  }

  const disputeOver = m.state === "proposed" && now() >= m.proposalTs + m.disputeWindow;
  const voteOver = m.state === "disputed" && now() >= m.voteEnd;
  if (disputeOver || voteOver || m.state === "resolved") {
    await settle({ bot, client, treasury, refreshCard }, m);
  }
}

const confident = (v: Verdict | null): v is Verdict => !!v && v.outcome !== "unknown" && v.confidence >= config.aiMinConfidence;

/** After the close: the oracle proposes the outcome; if the web can't settle it, the group sends proof. */
async function proposeOutcome(deps: Deps, m: Market) {
  const rec = db.markets[m.address.toBase58()];
  if (!oracleEnabled()) return askCreator(deps, m, `⏰ Betting is closed on <b>“${esc(m.question)}”</b>.`);
  const verdict = await askOracle(deps.bot, rec.chatId, m);
  if (confident(verdict)) {
    try {
      return await oraclePropose(deps, m, verdict, "web");
    } catch (e) {
      console.error("oracle propose:", e);
    }
  }
  if (!verdict) return askCreator(deps, m, "🔮 The oracle is unavailable right now.");
  // Private or unverifiable: ask the group for proof instead of trusting one person.
  await startEvidence(deps, m, verdict);
}

async function startEvidence({ bot }: Deps, m: Market, verdict: Verdict) {
  const rec = db.markets[m.address.toBase58()];
  const why = verdict.outcome === "unknown" ? "can't find the answer online" : "isn't sure enough from what's online";
  const msg = await bot.api.sendMessage(
    rec.chatId,
    [
      `📸 <b>Proof time!</b> The oracle ${why}${verdict.reasoning ? `: <i>${esc(verdict.reasoning)}</i>` : "."}`,
      "",
      `“${esc(m.question)}”`,
      `<b>Reply to this message</b> with a photo, a screenshot or a short text showing what happened. You have <b>${duration(config.evidenceWindow)}</b>, then the oracle judges the evidence.`,
      "Fake proof? Whoever disputes and wins the vote takes the bond.",
    ].join("\n"),
    { parse_mode: "HTML", reply_parameters: rec.cardMessageId ? { message_id: rec.cardMessageId, allow_sending_without_reply: true } : undefined },
  );
  rec.evidenceMessageId = msg.message_id;
  rec.evidenceUntil = now() + config.evidenceWindow;
  rec.evidence = [];
  save();
}

/** Downloads a Telegram photo as base64 for the model. */
async function downloadPhoto(bot: Bot, fileId: string) {
  const file = await bot.api.getFile(fileId);
  if (!file.file_path) throw new Error("Telegram returned no file path");
  const res = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${file.file_path}`);
  if (!res.ok) throw new Error(`photo download failed (${res.status})`);
  const mimeType = file.file_path.endsWith(".png") ? "image/png" : "image/jpeg";
  return { mimeType, data: Buffer.from(await res.arrayBuffer()).toString("base64") };
}

async function judgeEvidence(deps: Deps, m: Market) {
  const { bot } = deps;
  const rec = db.markets[m.address.toBase58()];
  const evidence = rec.evidence ?? [];
  if (evidence.length === 0) return askCreator(deps, m, `📭 Nobody sent proof for <b>“${esc(m.question)}”</b>.`);

  await bot.api.sendMessage(rec.chatId, `🔮 The oracle is examining ${evidence.length} piece${evidence.length === 1 ? "" : "s"} of evidence… (this can take a minute or two)`, {
    reply_parameters: rec.evidenceMessageId ? { message_id: rec.evidenceMessageId, allow_sending_without_reply: true } : undefined,
  });
  const items: EvidenceItem[] = [];
  for (const e of evidence) {
    let image: EvidenceItem["image"];
    if (e.photoFileId) image = await downloadPhoto(bot, e.photoFileId).catch((err) => (console.error("photo:", err), undefined));
    if (image || e.text) items.push({ from: e.name, text: e.text, image });
  }
  let verdict: Verdict | null = null;
  try {
    verdict = await judgeEvidenceWithAI(m.question, m.closeTs, items);
    console.log(`evidence ${m.address.toBase58()}: ${verdict.outcome} (${verdict.confidence})`);
  } catch (e) {
    console.error("evidence judge:", e);
  }
  if (confident(verdict)) {
    try {
      return await oraclePropose(deps, m, verdict, "evidence");
    } catch (e) {
      console.error("oracle propose:", e);
    }
  }
  return askCreator(
    deps,
    m,
    verdict
      ? `🔮 The evidence doesn't settle it${verdict.reasoning ? `: <i>${esc(verdict.reasoning)}</i>` : "."}`
      : "🔮 The oracle couldn't read the evidence right now.",
  );
}

async function askCreator(deps: Deps, m: Market, header: string) {
  const rec = db.markets[m.address.toBase58()];
  const creator = db.users[rec.creatorUserId];
  await deps.bot.api.sendMessage(
    rec.chatId,
    [
      header,
      `${creator ? mention(rec.creatorUserId, creator.name) : "Creator"}, what happened? (you post a ${sol(m.bond)} bond, returned if nobody proves you wrong)`,
    ].join("\n"),
    { parse_mode: "HTML", reply_markup: proposeKeyboard(m) },
  );
}

async function askOracle(bot: Bot, chatId: number, m: Market): Promise<Verdict | null> {
  await bot.api.sendMessage(chatId, `⏰ Betting is closed on <b>“${esc(m.question)}”</b>.\n🔮 Consulting the oracle… (this can take a minute or two)`, { parse_mode: "HTML" });
  await bot.api.sendChatAction(chatId, "typing").catch(() => {});
  try {
    const verdict = await resolveWithAI(m.question, m.closeTs);
    console.log(`oracle ${m.address.toBase58()}: ${verdict.outcome} (${verdict.confidence})`);
    return verdict;
  } catch (e) {
    console.error("oracle:", e);
    return null;
  }
}

/** The treasury posts the oracle's outcome on-chain, with its bond, and opens the dispute window. */
async function oraclePropose({ bot, client, treasury, refreshCard }: Deps, m: Market, v: Verdict, basis: "web" | "evidence") {
  const rec = db.markets[m.address.toBase58()];
  const outcome = v.outcome as Exclude<Verdict["outcome"], "unknown">;
  await client.propose(treasury, m.address, outcome);
  rec.proposalAnnounced = true;
  rec.oracleProposed = true;
  save();
  const sources = v.sources.map((url, i) => `<a href="${esc(url)}">[${i + 1}]</a>`).join(" ");
  const fresh = (await client.getMarket(m.address)) ?? m;
  await bot.api.sendMessage(
    rec.chatId,
    [
      basis === "evidence"
        ? `🔮 <b>The oracle has judged the group's evidence:</b> “${esc(m.question)}” → ${OUTCOME_LABEL[outcome]}`
        : `🔮 <b>The oracle has spoken:</b> “${esc(m.question)}” → ${OUTCOME_LABEL[outcome]}`,
      `<i>${esc(v.reasoning)}</i>${sources ? `\nSources: ${sources}` : ""}`,
      `Think the oracle is wrong? Any bettor can dispute within ${duration(fresh.disputeWindow)} by posting a ${sol(fresh.bond)} bond. Then the group votes, and the group has the last word.`,
    ].join("\n"),
    { parse_mode: "HTML", reply_markup: disputeKeyboard(fresh), link_preview_options: { is_disabled: true } },
  );
  await refreshCard(m.address, fresh);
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
    ? rec.oracleProposed ? "Nobody disputed the oracle." : "Nobody disputed the proposal."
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
