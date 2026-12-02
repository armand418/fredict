// Fredict Telegram bot — private prediction markets for groups, on Solana devnet.
import { Bot, GrammyError, type Context } from "grammy";
import { Connection, PublicKey } from "@solana/web3.js";
import { config, toLamports } from "./config.js";
import { FredictClient, programErrorMessage, type Market } from "./chain.js";
import { db, nextMarketId, save } from "./store.js";
import { ensureFunded, getWallet, loadTreasury } from "./wallets.js";
import {
  CODE_OUTCOME, OUTCOME_LABEL, cardKeyboard, cardText, disputeKeyboard, duration, esc, explorer,
  mention, parseDuration, sol, voteKeyboard,
} from "./format.js";
import { oracleEnabled, oracleName } from "./oracle.js";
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
  "• When betting closes, the AI oracle 🔮 searches the web and proposes the outcome (or the creator does, for private questions); any bettor can dispute it, and then bettors vote (one person = one vote)",
  "• Winners are paid automatically",
  "",
  "/markets — open markets in this group",
  "/wallet — your devnet wallet",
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
  try {
    const { kp } = await walletFor(ctx);
    const marketId = nextMarketId(ctx.chat.id);
    const closeTs = Math.floor(Date.now() / 1000) + seconds;
    const { market } = await client.createMarket(kp, {
      chatId: ctx.chat.id,
      marketId,
      question: questionPart,
      closeTs,
      disputeWindow: config.disputeWindow,
      voteWindow: config.voteWindow,
      bond: toLamports(config.bondSol),
    });
    db.markets[market.toBase58()] = { chatId: ctx.chat.id, cardMessageId: status.message_id, creatorUserId: ctx.from!.id };
    save();
    const m = await client.getMarket(market);
    if (m) await refreshCard(market, m);
  } catch (e) {
    console.error("create market:", e);
    await ctx.api.editMessageText(ctx.chat.id, status.message_id, `❌ Could not create the market: ${esc(programErrorMessage(e))}`, { parse_mode: "HTML" });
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
    { command: "wallet", description: "Your devnet wallet" },
    { command: "help", description: "How Fredict works" },
  ]);

  startScheduler({ bot, client, treasury, refreshCard });
  await bot.start({ drop_pending_updates: true });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
