/** Central configuration. Everything tunable comes from env vars with safe defaults. */
const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) ? n : d;
};

export const config = {
  port: num(process.env.PORT, 3000),
  /** SQLite file. Use ":memory:" in tests. */
  dbPath: process.env.DB_PATH ?? "./data/twiggy.db",
  /** Public base URL (used in docs / MCP config snippets). */
  publicUrl: process.env.PUBLIC_URL ?? "",

  /** Order simulator: simulated minutes per real minute (6 => a 30 min order takes 5 real minutes). */
  simSpeed: num(process.env.SIM_SPEED, 6),
  /** Confirmation ids expire after this many seconds. */
  confirmTtlSec: num(process.env.CONFIRM_TTL_SEC, 300),
  /** Orders above this total (INR) need a second explicit confirmation. */
  highValueThreshold: num(process.env.HIGH_VALUE_THRESHOLD, 2000),
  /** Delivery radius in km. */
  maxDeliveryKm: num(process.env.MAX_DELIVERY_KM, 15),
  /** Cart limits. */
  maxQtyPerLine: 50,
  maxItemsPerCart: 100,
  /** Rider speed model used for ETA: handoff minutes + minutes per km. */
  travelHandoffMin: 3,
  travelMinPerKm: 2.4,

  sessionTtlDays: 30,
  mcpTokenTtlDays: 90,
  evalTokenTtlDays: 90,
  enableEvalToken: (process.env.ENABLE_EVAL_TOKEN ?? "1") !== "0",
  enableDevEndpoints: (process.env.ENABLE_DEV_ENDPOINTS ?? "0") === "1",
  seedDemoUsers: (process.env.SEED_DEMO_USERS ?? "1") !== "0",

  llm: {
    /** Any OpenAI-compatible chat-completions endpoint (Groq, OpenRouter, Gemini's OpenAI endpoint, ...). */
    baseUrl: (process.env.LLM_BASE_URL ?? "https://api.groq.com/openai/v1").replace(/\/$/, ""),
    apiKey: process.env.LLM_API_KEY ?? "",
    model: process.env.LLM_MODEL ?? "llama-3.3-70b-versatile",
    /** USD per 1M tokens, for the eval cost column. */
    priceInPerM: num(process.env.LLM_PRICE_IN_PER_M, 0.59),
    priceOutPerM: num(process.env.LLM_PRICE_OUT_PER_M, 0.79),
    maxToolRounds: 8,
  },
  /** "auto" => LLM when LLM_API_KEY is set, otherwise the deterministic planner. */
  agentMode: (process.env.AGENT_MODE ?? "auto") as "auto" | "llm" | "rules",
};

export const llmEnabled = () => config.agentMode === "llm" || (config.agentMode === "auto" && !!config.llm.apiKey);
