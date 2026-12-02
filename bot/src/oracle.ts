// The AI oracle: when betting closes, an LLM searches the web and proposes the outcome.
// Its proposal goes through the same on-chain dispute window as a human one, so the
// group always has the last word.
//
// Two providers: Gemini (free tier, Google Search grounding) and Claude (paid, web search).
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import type { Outcome } from "./chain.js";
import { config } from "./config.js";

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

export const oracleName = () => (config.aiProvider === "claude" ? "Claude" : "Gemini");

export function resolveWithAI(question: string, closeTs: number): Promise<Verdict> {
  const prompt = `Market question: "${question}"
Betting closed at: ${new Date(closeTs * 1000).toISOString()}
Current time: ${new Date().toISOString()}

Resolve this market.`;
  return config.aiProvider === "claude" ? resolveWithClaude(prompt) : resolveWithGemini(prompt);
}

// ───────────── Gemini (free tier) ─────────────

let gemini: GoogleGenAI | null = null;

async function resolveWithGemini(prompt: string): Promise<Verdict> {
  gemini ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  // Google Search grounding can't be combined with a JSON response schema, so the model
  // is asked to end with a JSON object that we parse ourselves.
  const response = await gemini.models.generateContent({
    model: config.aiModel || "gemini-2.5-flash",
    contents: prompt,
    config: {
      systemInstruction: `${RULES}

Search first, then finish your answer with ONLY this JSON object, nothing after it:
{"outcome": "yes" | "no" | "invalid" | "unknown", "confidence": <probability between 0 and 1 that your outcome is correct>, "reasoning": "<one or two sentences>"}`,
      tools: [{ googleSearch: {} }],
    },
  });

  const text = response.text ?? "";
  const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error(`The oracle returned no JSON verdict: ${text.slice(0, 200)}`);
  }
  const sources = (response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [])
    .map((c) => c.web?.uri)
    .filter((u): u is string => Boolean(u));
  return toVerdict({ ...(parsed as object), sources });
}

// ───────────── Claude (paid) ─────────────

let claude: Anthropic | null = null;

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
