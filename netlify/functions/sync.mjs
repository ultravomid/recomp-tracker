// Recomp — cloud sync for dietapps.netlify.app
// One private copy of the diary lives in Netlify Blobs. Every device reads it,
// merges it with what it holds, and writes back. Writes only land on the version
// they were based on (etag check), so two phones can never overwrite each other blind.
//
// Needs: the environment variable SYNC_KEY (16+ characters) and @netlify/blobs in package.json.
// Endpoint: /api/sync
//   GET  ?meta=1        → { rev, at, dev, size }
//   GET                 → { rev, at, dev, doc }
//   PUT  { baseRev, doc, dev, snap } → { rev, at } or 409 { rev }
//   GET  ?hist=1        → { items: [{ key, rev, at, dev, size }] }
//   GET  ?hist=hist/000000012 → { rev, at, dev, doc }
import { getStore } from "@netlify/blobs";
import { createHash, timingSafeEqual } from "node:crypto";

const STORE = "recomp-sync";
const KEEP = 60;                 // earlier copies kept
const SNAP_EVERY = 30 * 60e3;    // at most one earlier copy per 30 minutes, unless asked
const MAX_BYTES = 5_500_000;     // Netlify Functions accept about 6 MB per request

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

function sameKey(given, wanted) {
  const a = createHash("sha256").update(String(given || "")).digest();
  const b = createHash("sha256").update(String(wanted)).digest();
  return timingSafeEqual(a, b);
}

function envKey() {
  try {
    const v = globalThis.Netlify?.env?.get?.("SYNC_KEY");
    if (v) return v;
  } catch {}
  return process.env.SYNC_KEY;
}

async function prune(store) {
  const { blobs } = await store.list({ prefix: "hist/" });
  const keys = blobs.map((b) => b.key).sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - KEEP))) await store.delete(k);
}

export default async (req) => {
  const wanted = envKey();
  if (!wanted || String(wanted).length < 16) return json(503, { error: "not_configured" });
  if (!sameKey(req.headers.get("x-sync-key"), wanted)) return json(401, { error: "bad_key" });

  const store = getStore({ name: STORE, consistency: "strong" });
  const url = new URL(req.url);

  if (req.method === "GET") {
    const hist = url.searchParams.get("hist");
    if (hist === "1") {
      const { blobs } = await store.list({ prefix: "hist/" });
      const items = [];
      for (const b of blobs) {
        const m = await store.getMetadata(b.key);
        if (m) items.push({ key: b.key, rev: m.metadata?.rev ?? null, at: m.metadata?.at ?? null, dev: m.metadata?.dev ?? null, size: m.metadata?.size ?? null });
      }
      items.sort((x, y) => (y.rev || 0) - (x.rev || 0));
      return json(200, { items });
    }
    if (hist) {
      if (!/^hist\/\d{9}$/.test(hist)) return json(400, { error: "bad_hist" });
      const r = await store.getWithMetadata(hist, { type: "json" });
      if (!r) return json(404, { error: "not_found" });
      return json(200, { rev: r.metadata?.rev ?? null, at: r.metadata?.at ?? null, dev: r.metadata?.dev ?? null, doc: r.data });
    }
    if (url.searchParams.get("meta") === "1") {
      const m = await store.getMetadata("db");
      if (!m) return json(200, { rev: 0 });
      return json(200, { rev: Number(m.metadata?.rev) || 0, at: m.metadata?.at ?? null, dev: m.metadata?.dev ?? null, size: m.metadata?.size ?? 0 });
    }
    const r = await store.getWithMetadata("db", { type: "json" });
    if (!r) return json(200, { rev: 0, doc: null });
    return json(200, { rev: Number(r.metadata?.rev) || 0, at: r.metadata?.at ?? null, dev: r.metadata?.dev ?? null, doc: r.data });
  }

  if (req.method === "PUT") {
    const text = await req.text();
    if (text.length > MAX_BYTES) return json(413, { error: "too_large" });
    let body;
    try { body = JSON.parse(text); } catch { return json(400, { error: "bad_json" }); }
    const doc = body && body.doc;
    if (!doc || typeof doc !== "object" || Array.isArray(doc) || typeof doc.logs !== "object" || !Array.isArray(doc.foods))
      return json(400, { error: "bad_doc" });

    const cur = await store.getWithMetadata("db", { type: "json" });
    const curRev = cur ? Number(cur.metadata?.rev) || 0 : 0;
    if ((Number(body.baseRev) || 0) !== curRev) return json(409, { error: "conflict", rev: curRev });

    const now = Date.now();
    const lastSnap = cur ? Number(cur.metadata?.snapAt) || 0 : 0;
    const snap = !!cur && (body.snap === true || now - lastSnap > SNAP_EVERY);
    const meta = {
      rev: curRev + 1,
      at: new Date(now).toISOString(),
      dev: String(body.dev || "").slice(0, 40),
      size: text.length,
      snapAt: snap ? now : lastSnap,
    };
    const res = await store.setJSON("db", doc, cur ? { metadata: meta, onlyIfMatch: cur.etag } : { metadata: meta, onlyIfNew: true });
    if (!res.modified) return json(409, { error: "conflict", rev: curRev });

    if (snap) {
      try {
        await store.setJSON(`hist/${String(curRev).padStart(9, "0")}`, cur.data, { metadata: { ...cur.metadata, rev: curRev } });
        await prune(store);
      } catch {}
    }
    return json(200, { rev: meta.rev, at: meta.at });
  }

  return json(405, { error: "method_not_allowed" });
};

export const config = { path: "/api/sync" };
