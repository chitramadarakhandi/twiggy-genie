const code = new URLSearchParams(location.search).get("code") || "";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let who = null;
async function j(path, body) {
  const r = await fetch("/api/groups/" + code + path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
  const d = await r.json(); if (!r.ok) throw new Error(d.error?.message || "Failed"); return d;
}
async function summary() {
  try {
    const s = await j("");
    $("#hdr").textContent = `Add your dishes to the order from ${s.restaurant.name}. The host places the order.`;
    $("#sum").innerHTML = s.items.length ? s.items.map((i) => `${esc(i.member)}: ${i.quantity} × ${esc(i.name)} (₹${i.line_total})`).join("<br>") + `<br><b>Total so far ₹${s.total}</b>` : "Nothing yet.";
  } catch (e) { $("#hdr").textContent = e.message; $("#who").hidden = true; }
}
$("#who").onsubmit = async (e) => {
  e.preventDefault(); const f = Object.fromEntries(new FormData(e.target)); who = { name: f.name, diet: f.diet, allergens: f.allergens };
  try {
    const m = await j(`/menu`.replace("/menu", `/menu?diet=${encodeURIComponent(f.diet)}&allergens=${encodeURIComponent(f.allergens)}`));
    $("#menu").innerHTML = `<p class="note">${m.dishes.length} dishes safe for you (${m.hidden_for_you_count} hidden by diet/allergens).</p>` +
      m.dishes.map((d) => `<div class="line"><div>${esc(d.name)}<small>₹${d.price} · spice ${d.spice_level}/5 · ${d.veg_type}</small></div><button class="btn sm" data-id="${d.id}">Add</button></div>`).join("");
    document.querySelectorAll("[data-id]").forEach((b) => (b.onclick = async () => {
      try { $("#err").textContent = ""; await j("/items", { ...who, dish_id: b.dataset.id, quantity: 1 }); await summary(); } catch (er) { $("#err").textContent = er.message; }
    }));
  } catch (er) { $("#err").textContent = er.message; }
};
// the host's own page is refreshed by the friends adding items
summary(); setInterval(summary, 8000);
