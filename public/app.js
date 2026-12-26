// Twiggy Genie web client: plain ES modules, no build step.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const inr = (n) => "₹" + Number(n).toLocaleString("en-IN");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/** Tiny, safe markdown: escape first, then **bold** and line breaks. */
const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\n/g, "<br>");

let token = null, me = null, busy = false, trackingOrder = null, trackAbort = null;
try { token = localStorage.getItem("twiggy_token"); } catch {}

async function api(path, opts = {}) {
  const r = await fetch("/api" + path, { method: opts.method || (opts.body ? "POST" : "GET"), headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error?.message || "Request failed"); e.code = j.error?.code; e.status = r.status; throw e; }
  return j;
}

// ------------------------------------------------------------------ auth
let authMode = "login";
$("#authForm").elements.city.innerHTML = CITIES.map((c) => `<option>${c}</option>`).join("");
$$("[data-auth]").forEach((b) => b.addEventListener("click", () => {
  authMode = b.dataset.auth;
  $$("[data-auth]").forEach((x) => x.classList.toggle("on", x === b));
  $("#auth").classList.toggle("signup", authMode === "signup");
  $("#authSubmit").textContent = authMode === "signup" ? "Create account" : "Log in";
  $("#authErr").textContent = "";
}));
$("#authForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  const body = authMode === "signup"
    ? { ...f, allergens: f.allergens.split(",").map((s) => s.trim()).filter(Boolean), budget: Number(f.budget) }
    : { email: f.email, password: f.password };
  try {
    const r = await api(authMode === "signup" ? "/auth/signup" : "/auth/login", { body });
    await startSession(r.token);
  } catch (err) { $("#authErr").textContent = err.message; }
});
async function demo(email) {
  try { const r = await api("/auth/login", { body: { email, password: "twiggy123" } }); await startSession(r.token); }
  catch { $("#authErr").textContent = "Demo accounts are not enabled on this server. Please sign up."; }
}
$("#demoVeg").onclick = () => demo("demo@twiggy.dev");
$("#demoNon").onclick = () => demo("nonveg@twiggy.dev");
$("#logout").onclick = async () => { try { await api("/auth/logout", { method: "POST" }); } catch {} token = null; try { localStorage.removeItem("twiggy_token"); } catch {} location.reload(); };

async function startSession(t) {
  token = t; try { localStorage.setItem("twiggy_token", t); } catch {}
  try { const r = await api("/me"); me = r.user; } catch { token = null; return show("auth"); }
  show("app"); renderWho(); renderProfile(); renderMcp(); renderGroup();
  const [, st] = await Promise.all([loadHistory(), api("/status").catch(() => ({}))]);
  $("#modePill").textContent = st.agent_mode === "llm" ? `LLM · ${st.model}` : "Rules planner (no LLM key)";
  $("#modePill").title = st.agent_mode === "llm" ? "Genie uses an LLM with tool calling; guardrails still run in code." : "No LLM key configured: a deterministic planner drives the same MCP tools.";
  refreshCart(); loadChips(); resumeTracking();
}
function show(w) { $("#auth").classList.toggle("hidden", w !== "auth"); $("#app").classList.toggle("hidden", w !== "app"); }
const renderWho = () => { $("#who").textContent = `${me.name} · ${me.diet}${me.allergens.length ? " · no " + me.allergens.join(", ").replace(/_/g, " ") : ""} · ${me.city}`; };

// ------------------------------------------------------------------ tabs
$$("[data-tab]").forEach((b) => b.addEventListener("click", () => selectTab(b.dataset.tab)));
function selectTab(t) { $$("[data-tab]").forEach((x) => x.classList.toggle("on", x.dataset.tab === t)); $$(".tabpane").forEach((p) => p.classList.toggle("hidden", p.id !== "tab-" + t)); }

// ------------------------------------------------------------------ chat
const msgs = $("#msgs");
const scroll = () => { msgs.scrollTop = msgs.scrollHeight; };
function addMsg(role, html) { const d = document.createElement("div"); d.className = "m " + role; d.innerHTML = html; msgs.appendChild(d); scroll(); return d; }
async function loadHistory() {
  msgs.innerHTML = "";
  try {
    const h = await api("/chat/history");
    if (!h.messages.length) throw 0;
    h.messages.forEach((m) => addMsg(m.role === "user" ? "user" : "bot", md(m.content)));
  } catch { addMsg("bot", md("Hi! I'm **Genie**. Tell me what you're craving, for example “spicy under ₹300 that arrives in 30 minutes”. I already know your diet and allergies, I'll show you a cart preview, and I only order after you say **yes**.")); }
}
async function loadChips() {
  try {
    const s = await api("/suggestions");
    $("#chips").innerHTML = s.chips.map((c) => `<button class="chip" type="button">${esc(c)}</button>`).join("");
    $$(".chip").forEach((c) => c.addEventListener("click", () => send(c.textContent)));
  } catch {}
}

$("#chatForm").addEventListener("submit", (e) => { e.preventDefault(); const v = $("#input").value.trim(); if (v) send(v); });
$("#resetChat").onclick = async () => { await api("/chat/reset", { method: "POST" }).catch(() => {}); await loadHistory(); };

async function send(text) {
  if (busy) return "";
  busy = true; $("#input").value = ""; $("#send").disabled = true;
  addMsg("user", esc(text));
  const bot = addMsg("bot", '<span class="typing"><i></i><i></i><i></i></span>');
  let body = "", textEl = null, trace = null, spoken = "";
  const ensure = () => { if (!textEl) { bot.innerHTML = ""; textEl = document.createElement("div"); bot.appendChild(textEl); } };
  const ensureTrace = () => { if (!trace) { const h = document.createElement("div"); h.className = "trace-h"; h.textContent = "Tool calls"; trace = document.createElement("div"); trace.className = "trace"; bot.append(h, trace); } return trace; };
  const toolEls = {};
  try {
    const r = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ message: text }) });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error?.message || "Chat failed"); }
    const reader = r.body.getReader(), dec = new TextDecoder(); let buf = "";
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, i); buf = buf.slice(i + 2);
        if (!frame.startsWith("data: ")) continue;
        const ev = JSON.parse(frame.slice(6));
        switch (ev.type) {
          case "text": ensure(); body += ev.text; spoken += ev.text; textEl.innerHTML = md(body); break;
          case "tool_call": { const el = document.createElement("div"); el.className = "tool"; el.innerHTML = `<details><summary><span class="n">${esc(ev.name)}</span> <span>${esc(JSON.stringify(ev.args)).slice(0, 110)}</span><span class="r">…</span></summary><pre>${esc(JSON.stringify(ev.args, null, 2))}</pre></details>`; ensureTrace().appendChild(el); toolEls[ev.id] = el; break; }
          case "tool_result": { const el = toolEls[ev.id]; if (el) { el.querySelector(".r").textContent = (ev.ok ? "✓ " : ev.blocked_by === "agent_gate" ? "⛔ blocked by agent gate: " : "⛔ blocked by server guardrail: ") + ev.summary; if (!ev.ok) el.classList.add("fail"); } break; }
          case "cart": renderCart(ev.cart); break;
          case "preview": ensure(); bot.appendChild(previewCard(ev.preview));  if (ev.preview.requires_explicit_override) spoken += " This needs a second confirmation."; break;
          case "order": renderOrder(ev.order); if (ev.order.status === "PLACED") { selectTab("order"); startTracking(ev.order.order_id); } break;
          case "notice": addMsg("sys", esc(ev.text)); break;
        }
        scroll();
      }
    }
    if (!textEl) { ensure(); textEl.textContent = "…"; }
    if ($("#speak").checked && spoken && !voiceMode) speak(spoken);
  } catch (e) { bot.innerHTML = esc("Sorry, " + e.message); spoken = "Sorry, something went wrong."; }
  busy = false; $("#send").disabled = false; if (!voiceMode) $("#input").focus(); loadChips();
  return spoken;
}

function previewCard(p) {
  const d = document.createElement("div"); d.className = "pv";
  d.innerHTML = `<h4>Order preview · ${esc(p.restaurant.name)}</h4>${p.items.map((i) => `<div class="row"><span>${i.quantity} × ${esc(i.name)}</span><span>${inr(i.line_total)}</span></div>`).join("")}
    <div class="row tot"><span>Total</span><span>${inr(p.total)}</span></div>
    <div class="note">Arrives in ~${p.eta_minutes} min · ${esc(p.delivery_address)}</div>
    ${p.requires_explicit_override ? `<div class="warn">⚠️ Needs a second confirmation (${p.override_reasons.map((r) => r.toLowerCase().replace(/_/g, " ")).join(", ")}).</div>` : ""}
    <div class="acts"><button class="btn primary sm" type="button">Yes, place it</button><button class="btn sm" type="button">Change something</button></div>`;
  const [y, n] = $$("button", d);
  y.onclick = () => send("yes"); n.onclick = () => { $("#input").focus(); $("#input").placeholder = "e.g. make it two, or swap for something less spicy"; };
  return d;
}

// ------------------------------------------------------------------ cart / order panels
async function refreshCart() { try { renderCart(await api("/cart")); } catch {} }
function renderCart(c) {
  const el = $("#tab-cart");
  if (!c || c.is_empty || !c.items?.length) { el.innerHTML = '<div class="empty">Your cart is empty.<br>Ask Genie for something tasty.</div>'; return; }
  el.innerHTML = `<div class="note" style="margin:0 0 6px">From <b>${esc(c.restaurant?.name ?? "")}</b></div>` +
    c.items.map((i) => `<div class="line"><div>${i.quantity} × ${esc(i.name)}<small>${i.veg_type} · spice ${i.spice_level}/5 · ${i.prep_minutes} min prep</small></div><div>${inr(i.line_total)}</div></div>`).join("") +
    `<div class="sum"><span>Total</span><span>${inr(c.total)}</span></div><div class="note">ETA ~${c.eta_minutes} min · delivery free</div>` +
    (c.over_budget ? `<div class="note warn">Over your budget of ${inr(c.budget)}: I'll ask you to confirm twice.</div>` : "") +
    (c.issues?.length ? `<div class="note warn">${c.issues.map(esc).join("<br>")}</div>` : "");
}
const STAGES = [["PLACED", "Order placed"], ["ACCEPTED", "Restaurant accepted"], ["PREPARING", "Being prepared"], ["OUT_FOR_DELIVERY", "Out for delivery"], ["DELIVERED", "Delivered"]];
function renderOrder(o) {
  const el = $("#tab-order"); if (!o) return;
  const idx = STAGES.findIndex((s) => s[0] === o.status);
  const steps = o.status === "CANCELLED"
    ? `<li class="done">Order placed</li><li class="cancel">Cancelled${o.cancel_reason ? " · " + esc(o.cancel_reason) : ""}</li>`
    : STAGES.map((s, i) => `<li class="${i < idx || o.status === "DELIVERED" ? "done" : i === idx ? "now" : ""}">${s[1]}</li>`).join("");
  el.innerHTML = `<div><b>${esc(o.order_id)}</b> · ${esc(o.restaurant.name)}</div><div class="note" style="margin:2px 0 0">${o.items.map((i) => `${i.quantity} × ${esc(i.name)}`).join(", ")} · ${inr(o.total)}</div>
    <ul class="steps">${steps}</ul>${o.status !== "DELIVERED" && o.status !== "CANCELLED" ? `<div class="note">About ${o.minutes_remaining} min to go${o.can_cancel ? "" : " · can no longer be cancelled"}</div>` : ""}
    ${o.can_cancel ? '<button class="btn sm" id="cancelBtn" type="button">Cancel order</button>' : ""}`;
  const cb = $("#cancelBtn"); if (cb) cb.onclick = () => send("cancel my order");
}

// live order tracking over SSE, pushed into the chat (G3)
async function startTracking(orderId) {
  if (trackingOrder === orderId) return;
  trackAbort?.abort(); trackingOrder = orderId; trackAbort = new AbortController();
  let last = "PLACED";
  try {
    const r = await fetch(`/api/orders/${orderId}/stream`, { headers: { Authorization: "Bearer " + token }, signal: trackAbort.signal });
    const reader = r.body.getReader(), dec = new TextDecoder(); let buf = "";
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = frame.split("\n").find((l) => l.startsWith("data: ")); if (!line) continue;
        const o = JSON.parse(line.slice(6)); renderOrder(o);
        if (o.status !== last) {
          last = o.status;
          const label = { ACCEPTED: "✅ The restaurant accepted your order", PREPARING: "👩‍🍳 Your food is being prepared", OUT_FOR_DELIVERY: "🛵 Out for delivery", DELIVERED: "🎉 Delivered. Enjoy!", CANCELLED: "❌ Order cancelled" }[o.status];
          if (label) { addMsg("sys", `${esc(o.order_id)}: ${label}`); if ($("#speak").checked || voiceMode) speak(label.replace(/^\S+\s/, "")); }
        }
      }
    }
  } catch (e) { if (e.name !== "AbortError") console.warn("tracking stream ended", e); }
  trackingOrder = null;
}
async function resumeTracking() {
  try {
    const { orders } = await api("/orders");
    const active = orders.find((o) => o.status !== "DELIVERED" && o.status !== "CANCELLED");
    if (active) { renderOrder(active); startTracking(active.order_id); } else if (orders[0]) renderOrder(orders[0]);
    else $("#tab-order").innerHTML = '<div class="empty">No orders yet.</div>';
  } catch {}
}

// ------------------------------------------------------------------ profile
function renderProfile() {
  $("#tab-profile").innerHTML = `<form id="pf">
    <label>Name<input name="name" value="${esc(me.name)}"></label>
    <div class="row2"><label>City<select name="city">${CITIES.map((c) => `<option ${c === me.city ? "selected" : ""}>${c}</option>`).join("")}</select></label>
    <label>Diet<select name="diet">${[["veg", "Vegetarian"], ["nonveg", "Non-veg"], ["jain", "Jain"], ["eggetarian", "Eggetarian"]].map(([v, l]) => `<option value="${v}" ${v === me.diet ? "selected" : ""}>${l}</option>`).join("")}</select></label></div>
    <label>Allergens<input name="allergens" value="${esc(me.allergens.join(", ").replace(/_/g, " "))}" placeholder="peanut, dairy"></label>
    <div class="row2"><label>Budget (₹)<input name="budget" type="number" min="50" value="${me.budget}"></label><label>Address<input name="address" value="${esc(me.address)}"></label></div>
    <button class="btn ghost sm" type="button" id="geo" style="margin-top:8px">Use my location for ETAs</button>
    <button class="btn primary wide" type="submit">Save profile</button><div class="note" id="pfMsg"></div></form>`;
  let coords = null;
  $("#geo").onclick = () => navigator.geolocation?.getCurrentPosition((p) => { coords = { lat: p.coords.latitude, lng: p.coords.longitude }; $("#pfMsg").textContent = "Location captured. Save to apply."; }, () => { $("#pfMsg").textContent = "Couldn't read your location; ETAs use your city centre."; });
  $("#pf").onsubmit = async (e) => {
    e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
    try {
      const r = await api("/me", { method: "PUT", body: { ...f, budget: Number(f.budget), allergens: f.allergens.split(",").map((s) => s.trim()).filter(Boolean), ...(coords ?? {}) } });
      me = r.user; renderWho(); $("#pfMsg").textContent = "Saved. Guardrails now use these settings."; refreshCart();
    } catch (err) { $("#pfMsg").textContent = err.message; }
  };
}

// ------------------------------------------------------------------ group orders (bonus)
let groupCode = null;
function renderGroup() {
  $("#tab-group").innerHTML = `<p class="note" style="margin-top:0">Start a shared link: friends add their own dishes (checked against their diet/allergens and yours). Then you check out and confirm as usual.</p>
    <label style="font-size:13px;font-weight:600">Pick a restaurant<select id="grRest"><option value="">Loading restaurants…</option></select></label>
    <button class="btn primary wide" id="grStart" type="button">Create group link</button><div id="grOut" class="note"></div>`;
  api("/restaurants?limit=25&sort_by=rating").then((r) => {
    $("#grRest").innerHTML = r.restaurants.map((x) => `<option value="${esc(x.id)}">${esc(x.name)} · ${esc(x.cuisine)} · ★${x.rating}</option>`).join("") || `<option value="">No open restaurants</option>`;
  }).catch(() => { $("#grRest").innerHTML = `<option value="">Could not load restaurants</option>`; });
  $("#grStart").onclick = async () => {
    try {
      if (!$("#grRest").value) return ($("#grOut").textContent = "Pick a restaurant first.");
      const g = await api("/groups", { body: { restaurant_id: $("#grRest").value } }); groupCode = g.code;
      const link = location.origin + g.share_path;
      $("#grOut").innerHTML = `Share: <a href="${esc(link)}" target="_blank" rel="noopener">${esc(link)}</a><div id="grSum"></div><button class="btn sm" id="grPull" type="button" style="margin-top:8px">Add everyone's items to my cart</button>`;
      const poll = async () => { try { const s = await api("/groups/" + groupCode); $("#grSum").innerHTML = s.items.length ? s.items.map((i) => `${esc(i.member)}: ${i.quantity} × ${esc(i.name)}`).join("<br>") + `<br><b>₹${s.total}</b>` : "Waiting for friends…"; } catch {} };
      poll(); const t = setInterval(() => (groupCode ? poll() : clearInterval(t)), 6000);
      $("#grPull").onclick = async () => { try { const r = await api(`/groups/${groupCode}/checkout`, { method: "POST" }); groupCode = null; renderCart(r.cart); selectTab("cart"); addMsg("sys", "Group items are in your cart. Say “yes” after the preview, or ask for a preview."); send("show my cart"); } catch (e) { $("#grOut").textContent = e.message; } };
    } catch (e) { $("#grOut").textContent = e.message; }
  };
}

// ------------------------------------------------------------------ MCP connect
function renderMcp() {
  const url = location.origin + "/mcp";
  $("#tab-mcp").innerHTML = `<p class="note" style="margin-top:0">Use these same tools from Claude Desktop, Cursor or MCP Inspector. Your token is personal; generating a new one revokes the old one.</p>
    <div class="tok"><input id="tokOut" readonly placeholder="Click generate"><button class="btn sm" id="genTok" type="button">Generate</button></div>
    <div class="note">Endpoint: <code>${esc(url)}</code> (Streamable HTTP, <code>Authorization: Bearer …</code>)</div>
    <pre class="code" id="snips">Generate a token to see ready-to-paste configs.</pre>`;
  $("#genTok").onclick = async () => {
    const r = await api("/me/mcp-token", { method: "POST" }); $("#tokOut").value = r.token;
    $("#snips").textContent = `# MCP Inspector\nnpx @modelcontextprotocol/inspector   # Transport: Streamable HTTP, URL: ${url}, header Authorization: Bearer ${r.token}\n\n# Cursor  (~/.cursor/mcp.json)\n{"mcpServers":{"twiggy":{"url":"${url}","headers":{"Authorization":"Bearer ${r.token}"}}}}\n\n# Claude Desktop  (claude_desktop_config.json)\n{"mcpServers":{"twiggy":{"command":"npx","args":["-y","mcp-remote","${url}","--header","Authorization:\${AUTH_HEADER}"],"env":{"AUTH_HEADER":"Bearer ${r.token}"}}}}`;
  };
}

// ------------------------------------------------------------------ voice (bonus): browser speech in / speech out
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;
if (!SR) { $("#mic").title = "Voice input isn't supported in this browser (try Chrome)"; $("#mic").disabled = true; }
$("#mic").onclick = () => {
  if (!SR) return;
  if (rec) { rec.stop(); return; }
  rec = new SR(); rec.lang = $("#voiceLang").value; rec.interimResults = true; rec.maxAlternatives = 1;
  $("#mic").classList.add("rec");
  rec.onresult = (e) => { const t = [...e.results].map((r) => r[0].transcript).join(" "); $("#input").value = t; if (e.results[e.results.length - 1].isFinal) { rec.stop(); send(t); } };
  rec.onend = () => { $("#mic").classList.remove("rec"); rec = null; };
  rec.onerror = () => { $("#mic").classList.remove("rec"); rec = null; };
  rec.start();
};
const clean = (t) => t.replace(/₹/g, " rupees ").replace(/[*_`#•>]/g, " ").replace(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 500);
function speak(t) {
  return new Promise((res) => {
    if (!window.speechSynthesis || !t) return res();
    const u = new SpeechSynthesisUtterance(clean(t)); u.lang = $("#voiceLang").value;
    const v = speechSynthesis.getVoices().find((x) => x.lang === u.lang) || speechSynthesis.getVoices().find((x) => x.lang.startsWith(u.lang.slice(0, 2)));
    if (v) u.voice = v;
    u.onend = u.onerror = () => res();
    speechSynthesis.cancel(); speechSynthesis.speak(u);
  });
}

// Voice mode: hands-free conversation. listen -> send to Genie -> read the answer aloud -> listen again.
// Safety is unchanged: a spoken "yes" is just text, so it goes through the same agent gate and server checks.
let voiceMode = false, vrec = null;
const vstate = (t, cls = "") => { const el = $("#voiceBar"); el.className = "voicebar " + cls; $("#vtext").textContent = t; };
function listenOnce() {
  return new Promise((res) => {
    let final = "", done = false; const fin = (v) => { if (!done) { done = true; vrec = null; res(v); } };
    const r = (vrec = new SR()); r.lang = $("#voiceLang").value; r.interimResults = true; r.continuous = false;
    r.onresult = (e) => { final = [...e.results].map((x) => x[0].transcript).join(" "); $("#input").value = final; vstate("Listening: " + final, "listen"); };
    r.onerror = (e) => fin(e.error === "not-allowed" || e.error === "service-not-allowed" ? null : "");
    r.onend = () => fin(final.trim());
    try { r.start(); } catch { fin(""); }
  });
}
async function voiceLoop() {
  let silent = 0;
  while (voiceMode) {
    vstate("Listening… say what you'd like to eat", "listen");
    const heard = await listenOnce();
    if (!voiceMode) break;
    if (heard === null) { addMsg("sys", "Microphone permission is blocked. Allow it in the browser and try again."); break; }
    if (!heard) { if (++silent >= 3) { await speak("I didn't hear anything, so I'm pausing voice mode."); break; } continue; }
    silent = 0;
    if (/^(stop|exit|quit|bye|goodbye|bas|band karo|ruko)\b/i.test(heard)) { await speak("Okay, voice mode off."); break; }
    vstate("Thinking…", "think"); $("#input").value = "";
    const reply = await send(heard);
    if (!voiceMode) break;
    vstate("Speaking…", "speak"); await speak(reply);
  }
  stopVoiceMode();
}
function stopVoiceMode() { voiceMode = false; try { vrec?.abort(); } catch {} speechSynthesis?.cancel(); $("#voiceBar").classList.add("hidden"); $("#voiceBtn").classList.remove("on"); $("#voiceBtn").textContent = "🎧 Voice mode"; }
$("#voiceBtn").onclick = () => {
  if (voiceMode) return stopVoiceMode();
  if (!SR || !window.speechSynthesis) return addMsg("sys", "Voice conversation needs Chrome or Edge (speech recognition + speech synthesis).");
  voiceMode = true; $("#voiceBar").classList.remove("hidden"); $("#voiceBtn").classList.add("on"); $("#voiceBtn").textContent = "⏹ End voice mode";
  speechSynthesis.getVoices(); speak("Hi, I'm Genie. Tell me what you'd like to eat.").then(() => voiceMode && voiceLoop());
};
$("#vstop").onclick = stopVoiceMode;

// ------------------------------------------------------------------ boot
(async () => {
  if (token) { try { await startSession(token); return; } catch {} }
  show("auth");
})();
