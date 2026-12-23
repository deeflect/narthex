import type { Purpose } from "./api";

const known: Record<string, [family: string, purpose: Purpose]> = {
  "OAI-SearchBot": ["OpenAI", "search"],
  GPTBot: ["OpenAI", "training"],
  "ChatGPT-User": ["OpenAI", "answering"],
  "Claude-SearchBot": ["Anthropic", "search"],
  "Claude-User": ["Anthropic", "answering"],
  ClaudeBot: ["Anthropic", "training"],
  ClaudeCode: ["Anthropic", "answering"],
  PerplexityBot: ["Perplexity", "search"],
  "Perplexity-User": ["Perplexity", "answering"],
  "Google-Extended": ["Google", "training"],
  Googlebot: ["Google", "search"],
  "Applebot-Extended": ["Apple", "training"],
  Bingbot: ["Bing", "search"],
  Cursor: ["Cursor", "answering"],
  ShapBot: ["Parallel", "search"],
  "Shap-User": ["Parallel", "answering"],
  KeenableBot: ["Keenable", "search"],
  ExaSearchBot: ["Exa", "search"],
  "meta-webindexer": ["Meta", "search"],
  "meta-externalagent": ["Meta", "training"],
};
/** Undefined for OtherBot and Browser/Unknown. */
export const familyOf = (actor: string): string | undefined => known[actor]?.[0];
export const purposeOf = (actor: string): Purpose => known[actor]?.[1] ?? "search";

/** People sent back: where they came from, and whose agent that is. */
export const engines: Record<string, [name: string, family: string]> = {
  "chatgpt.com": ["ChatGPT", "OpenAI"],
  "perplexity.ai": ["Perplexity", "Perplexity"],
  "claude.ai": ["Claude", "Anthropic"],
  "gemini.google.com": ["Gemini", "Google"],
  "copilot.microsoft.com": ["Copilot", "Bing"],
  "you.com": ["You.com", "You.com"],
  "phind.com": ["Phind", "Phind"],
};
