// The AI oracle: when betting closes, Claude searches the web and proposes the outcome.
// Its proposal goes through the same on-chain dispute window as a human one, so the
// group always has the last word.
import Anthropic from "@anthropic-ai/sdk";
import type { Outcome } from "./chain.js";
import { config } from "./config.js";

export interface Verdict {
  /** "unknown" means the oracle could not verify it (private event, not happened yet, no reliable source). */
  outcome: Outcome | "unknown";
  confidence: number;
  reasoning: string;
  sources: string[];
}

const SUBMIT_TOOL: Anthropic.Beta.BetaTool = {
  name: "submit_resolution",
  description: "Submit the final resolution of the prediction market. Call it exactly once, after your research.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      outcome: {
        type: "string",
        enum: ["yes", "no", "invalid", "unknown"],
        description:
          "yes/no if the question is settled; invalid if it is ambiguous, self-contradictory or its premise is false; unknown if you cannot verify it from public sources (private event, result not published yet).",
      },
      confidence: { type: "number", description: "Probability, between 0 and 1, that your outcome is correct." },
      reasoning: { type: "string", description: "One or two short sentences a group chat can read, citing the key fact." },
      sources: { type: "array", items: { type: "string" }, description: "URLs of the sources you relied on (up to 3)." },
    },
    required: ["outcome", "confidence", "reasoning", "sources"],
    additionalProperties: false,
  },
};

const SYSTEM = `You are the resolution oracle of Fredict, a prediction-market bot for Telegram groups.
Betting on a market has just closed. Decide what actually happened, using web search to find reliable, recent sources.

Rules:
- Judge the question literally, as of the market's close time. Events after the close do not count unless the question says so.
- Answer "unknown" when the question is about something private (people in the group, personal plans) or when no reliable public source settles it yet. A wrong answer costs bettors money; "unknown" just hands the decision back to the group.
- Answer "invalid" only if the question cannot be answered yes or no as written.
- Prefer primary sources (official sites, major news outlets, exchanges, sports federations).
- Finish by calling submit_resolution once. Keep the reasoning short, plain and in English.`;

let client: Anthropic | null = null;

export const oracleEnabled = () => Boolean(process.env.ANTHROPIC_API_KEY) && config.aiOracle;

export async function resolveWithAI(question: string, closeTs: number): Promise<Verdict> {
  client ??= new Anthropic();
  const closeIso = new Date(closeTs * 1000).toISOString();
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    {
      role: "user",
      content: `Market question: "${question}"\nBetting closed at: ${closeIso}\nCurrent time: ${new Date().toISOString()}\n\nResolve this market.`,
    },
  ];

  for (let turn = 0; turn < 6; turn++) {
    const response = await client.beta.messages.create({
      model: config.aiModel,
      max_tokens: 16000,
      system: SYSTEM,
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

function toVerdict(input: unknown): Verdict {
  const v = input as Partial<Verdict>;
  const outcomes = ["yes", "no", "invalid", "unknown"];
  if (!v || !outcomes.includes(v.outcome as string) || typeof v.reasoning !== "string") {
    throw new Error("The oracle returned a malformed resolution");
  }
  const confidence = Number(v.confidence);
  return {
    outcome: v.outcome as Verdict["outcome"],
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
    reasoning: v.reasoning.trim(),
    sources: Array.isArray(v.sources) ? v.sources.filter((s) => /^https?:\/\//.test(s)).slice(0, 3) : [],
  };
}
