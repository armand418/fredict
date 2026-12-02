// Ask the AI oracle about a question without touching the chain.
// Usage: npm run oracle -- "Did Bitcoin close above $100k on Dec 1 2026?"
import { config } from "../config.js";
import { oracleName, resolveWithAI } from "../oracle.js";

const question = process.argv.slice(2).join(" ").trim();
if (!question) {
  console.error('Usage: npm run oracle -- "your question"');
  process.exit(1);
}
if (!process.env.GEMINI_API_KEY && !process.env.ANTHROPIC_API_KEY) {
  console.error("Set GEMINI_API_KEY (free, https://aistudio.google.com/apikey) in bot/.env first.");
  process.exit(1);
}

console.log(`Asking ${oracleName()} (${config.aiModel || "default model"})...`);
const started = Date.now();
const verdict = await resolveWithAI(question, Math.floor(Date.now() / 1000));
console.log(JSON.stringify(verdict, null, 2));
console.log(`(${((Date.now() - started) / 1000).toFixed(1)}s)`);
