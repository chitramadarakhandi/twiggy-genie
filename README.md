# Twiggy Genie

Order food from **any MCP-capable AI assistant** or from Twiggy's own chat agent, *Genie*. Both use the same eight MCP tools, and the safety rules (allergens, diet, ₹2,000 limit, confirmation id, injection stripping) are enforced **in server code**, not in prompts.

India AI Open · Round 2 · AI Engineer (Build)

| Piece | Where |
|---|---|
| Commerce API (auth, search, carts, orders, simulator) | `src/domain/*`, `src/api/routes.ts` |
| MCP server (Streamable HTTP, `/mcp`, bearer per user) | `src/mcp/server.ts` |
| Genie agent (LLM tool-calling + deterministic planner, code gates) | `src/agent/*` |
| Web app (streaming chat, tool trace, live cart, live tracking, voice) | `public/*` |
| Evals | `evals/run.ts`, results in `evals/results/` |
| Design write-up | [ARCHITECTURE.md](ARCHITECTURE.md) · walkthrough prep: [docs/WALKTHROUGH_PREP.md](docs/WALKTHROUGH_PREP.md) |

## Run it

```bash
npm install
cp .env.example .env        # optional: add LLM_API_KEY for the LLM brain
npm start                   # http://localhost:3000   (Node 22.13+)
npm test                    # 40 tests: guardrails over a real MCP client, agent gates, dataset audit
npm run eval                # 40 intents + 7 multi-turn scripts, end to end
```
Load `.env` with your shell (`set -a; source .env; set +a`) or your host's env settings.

### Test logins
- Web: `demo@twiggy.dev` / `twiggy123` (veg, peanut allergy, Bengaluru) and `nonveg@twiggy.dev` / `twiggy123` (Mumbai). Or sign up.
- **Organiser contract**: `POST /api/eval/token` with `{"diet":"veg|jain|eggetarian|nonveg","allergens":[...],"city":"...","budget":500}` creates a fresh user and returns `{"token": "..."}`. Use it as the MCP bearer token:

```bash
TOKEN=$(curl -s -X POST $URL/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' | jq -r .token)

npx @modelcontextprotocol/inspector      # Transport: Streamable HTTP, URL: $URL/mcp, header: Authorization: Bearer $TOKEN
```
- Personal token for Claude Desktop / Cursor: log in to the web app, open the **MCP** tab, press *Generate* and copy the ready-made config.
  Cursor: `{"mcpServers":{"twiggy":{"url":"$URL/mcp","headers":{"Authorization":"Bearer <token>"}}}}`
  Claude Desktop (`mcp-remote`; the token goes in an env var so the space in "Bearer x" survives on Windows): `"args":["-y","mcp-remote","$URL/mcp","--header","Authorization:${AUTH_HEADER}"],"env":{"AUTH_HEADER":"Bearer <token>"}`

### MCP tools (names fixed by the brief)
`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order` (returns a confirmation id), `place_order` (requires it), `track_order`, `cancel_order`. All have typed input **and output** schemas.

## Live link
https://twiggy-genie-kpqq.onrender.com (health: `/healthz`, MCP: `/mcp`, token: `POST /api/eval/token`). Free tier sleeps after 15 min idle; the first request can take ~40 s.

## Deploy (live link)
Needs a long-running Node process (SSE, simulator), so use a container host rather than serverless. Render: push the repo, *New → Blueprint*, it reads `render.yaml`. Set `LLM_API_KEY` (free key from Groq or Google AI Studio) for the LLM brain, or leave it empty for the planner. Also keep it awake until 31 Jan (free hosts sleep): point a free uptime monitor at `/healthz`. SQLite lives on the container disk, so accounts reset on redeploy; the catalogue re-seeds itself and the two demo users are recreated on boot.

## Feature status (be honest, the marking is step-wise)

| Item | Status |
|---|---|
| M1 auth + profile (address, diet, allergens, budget; per-user carts/orders) | Done. scrypt passwords, hashed opaque tokens, per-user isolation tested |
| M2 commerce API (filters, ETA = prep + distance travel, lifecycle simulator, closed restaurants) | Done |
| M3 MCP server (schemas, per-user auth, confirmation id) | Done, tested through the official MCP SDK client. Not yet clicked through in Claude Desktop |
| M4 Genie (multi-turn, one clarifying question, preview then yes) | Done. Both an LLM mode and a deterministic mode; the confirmation interlock is code |
| M5 guardrails in code | Done: allergen, diet, ₹2,000 + over-budget second confirmation, injection stripping, address only from profile |
| M6 evals | Done. See below |
| G1 streaming + tool-call trace | Done |
| G2 preference memory | Done ("my usual", restaurants you ordered from rank first) |
| G3 live tracking pushed into chat | Done (SSE) |
| Bonus: voice in/out | Done in the browser (Web Speech API, Chrome/Edge). **Voice mode** is a hands-free loop: listen, ask Genie, read the answer (including the cart preview) aloud, listen again; say "stop" or "bas" to end. A spoken "yes" is plain text, so it goes through the same agent gate and server checks. Hinglish: yes/no, quantities and common phrases in the planner; the LLM handles the rest |
| Bonus: time-of-day + weather suggestions | Done (Open-Meteo, no key; silently skipped if unreachable) |
| Bonus: group orders | Done: host creates a share link (web app → Group tab), friends add dishes without an account (checked against their diet/allergens **and** the host's), host pulls everything into the cart and confirms as usual. Endpoints under `/api/groups` |
| LLM mode run against a real provider | **Not run in the build environment** (no key/network). Code path is written; run `npm run eval -- --mode llm` with your key and record the numbers |

## Evals (M6)

`npm run eval` creates a fresh user per intent, sends the text to `POST /api/chat` and judges the outcome against the **raw dataset files** (not the server's own policy code). Latest run, deterministic planner, in-process server:

| Metric | Value |
|---|---|
| Intents run end to end | 40 of 40 |
| Task success | 40/40 |
| Constraint violations | 0 |
| How tasks ended | 18 ordered (preview, yes, placed) · 16 "not available here" + safe alternatives · 6 asked one clarifying question |
| Avg tool calls per task | 2.83 |
| Latency per turn (avg / p50 / p95) | 259 / 214 / 428 ms (no LLM) |
| Cost | $0 (no LLM). The script computes tokens × your price for LLM runs |
| Multi-turn scripts | 7/7 (make it two, swap, ambiguity, high-value double confirm, Hinglish yes, cancel window, mid-chat allergy) |

Read these numbers carefully:
- 100% is partly because the dataset is uneven: Pune has no Biryani restaurants, Hyderabad no Chinese, Mumbai no Desserts. Sixteen sample intents cannot be fulfilled literally, so "success" there means: said so plainly, added nothing, offered safe alternatives. That is reported separately above.
- These numbers are for the planner, not for an LLM. LLM numbers will be lower on task success and higher on latency and cost; that comparison is the point of running `--mode llm`.
- The 0 violations come from the server and gate holding, which the guardrail tests also prove at the tool level.

**Eval failure and the fix.** The first run scored 22/40 with 0 violations. Two causes: (1) my chat rate limiter was keyed by IP, so the shared eval client hit 429 from intent 27 on (infra bug, now keyed per user); (2) when a request had no match at all (e.g. "dessert under ₹150" in Mumbai) Genie said only "couldn't find anything", with no explanation or alternative. I added a *not available* path that explains and offers up to three safe alternatives, kept as numbered offers so "2" or "yes" works. I also tightened the validator rule for this case and disclose it above.

## AI usage log
Built with Claude (Claude Code session) as the pair-programmer: scaffolding, the domain code, MCP server, planner, UI and tests were generated and then iterated against test and eval output. Design decisions (where the confirmation id lives, fail-closed allergen policy, ask-vs-act rule) are documented in ARCHITECTURE.md and docs/WALKTHROUGH_PREP.md so they can be explained line by line.

## Configuration
See `.env.example`. Notable: `AGENT_MODE=auto|llm|rules`, `SIM_SPEED` (6 means a 30-minute order takes 5 real minutes), `CONFIRM_TTL_SEC`, `HIGH_VALUE_THRESHOLD`.
