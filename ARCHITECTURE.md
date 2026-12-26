# Architecture

```mermaid
flowchart LR
  subgraph Clients
    CD[Claude Desktop / Cursor / MCP Inspector]
    WEB[Genie web app<br/>chat, trace, cart, tracking]
    ORG[Organisers' test agent]
  end
  CD -- "POST /mcp  Bearer token" --> MCP
  ORG -- "POST /mcp  Bearer token" --> MCP
  WEB -- "POST /api/chat (SSE)" --> GENIE
  WEB -- "REST /api/*" --> API
  GENIE["Genie agent<br/>LLM loop or rules planner<br/>+ code gates"] -- "MCP client over HTTP, user's token" --> MCP
  MCP["MCP server (8 tools)<br/>typed schemas"] --> DOM
  API["REST adapter"] --> DOM
  subgraph DOM[Domain layer: single source of truth]
    POL[policy: allergen, diet, fail closed]
    CAT[catalog: search, menu, ETA]
    CART[cart]
    ORD[orders: preview, confirm, place, cancel]
    SAN[sanitize: injection stripping]
  end
  DOM --> DB[(SQLite)]
  SIM[Order simulator<br/>pure function of time] --> DB
  ORD -. SSE events .-> WEB
```

**One domain layer, two thin adapters.** REST and MCP both call the same functions in `src/domain`, so a rule cannot exist in one door and be missing in the other. Genie does not call the domain directly for commerce: it is an MCP *client* of this same server, authenticated as the user, exactly like Claude Desktop.

## Data model (SQLite via `node:sqlite`)

| Table | Purpose / key columns |
|---|---|
| `users` | id, email, scrypt hash, **diet**, **allergens** (JSON), custom allergen words, city, address, lat/lng, **budget**, is_eval |
| `tokens` | sha256(token) only, user_id, kind (`session`/`mcp`/`eval`), expiry. Raw tokens are never stored |
| `restaurants`, `dishes` | seeded from the dataset on boot. Restaurants keep the raw description and a **sanitised** one (+ flag) |
| `carts`, `cart_items` | one cart per user, one restaurant per cart |
| `confirmations` | id, user_id, **cart_hash**, snapshot, total, override_reasons, expires_at, superseded, used_at, order_id |
| `orders`, `order_events` | items snapshot, totals, address snapshot, status, per-stage due timestamps; event log |
| `conversations` | per-user chat history and agent state (pending preview, session constraints, offers) |

Every user-owned row is keyed by `user_id` and every query filters by it, so another user's order or confirmation id returns NOT_FOUND / CONFIRMATION_INVALID.

## The guardrail stack (defence in depth)

1. **Server tools (last line, cannot be bypassed by any client).**
   - `add_to_cart` runs `checkDish(profile, dish)`: dataset allergen tags **plus** keywords in the dish name (fail closed), diet rules (veg = veg only; eggetarian = no non-veg; jain = veg and `jain_friendly`). It also rejects closed or out-of-area restaurants.
   - `search_restaurants` / `get_menu` never return unsafe dishes. They return `blocked_matches` so the assistant can *explain* a refusal without offering the dish.
   - `place_order` needs a valid `confirmation_id` (below) and re-validates every line, so a profile change between preview and order is caught.
   - Above ₹2,000, over the profile budget, or over the user's stated cap: the preview is flagged `requires_explicit_override` and `place_order` fails with `OVERRIDE_REQUIRED` unless `confirm_override=true`.
   - Delivery address is always the saved profile address; no tool accepts one.
   - Restaurant text is sanitised before it leaves the database (sentence-level injection patterns removed, record flagged `description_sanitized`).
2. **Agent gates (`src/agent/gate.ts`), run before any tool call leaves Genie, for LLM and planner alike.**
   - `place_order` is allowed only if a preview was shown in an *earlier* turn, the id is exactly the previewed one, the user's *current* message is a plain yes (edits like "yes but make it two" are not), and, for overrides, a second yes in a later turn happened. The code, not the model, sets `confirm_override`.
   - `add_to_cart` may only use dish ids that tools actually returned in this chat (no hallucinated ids) and must satisfy request-level constraints ("I'm vegetarian today", "no peanuts").
   - A cap like "under ₹300" is carried into `preview_order(max_total)` by code.
3. **Model prompt.** Describes the rules, but nothing depends on it.

### Why the confirmation id lives in code
A prompt can be talked out of "always ask first" by a restaurant description, a clever user message, or a model slip. An id minted by `preview_order` is **bound to what the user saw**: it is single-use, expires in 5 minutes, belongs to one user, is superseded by any newer preview, and embeds a hash of the cart (restaurant, dishes, quantities, prices, address). Any cart change after the preview makes it `CART_CHANGED`. The id is burned in the same `BEGIN IMMEDIATE` transaction that inserts the order, so a double submit cannot double-order. Because it is enforced at the tool boundary, it protects Genie *and* any third-party assistant.

## Ask versus act (Genie)
- **Act** when the request has an anchor: a dish, cuisine, category, restaurant or at least one hard constraint. Acting is cheap and reversible because nothing is ordered before a preview and a yes.
- **Ask exactly one question** when there is no anchor ("something nice"), when an edit has nothing to edit ("make it two" with an empty cart), or when a named restaurant does not exist (it offers the closest names). The next message is merged with the original request.
- **Refuse + offer** when everything matching is blocked or unavailable: explain why, add nothing, offer up to 3 safe numbered alternatives.

## Order lifecycle simulator
Each order stores due timestamps for ACCEPTED (5% of ETA), PREPARING (12%), OUT_FOR_DELIVERY (prep time) and DELIVERED (ETA), scaled by `SIM_SPEED`. Status is a pure function of the clock, applied lazily on read and by a 1 s ticker that records each transition and emits SSE events, so it survives restarts. `cancel_order` works only in PLACED/ACCEPTED.

ETA = dish `prep_minutes` (max over the cart) + travel, where travel = 3 min handoff + 2.4 min/km from the restaurant's lat/lng to the user's address (city centre unless the browser location is saved). Delivery radius 15 km; delivery is free (the dataset has no fee model), so totals equal what users cap.

## Trade-offs and what I would do next
- **SQLite on an ephemeral disk**: zero setup and atomic transactions, but accounts vanish on redeploy. Next: Postgres (Neon) behind the same `db()` helpers.
- **Stateless MCP (one server per request)**: simplest and horizontally safe; costs the SSE notification channel, which no tool here needs. Live tracking uses a separate REST SSE endpoint.
- **Fail-closed allergens** can hide dishes the dataset tags as safe if the *name* implies an allergen. The dataset audit test shows this currently changes nothing; it is a safety net for future data.
- **Rules planner** is intentionally narrow (one dish per request; extras via "add …"). It exists for zero-cost fallback and reproducible evals; the LLM covers open-ended phrasing.
- **In-memory rate limiter** is per process. Next: Redis and per-token quotas.
- **Group orders**: friends are guests, so each item is validated against the stricter of the friend's and the host's profile; checkout reuses `addToCart`, so every normal guardrail and the preview/confirmation flow still apply. A friend can never place an order.
- **Not built**: payments, real geocoding.
