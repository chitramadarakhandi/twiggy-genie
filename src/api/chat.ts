import { Router } from "express";
import { config, llmEnabled } from "../config.js";
import { usualOrders } from "../domain/orders.js";
import { loadConversation, resetConversation } from "../agent/state.js";
import { runTurn } from "../agent/genie.js";
import { h, rateLimit, requireAuth } from "./http.js";

// ---- time-of-day + weather suggestions (bonus). Open-Meteo needs no API key; failures are silent.
const weatherCache = new Map<string, { at: number; v: { temp_c: number; rainy: boolean } | null }>();
async function weather(lat: number, lng: number) {
  const key = `${lat.toFixed(1)},${lng.toFixed(1)}`;
  const c = weatherCache.get(key);
  if (c && Date.now() - c.at < 15 * 60_000) return c.v;
  let v: { temp_c: number; rainy: boolean } | null = null;
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,weather_code`, { signal: AbortSignal.timeout(2500) });
    const j: any = await r.json();
    const code = j.current.weather_code as number;
    v = { temp_c: Math.round(j.current.temperature_2m), rainy: (code >= 51 && code <= 67) || (code >= 80 && code <= 99) };
  } catch { v = null; }
  weatherCache.set(key, { at: Date.now(), v });
  return v;
}

export function chatRouter(): Router {
  const r = Router();

  r.get("/status", (_req, res) => res.json({
    agent_mode: llmEnabled() ? "llm" : "rules", model: llmEnabled() ? config.llm.model : null,
    features: { auth: true, commerce_api: true, mcp: true, genie: true, streaming: true, tool_trace: true, preference_memory: true, live_tracking_sse: true, voice: "browser", hinglish: true, time_weather_suggestions: true, group_orders: false },
  }));

  r.get("/suggestions", requireAuth, h(async (req) => {
    const u = req.user;
    const hr = new Date(Date.now() + 5.5 * 3600_000).getUTCHours();
    const part = hr < 11 ? "morning" : hr < 16 ? "afternoon" : hr < 19 ? "evening" : hr < 23 ? "night" : "late night";
    const w = await weather(u.lat, u.lng);
    const chips: string[] = [];
    const usual = usualOrders(u);
    if (usual) chips.push("My usual");
    if (w?.rainy) chips.push("Something hot and spicy for the rain");
    else if (w && w.temp_c >= 32) chips.push("A cool dessert under 200");
    const byPart: Record<string, string[]> = {
      morning: ["South Indian breakfast under 250", "Something light and healthy"],
      afternoon: ["A light lunch under 300", "Biryani for lunch"],
      evening: ["Spicy street food snack under 200", "Something sweet"],
      night: ["Dinner under 350 that arrives in 40 minutes", "Biryani for two"],
      "late night": ["A dessert under 150", "Something quick, under 30 minutes"],
    };
    chips.push(...byPart[part]!);
    return { daypart: part, weather: w, chips: chips.slice(0, 4), greeting: `Good ${part === "late night" ? "evening" : part}, ${u.name.split(" ")[0]}!` };
  }));

  r.get("/chat/history", requireAuth, h((req) => {
    const s = loadConversation(req.user.id);
    return {
      messages: s.messages.filter((m: any) => (m.role === "user" || (m.role === "assistant" && m.content)) && !m.tool_calls).map((m: any) => ({ role: m.role, content: m.content })),
      pending: s.state.pending ? { total: s.state.pending.total } : null,
    };
  }));
  r.post("/chat/reset", requireAuth, h((req) => { resetConversation(req.user.id); return { ok: true }; }));

  /** Streaming chat over SSE. Events: text | tool_call | tool_result | cart | preview | order | notice | done */
  r.post("/chat", requireAuth, rateLimit("chat", 60, 60_000, (req: any) => req.user.id), async (req: any, res) => {
    const text = String(req.body?.message ?? "").trim();
    if (!text) return void res.status(400).json({ error: { code: "EMPTY", message: "Say something first." } });
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    let open = true;
    res.on("close", () => { open = false; });
    const send = (e: unknown) => { if (open) res.write(`data: ${JSON.stringify(e)}\n\n`); };
    try {
      await runTurn(req.user, text, send, { streamDelayMs: 14 });
    } catch (e: any) {
      console.error("chat turn failed", e);
      send({ type: "text", text: "Sorry, something went wrong on my side. Please try again." });
      send({ type: "done", mode: "rules", usage: { prompt_tokens: 0, completion_tokens: 0, llm_calls: 0 }, tool_calls: 0 });
    }
    res.end();
  });
  return r;
}
