// Fredict Telegram bot — private prediction markets for groups, on Solana devnet.
import { Bot, GrammyError, InlineKeyboard, type Context } from "grammy";
import { Connection, PublicKey } from "@solana/web3.js";
import { config, toLamports } from "./config.js";
import { FredictClient, programErrorMessage, type Market } from "./chain.js";
import { db, nextMarketId, save } from "./store.js";
import { ensureFunded, getWallet, loadTreasury, withdraw } from "./wallets.js";
import {
  CODE_OUTCOME, OUTCOME_LABEL, cardKeyboard, cardText, disputeKeyboard, duration, esc, explorer,
  mention, parseDuration, sol, voteKeyboard,
} from "./format.js";
import { oracleEnabled, oracleName, reviewQuestion } from "./oracle.js";
import { leaderboard } from "./stats.js";
import { startScheduler } from "./scheduler.js";

if (!config.botToken) {
  console.error("Missing BOT_TOKEN. Create a bot with @BotFather, then put BOT_TOKEN=... in bot/.env");
  process.exit(1);
}

const connection = new Connection(config.rpcUrl, "confirmed");
const client = new FredictClient(connection, config.programId);
const treasury = loadTreasury();
const bot = new Bot(config.botToken);

const MAX_QUESTION_BYTES = 200;
const DEFAULT_DURATION = 24 * 3600;

const displayName = (ctx: Context) =>
  ctx.from ? [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") || ctx.from.username || "someone" : "someone";

/** Gets (or creates) the user's wallet and tops it up from the treasury if it is empty. */
async function walletFor(ctx: Context) {
  const name = displayName(ctx);
  const kp = getWallet(ctx.from!.id, name);
  const funded = await ensureFunded(connection, treasury, ctx.from!.id).catch((e) => {
    console.error("top-up failed:", e);
    return 0;
  });
  return { kp, name, funded };
}

/** Re-renders a market's card message. Safe to call often. */
async function refreshCard(address: PublicKey, known?: Market) {
  const rec = db.markets[address.toBase58()];
  if (!rec?.cardMessageId) return;
  const m = known ?? (await client.getMarket(address));
  if (!m) return;
  const bettors = (await client.getPositions(address)).length;
  try {
    await bot.api.editMessageText(rec.chatId, rec.cardMessageId, cardText(m, bettors), {
      parse_mode: "HTML",
      reply_markup: cardKeyboard(m),
      link_preview_options: { is_disabled: true },
    });
  } catch (e) {
    if (!(e instanceof GrammyError && e.description.includes("message is not modified"))) console.error("card refresh:", e);
  }
}

// ───────────── Commands ─────────────

const HELP = [
  "🔮 <b>Fredict</b> — predict with your friends.",
  "",
  "Add me to a group, then:",
  "• <code>/new Will Lucas pass his semester? | 2h</code> — create a market (duration: 30m, 2h, 3d…; default 24h)",
  "• Tap the YES / NO buttons to bet devnet SOL",
  "• When betting closes, the AI oracle 🔮 searches the news and proposes the outcome; for private questions it asks the group for proof (reply with photos or screenshots) and judges it; any bettor can dispute it, and then bettors vote (one person = one vote)",
  "• Winners are paid automatically",
  "",
  "/markets — open markets in this group",
  "/leaderboard — who predicts best in this group",
  "/wallet — your devnet wallet",
  "/withdraw — send your SOL to your own wallet (Phantom on devnet)",
  "",
  "Funds are held by the Fredict program on Solana devnet, never by the bot. Test SOL only, no real money.",
].join("\n");

bot.command(["start", "help"], async (ctx) => {
  await ctx.reply(HELP, { parse_mode: "HTML" });
  if (ctx.chat.type === "private") {
    const { kp, funded } = await walletFor(ctx);
    if (funded) await ctx.reply(`🎁 You received ${funded} devnet SOL to play with.\nYour wallet: <code>${kp.publicKey.toBase58()}</code>`, { parse_mode: "HTML" });
  }
});

bot.command("wallet", async (ctx) => {
  const { kp, funded } = await walletFor(ctx);
  const balance = await connection.getBalance(kp.publicKey, "confirmed");
  await ctx.reply(
    [
      `👛 <b>${esc(displayName(ctx))}</b>'s devnet wallet`,
      `<a href="${explorer(kp.publicKey.toBase58())}">${kp.publicKey.toBase58()}</a>`,
      `Balance: <b>${sol(balance)}</b>${funded ? ` (🎁 +${funded} SOL just now)` : ""}`,
      "Cash out to your own wallet with /withdraw",
    ].join("\n"),
    { parse_mode: "HTML", link_preview_options: { is_disabled: true } },
  );
});

bot.command("new", async (ctx) => {
  const raw = ctx.match.trim();
  const [questionPart, durationPart] = raw.split("|").map((s) => s.trim());
  if (!questionPart) {
    return ctx.reply("Usage: <code>/new Will Lucas pass his semester? | 2h</code>", { parse_mode: "HTML" });
  }
  const seconds = durationPart ? parseDuration(durationPart) : DEFAULT_DURATION;
  if (!seconds) return ctx.reply("I could not read the duration. Examples: 30m, 2h, 3d, 1h30m");
  if (Buffer.byteLength(questionPart, "utf8") > MAX_QUESTION_BYTES) return ctx.reply("The question is too long (200 characters max).");

  const status = await ctx.reply("⏳ Creating the market on Solana…");
  const market = await createMarket(ctx, status.message_id, questionPart, seconds);
  // The AI checks the wording in the background (free models can take a minute): vague questions
  // end up disputed or invalid, so it offers a clearer one while nobody has bet yet.
  if (market && oracleEnabled()) {
    void suggestClearerQuestion(market, questionPart).catch((e) => console.warn("review:", (e as Error).message));
  }
});

/** Creates the market on-chain, then turns the status message into the market card. */
async function createMarket(ctx: Context, statusMessageId: number, question: string, seconds: number): Promise<PublicKey | null> {
  const chatId = ctx.chat!.id;
  try {
    const { kp } = await walletFor(ctx);
    const marketId = nextMarketId(chatId);
    const createdAt = Math.floor(Date.now() / 1000);
    const { market } = await client.createMarket(kp, {
      chatId,
      marketId,
      question,
      closeTs: createdAt + seconds,
      disputeWindow: config.disputeWindow,
      voteWindow: config.voteWindow,
      bond: toLamports(config.bondSol),
    });
    db.markets[market.toBase58()] = { chatId, cardMessageId: statusMessageId, creatorUserId: ctx.from!.id, createdAt };
    save();
    const m = await client.getMarket(market);
    if (m) await refreshCard(market, m);
    return market;
  } catch (e) {
    console.error("create market:", e);
    await ctx.api.editMessageText(chatId, statusMessageId, `❌ Could not create the market: ${esc(programErrorMessage(e))}`, { parse_mode: "HTML" });
    return null;
  }
}

async function suggestClearerQuestion(market: PublicKey, question: string) {
  const rec = db.markets[market.toBase58()];
  const m = await client.getMarket(market);
  if (!rec || !m) return;
  const review = await reviewQuestion(question, m.closeTs);
  if (review.clear || !review.suggestion) return;
  // Too late if someone bet while the AI was thinking.
  const now = await client.getMarket(market);
  if (!now || now.yesTotal + now.noTotal > 0n || now.closeTs <= Date.now() / 1000 || rec.settled) return;
  rec.suggestion = review.suggestion;
  save();
  const creator = db.users[rec.creatorUserId];
  await bot.api.sendMessage(
    rec.chatId,
    [
      `🤔 ${creator ? mention(rec.creatorUserId, creator.name) : "Heads-up"}: this question might be hard to settle${review.issue ? ` (${esc(review.issue)})` : ""}.`,
      `Clearer: “<b>${esc(review.suggestion)}</b>”`,
      "You can swap it in as long as nobody has bet.",
    ].join("\n"),
    {
      parse_mode: "HTML",
      reply_parameters: rec.cardMessageId ? { message_id: rec.cardMessageId, allow_sending_without_reply: true } : undefined,
      reply_markup: new InlineKeyboard().text("✨ Use the clearer question", `n:${market.toBase58()}`),
    },
  );
}

// Swap in the AI's clearer wording: n:<market>. Markets can't be edited on-chain, so this opens a
// new one with the same closing time and retires the old card (it has no bets, so nothing is locked).
bot.callbackQuery(/^n:(\w+)$/, (ctx) =>
  withMarket(ctx, ctx.match[1], async (old) => {
    const rec = db.markets[old.toBase58()];
    if (!rec?.suggestion) throw new Error("No suggestion for this market");
    if (rec.creatorUserId !== ctx.from.id) throw new Error("Only the market creator can change the question");
    const m = await client.getMarket(old);
    if (!m || m.state !== "open" || m.closeTs <= Date.now() / 1000) throw new Error("This market is already closed");
    if (m.yesTotal + m.noTotal > 0n) throw new Error("People already bet on this market, so its question stays");
    const question = rec.suggestion;
    rec.suggestion = undefined;
    rec.settled = true; // the scheduler stops following the old market
    save();
    await ctx.editMessageReplyMarkup().catch(() => {});
    if (rec.cardMessageId) {
      await bot.api.editMessageText(rec.chatId, rec.cardMessageId, `♻️ <s>${esc(m.question)}</s>\nReplaced by a clearer question below.`, { parse_mode: "HTML" }).catch(() => {});
    }
    const status = await ctx.reply("⏳ Creating the clearer market on Solana…");
    await createMarket(ctx, status.message_id, question, m.closeTs - Math.floor(Date.now() / 1000));
    return "Question updated";
  }));

bot.command("leaderboard", async (ctx) => {
  if (ctx.chat.type === "private") return ctx.reply("Use /leaderboard in a group: it ranks the group's bettors.");
  const { players, markets } = await leaderboard(client, ctx.chat.id);
  if (!players.length) return ctx.reply("No resolved markets here yet. Create one with /new");
  const medals = ["🥇", "🥈", "🥉"];
  const lines = players.slice(0, 10).map((p, i) => {
    const who = p.userId ? mention(p.userId, p.name) : esc(p.name);
    const sign = p.profit >= 0n ? "+" : "−";
    const abs = p.profit >= 0n ? p.profit : -p.profit;
    return `${medals[i] ?? `${i + 1}.`} ${who} <b>${sign}${sol(abs)}</b> · ${p.won}/${p.played} won`;
  });
  const best = players.filter((p) => p.played >= 2).sort((a, b) => b.won / b.played - a.won / a.played)[0];
  await ctx.reply(
    [
      `🏆 <b>Leaderboard</b> · ${markets} resolved market${markets === 1 ? "" : "s"}`,
      "",
      ...lines,
      ...(best ? ["", `🔮 Sharpest: ${best.userId ? mention(best.userId, best.name) : esc(best.name)} (${Math.round((100 * best.won) / best.played)}% right)`] : []),
    ].join("\n"),
    { parse_mode: "HTML" },
  );
});

bot.command("withdraw", async (ctx) => {
  const [address, amountText] = ctx.match.trim().split(/\s+/).filter(Boolean);
  if (!address) {
    return ctx.reply(
      [
        "Send your SOL to your own wallet (e.g. Phantom, switched to <b>devnet</b>):",
        "<code>/withdraw YOUR_ADDRESS</code> — everything",
        "<code>/withdraw YOUR_ADDRESS 0.1</code> — 0.1 SOL",
        "",
        "Note: after a withdrawal you no longer get free top-ups from the bot.",
      ].join("\n"),
      { parse_mode: "HTML" },
    );
  }
  let to: PublicKey;
  try {
    to = new PublicKey(address);
    if (!PublicKey.isOnCurve(to.toBytes())) throw new Error();
  } catch {
    return ctx.reply("That is not a valid Solana wallet address.");
  }
  let amount: bigint | undefined;
  if (amountText && amountText.toLowerCase() !== "all") {
    const n = Number(amountText.replace(",", "."));
    if (!Number.isFinite(n) || n <= 0) return ctx.reply("The amount must be a number of SOL, like 0.1, or 'all'.");
    amount = toLamports(n);
  }
  const user = db.users[ctx.from!.id];
  if (!user) return ctx.reply("You don't have a wallet yet: bet on a market or send /wallet first.");
  const kp = getWallet(ctx.from!.id, displayName(ctx));
  try {
    const { lamports, signature } = await withdraw(connection, kp, to, amount);
    user.withdrewAt = Date.now();
    save();
    await ctx.reply(
      `✅ Sent <b>${sol(lamports)}</b> to <code>${to.toBase58()}</code> · <a href="https://explorer.solana.com/tx/${signature}?cluster=${config.explorerCluster}">transaction</a>`,
      { parse_mode: "HTML", link_preview_options: { is_disabled: true } },
    );
  } catch (e) {
    await ctx.reply(`❌ ${esc((e as Error).message)}`, { parse_mode: "HTML" });
  }
});

bot.command("markets", async (ctx) => {
  const open = Object.entries(db.markets).filter(([, r]) => r.chatId === ctx.chat.id && !r.settled);
  if (!open.length) return ctx.reply("No open markets here. Create one with /new");
  const markets = await Promise.all(open.map(([a]) => client.getMarket(new PublicKey(a))));
  const lines = markets.filter((m): m is Market => !!m).map((m) => {
    const status = m.state === "open"
      ? (m.closeTs > Date.now() / 1000 ? `closes in ${duration(m.closeTs - Date.now() / 1000)}` : "waiting for the outcome")
      : m.state;
    return `• <b>${esc(m.question)}</b> — pool ${sol(m.yesTotal + m.noTotal)}, ${status}`;
  });
  await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
});

// ───────────── Buttons ─────────────

async function withMarket(ctx: Context, address: string, fn: (market: PublicKey) => Promise<string>) {
  try {
    const market = new PublicKey(address);
    const toast = await fn(market);
    await ctx.answerCallbackQuery({ text: toast }).catch(() => {});
  } catch (e) {
    console.error(`button ${ctx.callbackQuery?.data}:`, e);
    await ctx.answerCallbackQuery({ text: `❌ ${programErrorMessage(e)}`, show_alert: true }).catch(() => {});
  }
}

// Bet: b:<market>:<y|n>:<amount index>
bot.callbackQuery(/^b:(\w+):([yn]):(\d+)$/, (ctx) =>
  withMarket(ctx, ctx.match[1], async (market) => {
    const side = CODE_OUTCOME[ctx.match[2]] as "yes" | "no";
    const amount = config.betAmounts[Number(ctx.match[3])];
    const { kp, name, funded } = await walletFor(ctx);
    await client.placeBet(kp, market, side, toLamports(amount));
    await ctx.reply(`💰 ${mention(ctx.from.id, name)} bet <b>${amount} SOL</b> on ${OUTCOME_LABEL[side]}${funded ? ` (🎁 got ${funded} test SOL first)` : ""}`, { parse_mode: "HTML" });
    await refreshCard(market);
    return `✅ ${amount} SOL on ${side.toUpperCase()}`;
  }));

bot.callbackQuery(/^r:(\w+)$/, (ctx) =>
  withMarket(ctx, ctx.match[1], async (market) => {
    await refreshCard(market);
    return "Refreshed";
  }));

// Propose: p:<market>:<y|n|i> — the market creator says what happened.
bot.callbackQuery(/^p:(\w+):([yni])$/, (ctx) =>
  withMarket(ctx, ctx.match[1], async (market) => {
    const rec = db.markets[market.toBase58()];
    if (!rec) throw new Error("Unknown market");
    if (rec.creatorUserId !== ctx.from.id) throw new Error("Only the market creator can propose the outcome");
    const outcome = CODE_OUTCOME[ctx.match[2]];
    const { kp, name } = await walletFor(ctx);
    await client.propose(kp, market, outcome);
    rec.proposalAnnounced = true;
    save();
    await ctx.editMessageReplyMarkup().catch(() => {});
    const m = await client.getMarket(market);
    await ctx.reply(
      [
        `🗳 ${mention(ctx.from.id, name)} says <b>“${esc(m?.question ?? "")}”</b> → ${OUTCOME_LABEL[outcome]}`,
        `Disagree? Any bettor can dispute within ${duration(config.disputeWindow)} by posting a ${config.bondSol} SOL bond. Whoever is right gets both bonds back.`,
      ].join("\n"),
      { parse_mode: "HTML", reply_markup: m ? disputeKeyboard(m) : undefined },
    );
    await refreshCard(market);
    return `Proposed ${outcome.toUpperCase()}`;
  }));

// Dispute: d:<market>
bot.callbackQuery(/^d:(\w+)$/, (ctx) =>
  withMarket(ctx, ctx.match[1], async (market) => {
    const { kp, name } = await walletFor(ctx);
    await client.dispute(kp, market);
    const rec = db.markets[market.toBase58()];
    if (rec) { rec.disputeAnnounced = true; save(); }
    await ctx.editMessageReplyMarkup().catch(() => {});
    const m = await client.getMarket(market);
    await ctx.reply(
      [
        `⚖️ ${mention(ctx.from.id, name)} disputes the outcome!`,
        `Bettors, vote within ${duration(config.voteWindow)} — one person, one vote. The majority wins; on a tie the proposal stands.`,
      ].join("\n"),
      { parse_mode: "HTML", reply_markup: m ? voteKeyboard(m) : undefined },
    );
    await refreshCard(market);
    return "Dispute opened";
  }));

// Vote: v:<market>:<y|n|i>
bot.callbackQuery(/^v:(\w+):([yni])$/, (ctx) =>
  withMarket(ctx, ctx.match[1], async (market) => {
    const outcome = CODE_OUTCOME[ctx.match[2]];
    const { kp, name } = await walletFor(ctx);
    await client.vote(kp, market, outcome);
    await ctx.reply(`🗳 ${mention(ctx.from.id, name)} voted.`, { parse_mode: "HTML" });
    await refreshCard(market);
    return `Voted ${outcome.toUpperCase()}`;
  }));

// ───────────── Evidence (replies to a "Proof time!" message) ─────────────

const MAX_EVIDENCE = 12;
const MAX_EVIDENCE_PER_USER = 3;

bot.on("message", async (ctx, next) => {
  const replyTo = ctx.message.reply_to_message?.message_id;
  if (!replyTo) return next();
  const rec = Object.values(db.markets).find(
    (r) => r.chatId === ctx.chat.id && r.evidenceMessageId === replyTo && !r.evidenceJudged && (r.evidenceUntil ?? 0) > Date.now() / 1000,
  );
  if (!rec) return next();

  const text = (ctx.message.text ?? ctx.message.caption ?? "").trim().slice(0, 500) || undefined;
  const photoFileId = ctx.message.photo?.at(-1)?.file_id; // largest size
  if (!text && !photoFileId) return;
  rec.evidence ??= [];
  if (rec.evidence.length >= MAX_EVIDENCE) {
    await ctx.reply("The oracle already has enough evidence for this one.");
    return;
  }
  if (rec.evidence.filter((e) => e.userId === ctx.from.id).length >= MAX_EVIDENCE_PER_USER) {
    await ctx.reply(`You already sent ${MAX_EVIDENCE_PER_USER} pieces of evidence.`);
    return;
  }
  rec.evidence.push({ userId: ctx.from.id, name: displayName(ctx), text, photoFileId, at: Math.floor(Date.now() / 1000) });
  save();
  await ctx.react("👀").catch(() => ctx.reply("📎 Evidence received."));
});

bot.catch((err) => console.error("bot error:", err.error));

// ───────────── Start ─────────────

async function main() {
  const me = await bot.api.getMe();
  const treasuryBalance = await connection.getBalance(treasury.publicKey, "confirmed");
  console.log(`Fredict bot @${me.username} on ${config.rpcUrl.replace(/api-key=[^&]+/, "api-key=***")}`);
  console.log(`Program ${config.programId.toBase58()}`);
  console.log(`Treasury ${treasury.publicKey.toBase58()} — ${sol(treasuryBalance)}`);
  console.log(`Oracle: ${oracleEnabled() ? oracleName() : "off (market creators resolve)"}`);
  if (treasuryBalance < toLamports(1)) console.warn("⚠️  Treasury is low: send it devnet SOL from https://faucet.solana.com");

  await bot.api.setMyCommands([
    { command: "new", description: "Create a market: /new question | 2h" },
    { command: "markets", description: "Open markets in this group" },
    { command: "leaderboard", description: "Who predicts best in this group" },
    { command: "wallet", description: "Your devnet wallet" },
    { command: "withdraw", description: "Send your SOL to your own wallet" },
    { command: "help", description: "How Fredict works" },
  ]);

  startScheduler({ bot, client, treasury, refreshCard });
  await bot.start({ drop_pending_updates: true });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
