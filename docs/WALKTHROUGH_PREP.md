# Walkthrough prep (read this and open the code alongside)

You must be able to explain every file. Suggested order: `src/domain/policy.ts` → `src/domain/orders.ts` → `src/mcp/server.ts` → `src/agent/gate.ts` → `src/agent/rules.ts` → `evals/run.ts`.

## 1. Why does the confirmation id live in code?
See ARCHITECTURE.md. Short version: prompts are suggestions, code is a guarantee. The id is bound to the exact cart the user saw (hash), user, time (5 min) and is single use. Show `previewOrder` (creates it) and `placeOrder` (the five checks inside one IMMEDIATE transaction). Demo: add item, preview, add another item, call place_order: `CART_CHANGED`. Tests: `tests/mcp-guardrails.test.ts` → "confirmation flow".

## 2. How does the agent decide to ask versus act?
Anchor test in `hasAnchor()` (`rules.ts`) and the system prompt rule 2 (`llm.ts`). Ask only on: no anchor, nothing to edit, unknown restaurant. Rationale: wrong guesses are cheap because the preview + yes is a checkpoint; extra questions cost a turn each. Examples to try: "something nice" (asks), "make it two" on an empty cart (asks), "spicy under 300" (acts), "order from Spice House 7" (asks: no such restaurant, offers Spice Kitchen 79 etc.).

## 3. One eval failure and what I changed
First run 22/40. (a) Rate limiter keyed by IP rejected requests from intent 27 on; keyed per user now. (b) For requests with no match in the city (no Desserts in Mumbai, no Biryani in Pune, no Chinese in Hyderabad) the answer was a bare "couldn't find anything". Added the not-available path with alternatives and numbered offers. Be upfront that the validator accepts an honest "not available + alternatives" for those cases, and that the README splits outcomes by type.

## Questions to expect
- *Where is the allergen check and what if the tag is wrong?* `checkDish` in `policy.ts`; tags plus name keywords, fail closed; dataset audit test.
- *How are prompt injections handled?* Sanitised at the data boundary (`sanitize.ts`, applied at seed), delivery address cannot be set by tools, confirmation gate does not trust text, tests assert no leaked needles.
- *Why does Genie use MCP instead of calling functions?* Same path as external assistants, so one behaviour to test; `mcpSession.ts`.
- *What breaks at scale?* SQLite single writer, in-memory rate limiter, per-request MCP server creation (cheap but unpooled).
- *What did the AI write vs you?* Be honest, then show you can modify something live (e.g. change `HIGH_VALUE_THRESHOLD`, watch the test flip).

## Before you submit (checklist)
- Push the repo (public, created after 21 Dec 12 AM) and **commit across the remaining days**; do not rewrite dates.
- Deploy, set `LLM_API_KEY`, run `npm run eval -- --url https://YOUR_APP --mode llm`, paste the real numbers into the README table.
- Open the live link in an incognito window; try the MCP Inspector with a token from `/api/eval/token`; try Claude Desktop or Cursor once.
- No secrets in the repo (`.env` is git-ignored).
