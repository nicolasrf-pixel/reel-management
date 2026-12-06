import { DurableObject } from "cloudflare:workers";

// Reel Management: guarda los datos compartidos (guiones, comentarios, equipo, notas de día)
// en un Durable Object con SQLite. Lo que escribe Anita lo ve Nico y al revés.
// La página y las fuentes las sirve Cloudflare desde ./public.

const PATH = /^(guiones|comentarios|equipo|dias)\/[A-Za-z0-9_.:-]{1,80}$/;
const MAX_BODY = 200 * 1024;

export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, body TEXT NOT NULL, updated INTEGER NOT NULL)");
  }
  all() {
    const docs = {};
    for (const row of this.sql.exec("SELECT path, body FROM docs")) docs[row.path] = JSON.parse(row.body);
    return docs;
  }
  put(path, body) {
    this.sql.exec(
      "INSERT INTO docs (path, body, updated) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET body = excluded.body, updated = excluded.updated",
      path, body, Date.now()
    );
  }
  remove(path) {
    this.sql.exec("DELETE FROM docs WHERE path = ?", path);
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

// Logos de marca: se piden a sus sitios oficiales una vez y quedan en caché 24 horas.
const LOGOS = {
  "/img/disperso-logo.webp": "https://estudiodisperso.com/img/logo-720.webp",
};

async function logo(request, ctx, upstream) {
  const cache = caches.default;
  const hit = await cache.match(request);
  if (hit) return hit;
  let up;
  try { up = await fetch(upstream); } catch (e) { return new Response("logo no disponible", { status: 502 }); }
  const type = up.headers.get("content-type") || "";
  if (!up.ok || !type.startsWith("image/")) return new Response("logo no disponible", { status: 502 });
  const res = new Response(up.body, { headers: { "content-type": type, "cache-control": "public, max-age=86400" } });
  ctx.waitUntil(cache.put(request, res.clone()));
  return res;
}


// ---- Vista previa de referencias (título e imagen de un link) ----
function okUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const h = u.hostname.toLowerCase();
    if (!h.includes(".") || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || h.startsWith("[") || /^[\d.]+$/.test(h)) return null;
    return u;
  } catch (e) { return null; }
}
const UA = "Mozilla/5.0 (compatible; facebookexternalhit/1.1; +http://www.facebook.com/externalhit_uagent.php) Chrome/124 Safari/537.36";
function decode(t) {
  return String(t || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(+d)).replace(/\s+/g, " ").trim();
}
function metas(html) {
  const out = {};
  for (const tag of html.match(/<meta\s[^>]*>/gi) || []) {
    const key = (tag.match(/(?:property|name)\s*=\s*["']([^"']+)["']/i) || [])[1];
    const val = (tag.match(/content\s*=\s*"([^"]*)"/i) || tag.match(/content\s*=\s*'([^']*)'/i) || [])[1];
    if (key && val && !(key.toLowerCase() in out)) out[key.toLowerCase()] = decode(val);
  }
  const t = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  if (t) out["_title"] = decode(t[1]);
  return out;
}
async function readText(res, max) {
  const r = res.body.getReader(), dec = new TextDecoder(); let n = 0, text = "";
  while (n < max) { const { done, value } = await r.read(); if (done) break; n += value.length; text += dec.decode(value, { stream: true }); if (/<\/head>/i.test(text)) break; }
  try { await r.cancel(); } catch (e) {}
  return text;
}
function ytId(raw) {
  try {
    const u = new URL(raw), h = u.hostname.replace(/^www\.|^m\./, "");
    let id = "";
    if (h === "youtu.be") id = u.pathname.slice(1).split("/")[0];
    else if (h === "youtube.com") id = u.pathname.startsWith("/shorts/") || u.pathname.startsWith("/embed/") ? u.pathname.split("/")[2] : u.searchParams.get("v") || "";
    return /^[\w-]{11}$/.test(id || "") ? id : "";
  } catch (e) { return ""; }
}
async function preview(request, ctx, target) {
  const cache = caches.default, key = new Request(new URL(request.url).origin + "/__pv?u=" + encodeURIComponent(target));
  const hit = await cache.match(key); if (hit) return hit;
  let data = { host: new URL(target).hostname.replace(/^www\./, "") }, ttl = 300;
  const yt = ytId(target);
  if (yt) {
    let title = "";
    try { const o = await fetch("https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent(target)); if (o.ok) title = String((await o.json()).title || "").slice(0, 160); } catch (e) {}
    data = { host: data.host, title, site: "YouTube", image: "https://i.ytimg.com/vi/" + yt + "/hqdefault.jpg" };
    const out = new Response(JSON.stringify(data), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=21600" } });
    ctx.waitUntil(cache.put(key, out.clone()));
    return out;
  }
  try {
    const res = await fetch(target, { headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml", "accept-language": "es,en;q=0.8" }, redirect: "follow" });
    const type = res.headers.get("content-type") || "";
    if (res.ok && /html/i.test(type) && res.body) {
      const m = metas(await readText(res, 400000)), base = res.url || target;
      let img = m["og:image:secure_url"] || m["og:image"] || m["twitter:image"] || "";
      try { img = img ? new URL(img, base).href : ""; } catch (e) { img = ""; }
      data = { host: data.host, title: (m["og:title"] || m["twitter:title"] || m["_title"] || "").slice(0, 160), site: (m["og:site_name"] || "").slice(0, 60), image: okUrl(img) ? img : "" };
      ttl = data.title || data.image ? 21600 : 300;
    }
  } catch (e) {}
  const out = new Response(JSON.stringify(data), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=" + ttl } });
  ctx.waitUntil(cache.put(key, out.clone()));
  return out;
}
async function proxyImg(request, ctx, target) {
  const cache = caches.default, hit = await cache.match(request); if (hit) return hit;
  let up;
  try { up = await fetch(target, { headers: { "user-agent": UA, accept: "image/avif,image/webp,image/png,image/jpeg,*/*" }, redirect: "follow" }); } catch (e) { return new Response("sin imagen", { status: 502 }); }
  const type = (up.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!up.ok || !/^image\/(png|jpe?g|webp|gif|avif)$/.test(type)) return new Response("sin imagen", { status: 502 });
  const buf = await up.arrayBuffer();
  if (buf.byteLength > 3 * 1024 * 1024) return new Response("imagen muy grande", { status: 413 });
  const res = new Response(buf, { headers: { "content-type": type, "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" } });
  ctx.waitUntil(cache.put(request, res.clone()));
  return res;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && LOGOS[url.pathname]) return logo(request, ctx, LOGOS[url.pathname]);
    if (request.method === "GET" && (url.pathname === "/api/preview" || url.pathname === "/api/img")) {
      if (env.ACCESS_CODE && request.headers.get("x-access-code") !== env.ACCESS_CODE && url.searchParams.get("k") !== env.ACCESS_CODE) return json({ locked: true });
      const t = okUrl(url.searchParams.get("u") || "");
      if (!t) return json({ error: "url" }, 400);
      return url.pathname === "/api/img" ? proxyImg(request, ctx, t.href) : preview(request, ctx, t.href);
    }
    if (url.pathname !== "/api/docs") return new Response("No encontrado", { status: 404 });

    // Clave de acceso opcional: si existe el secreto ACCESS_CODE, la API la exige.
    // El GET sin clave responde 200 con {locked:true} para no ensuciar la consola del navegador.
    if (env.ACCESS_CODE && request.headers.get("x-access-code") !== env.ACCESS_CODE) {
      return request.method === "GET" ? json({ locked: true }) : json({ error: "clave" }, 401);
    }

    const store = env.STORE.get(env.STORE.idFromName("principal"));
    if (request.method === "GET") return json({ docs: await store.all() });

    const path = url.searchParams.get("path") || "";
    if (!PATH.test(path)) return json({ error: "path" }, 400);

    if (request.method === "PUT") {
      const text = await request.text();
      if (text.length > MAX_BODY) return json({ error: "muy grande" }, 413);
      let body;
      try { body = JSON.parse(text); } catch (e) { return json({ error: "json" }, 400); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "json" }, 400);
      await store.put(path, JSON.stringify(body));
      return json({ ok: true });
    }
    if (request.method === "DELETE") {
      await store.remove(path);
      return json({ ok: true });
    }
    return json({ error: "metodo" }, 405);
  },
};
