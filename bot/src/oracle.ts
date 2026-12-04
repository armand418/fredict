// The AI oracle: when betting closes, an LLM searches the web and proposes the outcome.
// Its proposal goes through the same on-chain dispute window as a human one, so the
// group always has the last word.
//
// Two providers: Google's free tier (Gemma reading Google News) and Claude (paid, web search).
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI, type Part } from "@google/genai";
import type { Outcome } from "./chain.js";
import { config } from "./config.js";
import { gatherNews } from "./news.js";

export interface Verdict {
  /** "unknown" means the oracle could not verify it (private event, not happened yet, no reliable source). */
  outcome: Outcome | "unknown";
  confidence: number;
  reasoning: string;
  sources: string[];
}

const RULES = `You are the resolution oracle of Fredict, a prediction-market bot for Telegram groups.
Betting on a market has just closed. Decide what actually happened, using web search to find reliable, recent sources.

Rules:
- Judge the question literally, as of the market's close time. Events after the close do not count unless the question says so.
- Answer "unknown" when the question is about something private (people in the group, personal plans) or when no reliable public source settles it yet. A wrong answer costs bettors money; "unknown" just hands the decision back to the group.
- Answer "invalid" only if the question cannot be answered yes or no as written.
- Prefer primary sources (official sites, major news outlets, exchanges, sports federations).
- Keep the reasoning to one or two short sentences, plain English, citing the key fact.`;

export const oracleEnabled = () => config.aiOracle && config.aiProvider !== "";

export const oracleName = () => (config.aiProvider === "claude" ? "Claude" : "Gemma + Google News");

export function resolveWithAI(question: string, closeTs: number): Promise<Verdict> {
  const header = `Market question: "${question}"
Betting closed at: ${new Date(closeTs * 1000).toISOString()}
Current time: ${new Date().toISOString()}`;
  return config.aiProvider === "claude"
    ? resolveWithClaude(`${header}\n\nResolve this market.`)
    : resolveWithGemma(question, header);
}

const humanDate = (ts: number) =>
  new Date(ts * 1000).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC", timeZoneName: "short" });

// ───────────── Evidence mode (private questions) ─────────────

export interface EvidenceItem {
  from: string;
  text?: string;
  image?: { mimeType: string; data: string }; // base64
}

/**
 * Judges the proof a group sent for a question the web can't answer ("Was Tom late?").
 * Proof can be faked, so the model is told to be skeptical; a wrong call can still be disputed.
 */
export async function judgeEvidenceWithAI(question: string, closeTs: number, items: EvidenceItem[]): Promise<Verdict> {
  const intro = `${RULES}

This is a private question that the web can't answer, so members of the group sent evidence.
Judge ONLY from this evidence. Be skeptical: anyone could have bet and may be lying. Prefer photos and
screenshots that show the fact (time stamps, places, people) over bare claims; when people contradict
each other without clear proof, or the evidence doesn't show the answer, say "unknown".

Market question: "${question}"
Betting closed at: ${humanDate(closeTs)}

Evidence (${items.length} items):`;
  const outro = `Reply with ONLY this JSON:
{"outcome": "yes" | "no" | "invalid" | "unknown", "confidence": <probability between 0 and 1 that your outcome is correct>, "reasoning": "<one or two sentences naming the evidence you relied on, e.g. 'Léa's photo shows…'>"}`;

  let text: string;
  if (config.aiProvider === "claude") {
    claude ??= new Anthropic();
    const content: Anthropic.ContentBlockParam[] = [{ type: "text", text: intro }];
    items.forEach((it, i) => {
      content.push({ type: "text", text: `[${i + 1}] from ${it.from}${it.text ? `: ${it.text}` : " (photo)"}` });
      if (it.image) content.push({ type: "image", source: { type: "base64", media_type: it.image.mimeType as "image/jpeg" | "image/png", data: it.image.data } });
    });
    content.push({ type: "text", text: outro });
    const response = await claude.messages.create({
      model: config.aiModel || "claude-opus-5-5",
      max_tokens: 8000,
      output_config: { effort: "high" },
      messages: [{ role: "user", content }],
    });
    if (response.stop_reason === "refusal") throw new Error("Claude declined to judge this evidence");
    text = response.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  } else {
    const parts: Part[] = [{ text: intro }];
    items.forEach((it, i) => {
      parts.push({ text: `[${i + 1}] from ${it.from}${it.text ? `: ${it.text}` : " (photo)"}` });
      if (it.image) parts.push({ inlineData: it.image });
    });
    parts.push({ text: outro });
    text = await askGoogle(parts);
  }
  return toVerdict({ ...parseJson<object>(text), sources: [] });
}

export interface Review {
  /** True when the question can be settled unambiguously at the close time. */
  clear: boolean;
  issue: string;
  /** A clearer rewording (max 200 bytes), or "" when the question is fine. */
  suggestion: string;
}

/**
 * Checks a new market's question before it goes on-chain: vague questions ("Will BTC pump?")
 * end up disputed or invalid, so the bot offers a clearer wording instead.
 */
export async function reviewQuestion(question: string, closeTs: number): Promise<Review> {
  const prompt = `You review questions for Fredict, a bot where friends in a Telegram group bet YES/NO on a question.
After betting closes, someone must decide YES or NO. Decide if this question can be settled without argument.

Question: "${question}"
Betting closes at: ${humanDate(closeTs)}
Current time: ${humanDate(Date.now() / 1000)}

A question is NOT clear when it lacks a threshold ("will BTC pump?": by how much?), a source or date
when one matters ("will it rain?": where, which day?), or depends on taste ("will the movie be good?").
Private questions about people in the group ("Will Tom be late tonight?") are fine: the group will settle them.
Do not nitpick a question that friends would obviously agree on.

If it is not clear, suggest a rewording in the same language, at most 150 characters, that keeps the bettor's intent
and adds what is missing (if a date is needed, use the close date written like "Dec 31, 2026", without seconds or weekday).

Reply with ONLY this JSON: {"clear": true | false, "issue": "<short reason, empty if clear>", "suggestion": "<rewording, empty if clear>"}`;
  const text = config.aiProvider === "claude" ? await askClaude(prompt) : await askGoogle(prompt);
  const r = parseJson<Partial<Review>>(text);
  const suggestion = typeof r.suggestion === "string" ? r.suggestion.trim() : "";
  const fits = suggestion && Buffer.byteLength(suggestion, "utf8") <= 200 && suggestion !== question;
  return {
    clear: r.clear !== false || !fits,
    issue: typeof r.issue === "string" ? r.issue.trim() : "",
    suggestion: fits ? suggestion : "",
  };
}

// ───────────── Gemma + Google News (free) ─────────────
// Search grounding isn't on Google's free tier, so the bot does the research itself:
// the model writes search queries, the bot reads Google News, the model judges the articles.

let google: GoogleGenAI | null = null;

async function askGoogle(prompt: string | Part[], retries = 7): Promise<string> {
  google ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await google.models.generateContent({ model: config.aiModel || "gemma-4-31b-it", contents: typeof prompt === "string" ? prompt : [{ role: "user", parts: prompt }] });
      return r.text ?? "";
    } catch (e) {
      const status = (e as { status?: number }).status;
      // Free-tier models are often busy: by default keep retrying on 429/503 for about two minutes.
      if (attempt >= retries || (status !== 429 && status !== 503)) throw e;
      await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)));
    }
  }
}

function parseJson<T>(text: string): T {
  const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  try {
    return JSON.parse(json) as T;
  } catch {
    throw new Error(`The oracle returned no JSON: ${text.slice(0, 200)}`);
  }
}

async function resolveWithGemma(question: string, header: string): Promise<Verdict> {
  // 1. Search queries.
  let queries = [question];
  try {
    const { queries: q } = parseJson<{ queries: string[] }>(
      await askGoogle(`${header}

Write up to 3 short Google News search queries (keywords, no quotes) that would find articles settling this question.
Reply with ONLY this JSON: {"queries": ["...", "..."]}`),
    );
    if (Array.isArray(q) && q.length) queries = q.filter((s) => typeof s === "string" && s.trim()).slice(0, 3);
  } catch (e) {
    console.warn("oracle queries:", (e as Error).message);
  }

  // 2. News.
  const articles = (await gatherNews(queries)).slice(0, 20);
  if (articles.length === 0) {
    return { outcome: "unknown", confidence: 0, reasoning: "I found no news coverage about this.", sources: [] };
  }
  const evidence = articles
    .map((a, i) => {
      const date = a.published ? a.published.toISOString().slice(0, 16).replace("T", " ") + " UTC" : "unknown date";
      return `[${i + 1}] ${a.title} (${a.source}, ${date})${a.snippet ? `\n    ${a.snippet}` : ""}`;
    })
    .join("\n");

  // 3. Verdict.
  const verdict = parseJson<Partial<Verdict> & { articles?: number[] }>(
    await askGoogle(`${RULES}

You cannot browse: the only evidence you have is the list of news headlines below, found by searching Google News.
Base your answer only on these articles, not on your own memory. Headlines can be speculative ("could", "expected to"):
only count facts reported as having happened. If the articles don't clearly settle it, answer "unknown".

${header}

Articles:
${evidence}

Reply with ONLY this JSON:
{"outcome": "yes" | "no" | "invalid" | "unknown", "confidence": <probability between 0 and 1 that your outcome is correct>, "reasoning": "<one or two sentences citing the key fact>", "articles": [<numbers of the articles you relied on, up to 3>]}`),
  );
  const sources = (Array.isArray(verdict.articles) ? verdict.articles : [])
    .map((n) => articles[Number(n) - 1]?.url)
    .filter((u): u is string => Boolean(u));
  return toVerdict({ ...verdict, sources });
}

// ───────────── Claude (paid) ─────────────

let claude: Anthropic | null = null;

/** One plain Claude call, for quick tasks such as reviewing a question. */
async function askClaude(prompt: string): Promise<string> {
  claude ??= new Anthropic();
  const response = await claude.messages.create({
    model: config.aiModel || "claude-opus-5-5",
    max_tokens: 4000,
    output_config: { effort: "low" },
    messages: [{ role: "user", content: prompt }],
  });
  if (response.stop_reason === "refusal") throw new Error("Claude declined to review this question");
  return response.content.map((b) => (b.type === "text" ? b.text : "")).join("");
}

const SUBMIT_TOOL: Anthropic.Beta.BetaTool = {
  name: "submit_resolution",
  description: "Submit the final resolution of the prediction market. Call it exactly once, after your research.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      outcome: { type: "string", enum: ["yes", "no", "invalid", "unknown"] },
      confidence: { type: "number", description: "Probability, between 0 and 1, that your outcome is correct." },
      reasoning: { type: "string", description: "One or two short sentences a group chat can read." },
      sources: { type: "array", items: { type: "string" }, description: "URLs of the sources you relied on (up to 3)." },
    },
    required: ["outcome", "confidence", "reasoning", "sources"],
    additionalProperties: false,
  },
};

async function resolveWithClaude(prompt: string): Promise<Verdict> {
  claude ??= new Anthropic();
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: prompt }];

  for (let turn = 0; turn < 6; turn++) {
    const response = await claude.beta.messages.create({
      model: config.aiModel || "claude-opus-5-5",
      max_tokens: 16000,
      system: `${RULES}\n- Finish by calling submit_resolution once.`,
      output_config: { effort: "high" },
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 5 }, SUBMIT_TOOL],
      messages,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });

    if (response.stop_reason === "refusal") throw new Error("The oracle declined to resolve this question");

    const submit = response.content.find(
      (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use" && b.name === SUBMIT_TOOL.name,
    );
    if (submit) return toVerdict(submit.input);

    messages.push({ role: "assistant", content: response.content });
    if (response.stop_reason === "pause_turn") continue; // long web search: let the server carry on
    messages.push({ role: "user", content: "Call submit_resolution now with your conclusion." });
  }
  throw new Error("The oracle did not reach a conclusion");
}

// ───────────── Shared ─────────────

function toVerdict(input: unknown): Verdict {
  const v = input as Partial<Verdict>;
  const outcomes = ["yes", "no", "invalid", "unknown"];
  if (!v || !outcomes.includes(v.outcome as string) || typeof v.reasoning !== "string") {
    throw new Error("The oracle returned a malformed verdict");
  }
  const confidence = Number(v.confidence);
  return {
    outcome: v.outcome as Verdict["outcome"],
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
    reasoning: v.reasoning.trim(),
    sources: Array.isArray(v.sources) ? [...new Set(v.sources.filter((s) => /^https?:\/\//.test(s)))].slice(0, 3) : [],
  };
}
