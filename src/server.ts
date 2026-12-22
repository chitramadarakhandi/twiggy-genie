import express from "express";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { config, llmEnabled } from "./config.js";
import { db } from "./db.js";
import { seedDemoUsers } from "./domain/auth.js";
import { startSimulator } from "./domain/orders.js";
import { apiRouter } from "./api/routes.js";
import { chatRouter } from "./api/chat.js";
import { errorHandler } from "./api/http.js";
import { mcpHandler, mcpMethodNotAllowed } from "./mcp/server.js";

const here = dirname(fileURLToPath(import.meta.url));

export function createApp() {
  db();
  seedDemoUsers();
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Accept",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Expose-Headers": "Mcp-Session-Id",
      "X-Content-Type-Options": "nosniff",
    });
    if (req.method === "OPTIONS") return void res.status(204).end();
    next();
  });
  app.use(express.json({ limit: "100kb" }));

  app.get("/healthz", (_req, res) => res.json({ ok: true, restaurants: (db().prepare("SELECT COUNT(*) c FROM restaurants").get() as any).c }));
  app.post("/mcp", mcpHandler);
  app.get("/mcp", mcpMethodNotAllowed);
  app.delete("/mcp", mcpMethodNotAllowed);
  app.use("/api", apiRouter());
  app.use("/api", chatRouter());
  app.use("/api", (_req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "Unknown endpoint." } }));
  app.use(express.static(resolve(here, "..", "public")));
  app.use(errorHandler);
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createApp();
  startSimulator();
  app.listen(config.port, () => {
    console.log(`Twiggy Genie on :${config.port}  agent=${llmEnabled() ? "llm:" + config.llm.model : "rules"}  simSpeed=${config.simSpeed}x`);
  });
}
