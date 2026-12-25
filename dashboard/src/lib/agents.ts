import type { Purpose } from "./api";

const known: Record<string, [family: string, purpose: Purpose]> = {
  "OAI-SearchBot": ["OpenAI", "search"],
  GPTBot: ["OpenAI", "training"],
  "ChatGPT-User": ["OpenAI", "answering"],
  Codex: ["OpenAI", "answering"],
  "Claude-SearchBot": ["Anthropic", "search"],
  "Claude-User": ["Anthropic", "answering"],
  "Claude-Agent": ["Anthropic", "answering"],
  ClaudeBot: ["Anthropic", "training"],
  ClaudeCode: ["Anthropic", "answering"],
  PerplexityBot: ["Perplexity", "search"],
  "Perplexity-User": ["Perplexity", "answering"],
  "Google-Extended": ["Google", "training"],
  GoogleOther: ["Google", "training"],
  Googlebot: ["Google", "search"],
  "Applebot-Extended": ["Apple", "training"],
  Applebot: ["Apple", "search"],
  Bingbot: ["Bing", "search"],
  Cursor: ["Cursor", "answering"],
  OpenCode: ["OpenCode", "answering"],
  ShapBot: ["Parallel", "search"],
  "Shap-User": ["Parallel", "answering"],
  KeenableBot: ["Keenable", "search"],
  ExaSearchBot: ["Exa", "search"],
  ExaUser: ["Exa", "answering"],
  "meta-webindexer": ["Meta", "search"],
  "meta-externalagent": ["Meta", "training"],
  Amazonbot: ["Amazon", "training"],
  "Amzn-SearchBot": ["Amazon", "search"],
  "Amzn-User": ["Amazon", "answering"],
  RiverBot: ["River", "training"],
  ElevenlabsCrawler: ["ElevenLabs", "training"],
  DuckAssistBot: ["DuckDuckGo", "answering"],
  Bravebot: ["Brave", "search"],
  YouBot: ["You.com", "search"],
  LinkupBot: ["Linkup", "search"],
  "Andi-SearchBot": ["Andi", "search"],
  GrokBot: ["xAI", "search"],
  PetalBot: ["Huawei", "training"],
  "Verified:AI Crawler": ["Other AI", "training"],
  "Verified:AI Search": ["Other AI", "search"],
  "Verified:AI Assistant": ["Other AI", "answering"],
};
const sigFamilies: [pattern: RegExp, family: string][] = [
  [/^(?:web-bot-auth\.cloudflare-browser-rendering-[a-z0-9-]+\.workers\.dev|(?:[^.]+\.)*cloudflare\.com)$/, "Cloudflare"],
  [/^(?:(?:[^.]+\.)*openai\.com|chatgpt\.com)$/, "OpenAI"],
  [/^(?:(?:[^.]+\.)*anthropic\.com|claude\.ai)$/, "Anthropic"],
  [/^(?:[^.]+\.)*perplexity\.ai$/, "Perplexity"],
  [/^(?:[^.]+\.)*google\.com$/, "Google"],
  [/^(?:[^.]+\.)*bing\.com$/, "Bing"],
];
const sigFamily = (host: string) => sigFamilies.find(([re]) => re.test(host))?.[1] ?? host;
/** Undefined for OtherBot and Browser/Unknown. */
export const familyOf = (actor: string): string | undefined => known[actor]?.[0] ?? (actor.startsWith("sig:") ? sigFamily(actor.slice(4)) : undefined);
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
