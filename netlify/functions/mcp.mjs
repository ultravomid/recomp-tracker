// Diet App — konektor baca-saja untuk Claude dan Jadwal Harian Recomp.
//
// Address to add in Claude (Customize > Connectors > Add custom connector):
//     https://<your-site>/api/mcp
//
// It reads the same private copy that sync.mjs keeps in Netlify Blobs and never writes to it.
// Sign-in is a small OAuth page on this site: it asks once for the sync key (SYNC_KEY in Netlify).
// Change SYNC_KEY and every access given here ends at once.
//
// Put this file next to sync.mjs in netlify/functions/. No new package is needed.
import { getStore } from "@netlify/blobs";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const STORE = "recomp-sync";
const MCP = "/api/mcp";
const TZ = "Asia/Jakarta";
const DAY1 = "2026-11-29";
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const CALLBACKS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];
const CODE_TTL = 3 * 60;               // seconds
const ACCESS_TTL = 12 * 3600;
const REFRESH_TTL = 180 * 86400;
const MAX_FOODS = 1500;                // food entries listed per answer, newest days first

const TOOL = {
  name: "get_diet_log",
  title: "Catatan Diet App",
  description:
    "Read-only. What the owner recorded in the Diet App, per day: every food entry with its amount and nutrition, the day's calories, protein, carbs, fat and fibre, calories per meal, " +
    "morning weight, waist, steps, sleep, workouts, and every Karada or InBody scan. " +
    "A day without food is a day not logged, not a fast; low totals are often incomplete logs. The answer is always the diary as it is now: what is missing was deleted or never logged. Ask for a short range when you only need recent days. " +
    "Keys: k kcal, p/c/f/fb grams of protein/carbs/fat/fibre, n food items, m [meal, kcal], i [position in m, food, kcal, protein, carbs, fat, amount, fibre g, sodium mg, sugar g, and for a merged menu what it holds as [food, amount, kcal, protein, carbs, fat]], kg weight, wt time weighed, " +
    "wst waist cm, st steps, sl hours of sleep, act active kcal from a watch, fast/busy day flags, w [workout, minutes, kcal, type].",
  inputSchema: {
    type: "object",
    properties: {
      from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "First day, YYYY-MM-DD. Default " + DAY1 + "." },
      to: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Last day, YYYY-MM-DD. Default today." },
    },
    additionalProperties: false,
  },
  annotations: { title: "Catatan Diet App", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

/* ---------- small helpers ---------- */
const b64 = (x) => Buffer.from(x).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const isLocal = (host) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);

function json(status, body, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}
function same(a, b) {
  const h = (v) => createHash("sha256").update(String(v ?? "")).digest();
  return timingSafeEqual(h(a), h(b));
}
function envKey() {
  try {
    const v = globalThis.Netlify?.env?.get?.("SYNC_KEY");
    if (v) return String(v);
  } catch {}
  return process.env.SYNC_KEY || "";
}
function originOf(req) {
  const u = new URL(req.url);
  return (isLocal(u.host) ? u.protocol : "https:") + "//" + u.host;
}

/* ---------- signed, stateless tokens (the secret comes from SYNC_KEY) ---------- */
const mac = (text, key) => createHmac("sha256", createHmac("sha256", key).update("recomp-mcp-v1").digest()).update(text).digest();
function seal(obj, key) {
  const p = b64(JSON.stringify(obj));
  return p + "." + b64(mac(p, key));
}
function unseal(tok, key, kind) {
  const [p, s, extra] = String(tok || "").split(".");
  if (!p || !s || extra !== undefined) return null;
  const want = mac(p, key), got = Buffer.from(s, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const o = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    return o && o.t === kind && Number(o.x) > now() ? o : null;
  } catch {
    return null;
  }
}
function tokens(key, resource, client) {
  const n = () => randomBytes(9).toString("base64url");
  return {
    access_token: seal({ t: "a", r: resource, c: client, x: now() + ACCESS_TTL, n: n() }, key),
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: seal({ t: "r", r: resource, c: client, x: now() + REFRESH_TTL, n: n() }, key),
    scope: "read",
  };
}

/* ---------- discovery ---------- */
const resourceMeta = (o) => ({
  resource: o + MCP,
  resource_name: "Diet App",
  authorization_servers: [o],
  bearer_methods_supported: ["header"],
  scopes_supported: ["read"],
});
const serverMeta = (o) => ({
  issuer: o,
  authorization_endpoint: o + MCP + "/authorize",
  token_endpoint: o + MCP + "/token",
  registration_endpoint: o + MCP + "/register",
  response_types_supported: ["code"],
  response_modes_supported: ["query"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  token_endpoint_auth_methods_supported: ["none"],
  code_challenge_methods_supported: ["S256"],
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
  scopes_supported: ["read"],
});

/* ---------- sign-in page ---------- */
const CSS = `
:root{--bg:#f4f5fa;--card:#fff;--ink:#171a2b;--mut:#5d6380;--line:#dfe2ee;--pri:#3b45c9;--on:#fff;--bad:#b3261e;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--bg:#0b0e17;--card:#151a29;--ink:#eef0fa;--mut:#a3a9c4;--line:#2a3148;--pri:#8f9bff;--on:#0b0e17;--bad:#ff9d94;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);
font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:max(20px,env(safe-area-inset-top)) 16px max(20px,env(safe-area-inset-bottom))}
main{width:100%;max-width:420px;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:24px}
h1{font-size:21px;line-height:1.25;margin:0 0 8px;text-wrap:balance}p{margin:0 0 14px;color:var(--mut)}b{color:var(--ink)}
ul{margin:0 0 18px;padding-left:20px;color:var(--mut)}li{margin:3px 0}
label{display:block;font-weight:600;margin-bottom:6px}input[type=password],input[type=text]{width:100%;font:16px/1.3 ui-monospace,Menlo,monospace;color:var(--ink);
background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:12px 13px}
.hint{font-size:13.5px;margin:7px 0 0}.err{color:var(--bad);font-weight:600;margin:0 0 12px}
.row{display:flex;flex-direction:row-reverse;gap:10px;margin-top:18px}.row button{flex:1;font-family:inherit;font-size:16px;font-weight:600;line-height:1.1;border-radius:12px;padding:14px;border:1px solid var(--line);background:transparent;color:var(--ink);cursor:pointer}
.lnk{font:inherit;padding:0;border:0;background:none;color:var(--pri);text-decoration:underline;cursor:pointer}
.row button.ok{background:var(--pri);border-color:var(--pri);color:var(--on)}:focus-visible{outline:3px solid var(--pri);outline-offset:2px}[hidden]{display:none!important}`;
function page(status, body, script) {
  const nonce = randomBytes(16).toString("base64");
  return new Response(
    `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><title>Hubungkan Claude ke Diet App</title><style>${CSS}</style></head><body><main>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'self' https://claude.ai https://claude.com; base-uri 'none'; frame-ancestors 'none'`,
      },
    },
  );
}
const stopPage = (text) => page(400, `<h1>Permintaan tidak dikenali</h1><p>${esc(text)}</p><p>Mulai lagi dari Claude: buka Customize, lalu Connectors, lalu tekan Connect di Diet App.</p>`);

const ASK = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"];
function checkAsk(q, o) {
  if (!CALLBACKS.includes(q.redirect_uri)) return "Alamat balik bukan milik Claude.";
  if (q.response_type !== "code") return "Jenis permintaan tidak didukung.";
  if (!q.client_id) return "Nama aplikasi tidak ada.";
  if (q.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge)) return "Pengaman PKCE tidak ada.";
  if (q.resource && q.resource.replace(/\/+$/, "") !== o + MCP) return "Alamat konektor tidak cocok dengan situs ini.";
  return "";
}
/* the Diet App keeps its own sync key in this browser, so it can be filled in for the owner */
const FILL = `(function(){var i=document.getElementById("key"),n=document.getElementById("found"),w=document.getElementById("typed");if(!i||i.dataset.bad)return;
try{var c=JSON.parse(localStorage.getItem("recomp.sync")||"{}");if(c&&c.key&&String(c.key).length>=16){i.value=c.key;n.hidden=false;w.hidden=true;}}catch(e){}
var b=document.getElementById("other");if(b)b.addEventListener("click",function(){i.value="";n.hidden=true;w.hidden=false;i.focus();});})();`;
function askPage(q, bad) {
  return page(
    bad ? 401 : 200,
    `<h1>Izinkan Claude membaca Diet App?</h1>
<p>Claude (claude.ai) dan halaman Jadwal Harian Recomp akan bisa <b>membaca</b>:</p>
<ul><li>makanan yang kamu catat: nama, jumlah, kalori, dan gizinya</li><li>berat, pinggang, langkah, tidur, latihan</li><li>hasil ukur Karada atau InBody</li></ul>
<p>Tidak ada yang bisa diubah atau dihapus dari sana.</p>
<form method="post" action="${MCP}/authorize">
${ASK.map((k) => `<input type="hidden" name="${k}" value="${esc(q[k])}">`).join("")}
${bad ? `<p class="err" role="alert">${esc(bad)}</p>` : ""}
<div id="found" hidden><b>Kunci ditemukan di peramban ini.</b><p class="hint">Cukup tekan Izinkan. Bukan kuncimu? <button type="button" class="lnk" id="other">Isi kunci lain</button></p></div>
<div id="typed"><label for="key">Sync key</label><input id="key" name="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required${bad ? ' data-bad="1" autofocus' : ""}>
<p class="hint">Di Diet App: More, Data, Cloud sync, lalu Copy key. Tempel di sini.</p></div>
<div class="row"><button class="ok" name="go" value="yes">Izinkan</button><button name="go" value="no" formnovalidate>Batal</button></div></form>`,
    FILL,
  );
}
function back(q, o, extra) {
  const u = new URL(q.redirect_uri);
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
  if (q.state) u.searchParams.set("state", q.state);
  u.searchParams.set("iss", o);
  return new Response(null, { status: 303, headers: { location: u.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}
async function authorize(req, o, key) {
  const src = req.method === "POST" ? new URLSearchParams(await req.text()) : new URL(req.url).searchParams;
  const q = Object.fromEntries(ASK.map((k) => [k, (src.get(k) || "").slice(0, 2000)]));
  const no = checkAsk(q, o);
  if (no) return stopPage(no);
  if (req.method !== "POST") return askPage(q);
  if (src.get("go") === "no") return back(q, o, { error: "access_denied" });
  if (!same((src.get("key") || "").trim(), key)) {
    await wait(700);
    return askPage(q, "Kunci itu tidak sama dengan SYNC_KEY di Netlify. Salin ulang dari Diet App.");
  }
  const code = seal({ t: "c", h: q.code_challenge, u: q.redirect_uri, c: q.client_id, r: o + MCP, x: now() + CODE_TTL, n: randomBytes(9).toString("base64url") }, key);
  return back(q, o, { code });
}

/* ---------- token and registration endpoints ---------- */
async function token(req, o, key) {
  const f = new URLSearchParams(await req.text());
  const bad = (error, error_description) => json(400, { error, error_description }, { pragma: "no-cache" });
  const res = f.get("resource");
  if (res && res.replace(/\/+$/, "") !== o + MCP) return bad("invalid_target", "Unknown resource");
  if (f.get("grant_type") === "authorization_code") {
    const c = unseal(f.get("code"), key, "c"), v = f.get("code_verifier") || "";
    if (!c || c.r !== o + MCP) return bad("invalid_grant", "The code is wrong or has expired");
    if (f.get("redirect_uri") && f.get("redirect_uri") !== c.u) return bad("invalid_grant", "redirect_uri does not match");
    if (f.get("client_id") && f.get("client_id") !== c.c) return bad("invalid_grant", "client_id does not match");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(v) || createHash("sha256").update(v).digest("base64url") !== c.h) return bad("invalid_grant", "PKCE check failed");
    return json(200, tokens(key, c.r, c.c), { pragma: "no-cache" });
  }
  if (f.get("grant_type") === "refresh_token") {
    const r = unseal(f.get("refresh_token"), key, "r");
    if (!r || r.r !== o + MCP) return bad("invalid_grant", "Sign in again");
    return json(200, tokens(key, r.r, r.c), { pragma: "no-cache" });
  }
  return bad("unsupported_grant_type", "Use authorization_code or refresh_token");
}
async function register(req) {
  let b = null;
  try { b = await req.json(); } catch {}
  const uris = Array.isArray(b?.redirect_uris) ? b.redirect_uris.map(String) : [];
  const ok = uris.filter((u) => CALLBACKS.includes(u));
  if (!ok.length) return json(400, { error: "invalid_redirect_uri", error_description: "Only Claude's callback address is accepted" });
  return json(201, {
    client_id: "c-" + randomBytes(12).toString("base64url"),
    client_id_issued_at: now(),
    client_name: String(b.client_name || "Claude").slice(0, 80),
    redirect_uris: ok,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
}

/* ---------- the diary, summed per day ---------- */
const pos = (v) => v != null && v !== "" && Number.isFinite(+v) && +v > 0;
const r1 = (v) => Math.round((+v || 0) * 10) / 10;
const txt = (v, n) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d);
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const minutes = (w) => (+w.min || 0) + (Array.isArray(w.ex) ? w.ex : []).filter((e) => e && e.kind === "cardio").reduce((a, e) => a + (+e.min || 0), 0);

const mealOf = (e) => txt(e.meal, 24) || "Snack";
/* "150 g", "2 egg", "1 portion" */
function amount(e) {
  const q = Math.round((+e.qty || 0) * 100) / 100;
  return q > 0 ? q + " " + (txt(e.unitLb, 20) || (e.mode === "g" ? "g" : "portion")) : "";
}
/* what a merged menu holds, scaled to the amount eaten: [[food, amount, kcal, protein, carbs, fat]] */
function partsOf(e, foods) {
  const own = Array.isArray(e.parts) && e.parts.length ? e.parts : foods.get(e.foodId);
  const list = (Array.isArray(own) ? own : []).filter((p) => p && typeof p === "object").slice(0, 20);
  if (!list.length) return null;
  const sum = list.reduce((a, p) => a + (+p.k || 0), 0);
  const k = e.mode === "unit" && +e.qty > 0 ? +e.qty : sum > 0 && +e.kcal > 0 ? +e.kcal / sum : 1;
  return list.map((p) => [txt(p.n, 60) || "Food", pos(p.g) ? Math.round(p.g * k) + " g" : (k === 1 ? txt(p.q, 24) : ""), Math.round((+p.k || 0) * k), r1((+p.p || 0) * k), r1((+p.c || 0) * k), r1((+p.f || 0) * k)]);
}
function foodOut(e, m, foods) {
  const o = [m, txt(e.name, 60) || "Food", Math.round(+e.kcal || 0), r1(e.pro), r1(e.carb), r1(e.fat), amount(e), r1(e.fib), Math.round(+e.sod || 0), r1(e.sug)];
  const parts = partsOf(e, foods);
  if (parts) o.push(parts);
  return o;
}
function dayOut(L, scans, foods) {
  const o = {}, food = Array.isArray(L?.food) ? L.food.filter(Boolean) : [];
  if (food.length) {
    const z = { k: 0, p: 0, c: 0, f: 0, fb: 0 }, per = Object.create(null);
    for (const e of food) {
      z.k += +e.kcal || 0; z.p += +e.pro || 0; z.c += +e.carb || 0; z.f += +e.fat || 0; z.fb += +e.fib || 0;
      const m = mealOf(e);
      per[m] = (per[m] || 0) + (+e.kcal || 0);
    }
    o.k = Math.round(z.k); o.p = r1(z.p); o.c = r1(z.c); o.f = r1(z.f); o.fb = r1(z.fb); o.n = food.length;
    o.m = Object.entries(per).map(([m, k]) => [m, Math.round(k)]);
    const at = Object.keys(per);
    o.i = food.slice(0, 60).map((e) => foodOut(e, at.indexOf(mealOf(e)), foods));
  } else if (L) o.n = 0;
  const s = scans[scans.length - 1];
  if (pos(L?.weight)) { o.kg = Math.round(L.weight * 100) / 100; if (L.wt) o.wt = String(L.wt).slice(0, 5); }
  else if (pos(s?.weight)) { o.kg = Math.round(s.weight * 100) / 100; if (s.time) o.wt = String(s.time).slice(0, 5); }
  const wa = pos(L?.waist) ? L.waist : s?.waist;
  if (pos(wa)) o.wst = r1(wa);
  if (pos(L?.steps)) o.st = Math.round(L.steps);
  if (pos(L?.sleep?.min)) o.sl = Math.round(L.sleep.min / 15) / 4;
  if (pos(L?.active)) o.act = Math.round(L.active);
  if (L?.fast) o.fast = 1;
  if (L?.busy) o.busy = 1;
  const work = Array.isArray(L?.work) ? L.work.filter(Boolean) : [];
  if (work.length) o.w = work.slice(0, 8).map((w) => [String(w.name || "Session").slice(0, 40), Math.round(minutes(w)), Math.round(+w.kcal || 0), w.type === "lift" ? "lift" : "cardio"]);
  return Object.keys(o).some((k) => !(k === "n" && o.n === 0)) ? o : null;
}
async function diary(from, to) {
  const store = getStore({ name: STORE, consistency: "strong" });
  const r = await store.getWithMetadata("db", { type: "json" });
  const doc = r?.data || {}, logs = doc.logs && typeof doc.logs === "object" ? doc.logs : {};
  const scans = (Array.isArray(doc.scans) ? doc.scans : [])
    .filter((s) => s && isDay(s.date) && s.date >= from && s.date <= to && pos(s.weight))
    .sort((a, b) => (a.date + (a.time || "")).localeCompare(b.date + (b.time || "")));
  const foods = new Map((Array.isArray(doc.foods) ? doc.foods : []).filter((f) => f && f.id && Array.isArray(f.parts) && f.parts.length).map((f) => [f.id, f.parts]));
  const days = {};
  for (const d of [...new Set([...Object.keys(logs), ...scans.map((s) => s.date)])].filter((d) => isDay(d) && d >= from && d <= to).sort()) {
    const o = dayOut(logs[d], scans.filter((s) => s.date === d), foods);
    if (o) days[d] = o;
  }
  let room = MAX_FOODS;
  for (const d of Object.keys(days).sort().reverse()) {
    if (!days[d].i) continue;
    room -= days[d].i.length;
    if (room < 0) delete days[d].i; // the day keeps its totals
  }
  const meas = scans.map((s) => {
    const m = { d: s.date, src: String(s.src || "Scan").slice(0, 30), kg: Math.round(s.weight * 100) / 100 };
    if (s.time) m.tm = String(s.time).slice(0, 5);
    if (pos(s.bf)) m.bf = r1(s.bf);
    if (pos(s.vf)) m.vf = Math.round(s.vf);
    if (pos(s.musc)) m.smp = r1(s.musc);
    if (pos(s.bodyAge)) m.ba = Math.round(s.bodyAge);
    if (pos(s.rmr)) m.rmr = Math.round(s.rmr);
    if (pos(s.bmi)) m.bmi = r1(s.bmi);
    if (pos(s.waist)) m.wst = r1(s.waist);
    return m;
  });
  return { recompSync: 1, app: "Recomp", v: 9, at: new Date().toISOString(), rev: Number(r?.metadata?.rev) || 0, saved: r?.metadata?.at ?? null, from, to, days, meas };
}

/* ---------- MCP over plain JSON (no session, nothing kept between calls) ---------- */
async function rpc(m) {
  const id = m?.id, ok = (result) => ({ jsonrpc: "2.0", id, result }), err = (code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") return m && "result" in Object(m) ? null : err(-32600, "Invalid request");
  if (id === undefined) return null; // a notification
  if (m.method === "initialize") {
    const v = m.params?.protocolVersion;
    return ok({
      protocolVersion: VERSIONS.includes(v) ? v : VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: { name: "diet-app", title: "Diet App", version: "1.2.0" },
      instructions: "Read-only diary of the owner's own food, weight and training. Many days are logged only partly: weigh the scale trend above logged calories.",
    });
  }
  if (m.method === "ping") return ok({});
  if (m.method === "tools/list") return ok({ tools: [TOOL] });
  if (m.method === "tools/call") {
    if (m.params?.name !== TOOL.name) return err(-32602, "Unknown tool: " + String(m.params?.name).slice(0, 60));
    const a = m.params.arguments ?? {}, from = a.from ?? DAY1, to = a.to ?? today();
    if (!isDay(from) || !isDay(to)) return err(-32602, "from and to must be YYYY-MM-DD");
    try {
      return ok({ content: [{ type: "text", text: JSON.stringify(await diary(from, to)) }], isError: false });
    } catch (e) {
      console.error("diary", e);
      return ok({ content: [{ type: "text", text: "Diet App data could not be read just now. Try again in a minute." }], isError: true });
    }
  }
  return err(-32601, "Method not found: " + m.method.slice(0, 60));
}
async function mcp(req, o, key) {
  const h = req.headers.get("authorization") || "", given = /^Bearer\s+(.+)$/i.exec(h)?.[1]?.trim() || "";
  const t = given ? unseal(given, key, "a") : null;
  if (!(t && t.r === o + MCP) && !(given && same(given, key)))
    return json(401, { error: "invalid_token", error_description: "Sign in to read this diary" }, {
      "www-authenticate": `Bearer ${given ? 'error="invalid_token", ' : ""}resource_metadata="${o}/.well-known/oauth-protected-resource${MCP}", scope="read"`,
    });
  if (req.method !== "POST") return json(405, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed" } }, { allow: "POST" });
  const text = await req.text();
  if (text.length > 100_000) return json(413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } });
  let body;
  try { body = JSON.parse(text); } catch { return json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
  const list = Array.isArray(body) ? body.slice(0, 20) : [body], ver = req.headers.get("mcp-protocol-version");
  if (ver && !VERSIONS.includes(ver) && !list.some((m) => m?.method === "initialize"))
    return json(400, { jsonrpc: "2.0", id: null, error: { code: -32000, message: `Bad Request: Unsupported protocol version (supported versions: ${VERSIONS.join(", ")})` } });
  const out = [];
  for (const m of list) { const r = await rpc(m); if (r) out.push(r); }
  if (!out.length) return new Response(null, { status: 202 });
  return json(200, Array.isArray(body) ? out : out[0]);
}

export default async (req) => {
  const o = originOf(req), p = new URL(req.url).pathname.replace(/\/+$/, "");
  if (p.startsWith("/.well-known/oauth-protected-resource")) return json(200, resourceMeta(o));
  if (p === "/.well-known/oauth-authorization-server") return json(200, serverMeta(o));
  const key = envKey();
  if (key.length < 16) return json(503, { error: "not_configured", error_description: "Set SYNC_KEY in Netlify and deploy again" });
  if (p === MCP) return mcp(req, o, key);
  if (p === MCP + "/authorize" && (req.method === "GET" || req.method === "POST")) return authorize(req, o, key);
  if (p === MCP + "/token" && req.method === "POST") return token(req, o, key);
  if (p === MCP + "/register" && req.method === "POST") return register(req);
  return json(p.startsWith(MCP + "/") ? 405 : 404, { error: "not_found" });
};

export const config = {
  path: [
    "/api/mcp",
    "/api/mcp/authorize",
    "/api/mcp/token",
    "/api/mcp/register",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/api/mcp",
    "/.well-known/oauth-authorization-server",
  ],
};
