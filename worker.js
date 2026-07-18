/**
 * Cloudflare Worker: 喷嚏网「浮世汇」RSS 2.0
 *
 * - 定时（每天 00:00 Asia/Shanghai = 16:00 UTC）生成 RSS，写入 KV
 * - 普通访问只从 KV 读取，不再实时抓站
 * - 默认 10 条；每条 short description(500字) + content:encoded 全文 HTML
 *
 * GET /  or /rss.xml -> application/rss+xml（来自 KV）
 * GET /?json=1       -> KV 元信息 JSON
 * GET /?rebuild=1    -> 手动触发一次生成（调试/首次灌库）
 *
 * 创建 KV 用于缓存
 * Worker 绑定环境变量 RSS_KV 
 *
 * 创建 Worker → Settings → Triggers  0 16 * * *  // 北京时间 00:00
 */

const FEED_PATHS = new Set(["/", "/rss.xml", "/feed.xml", "/index.xml"]);

const LIST_URL =
  "https://www.dapenti.com/blog/blog-responsive-new.asp?subjectid=184&name=xilei";
const BASE = "https://www.dapenti.com/blog/";
const UA = "Mozilla/5.0 (compatible; DapentiFushihuiRSS/1.0; +cf-worker)";
const DEFAULT_LIMIT = 10;     // 每次生成文章条数
const MAX_LIMIT = 50;
const DESC_MAX = 500; // 短摘要字数 (chars)
const CONCURRENCY = 6;

const KV_KEY_XML = "rss:xml";
const KV_KEY_META = "rss:meta";
const KV_KEY_FEED_URL = "rss:feed_url"; // remembered public feed URL for cron atom:link

/**
 * Resolve the public feed URL used in <atom:link rel="self">.
 * Priority:
 *   1) explicit argument (HTTP request origin)
 *   2) env.FEED_PUBLIC_URL  (optional Workers variable / secret)
 *   3) last URL remembered in KV (set on any successful HTTP rebuild/visit)
 *   4) null — omit self link / use channel link only
 */
async function resolveFeedUrl(env, preferred) {
  const fromEnv = (env && env.FEED_PUBLIC_URL ? String(env.FEED_PUBLIC_URL) : "").trim();
  const candidates = [preferred, fromEnv];
  for (const c of candidates) {
    const u = normalizeFeedUrl(c);
    if (u) return u;
  }
  try {
    const remembered = await env.RSS_KV.get(KV_KEY_FEED_URL);
    const u = normalizeFeedUrl(remembered);
    if (u) return u;
  } catch {
    /* KV may be unbound in tests */
  }
  return null;
}

/** Accept absolute URL; ensure it ends with /rss.xml when only origin is given. */
function normalizeFeedUrl(value) {
  if (!value) return null;
  let s = String(value).trim();
  if (!s) return null;
  // allow bare host
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    if (!u.hostname) return null;
    // If path is empty or "/", use /rss.xml as canonical feed path
    if (!u.pathname || u.pathname === "/") {
      u.pathname = "/rss.xml";
    }
    // strip query/hash for self link
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

async function rememberFeedUrl(env, feedUrl) {
  const u = normalizeFeedUrl(feedUrl);
  if (!u || !env || !env.RSS_KV) return;
  try {
    await env.RSS_KV.put(KV_KEY_FEED_URL, u);
  } catch {
    /* ignore */
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // normalize trailing slash except root: /rss.xml/ -> /rss.xml
    let pathname = url.pathname || "/";
    if (pathname.length > 1 && pathname.endsWith("/")) {
      pathname = pathname.slice(0, -1);
    }
    // Always derive from the host the client actually used (works for any account / custom domain)
    const requestFeedUrl = `${url.origin}/rss.xml`;

    try {
      // Only serve feed on known paths (/, /rss.xml, …)
      if (!FEED_PATHS.has(pathname)) {
        return json(
          {
            ok: false,
            error: "Not found. Use / or /rss.xml for the feed.",
            feed: requestFeedUrl,
          },
          404
        );
      }

      // Remember public URL for later cron runs (no hardcoded domain needed)
      ctx.waitUntil(rememberFeedUrl(env, requestFeedUrl));

      // Manual rebuild (seed / debug). Still returns the freshly built RSS.
      if (url.searchParams.get("rebuild") === "1") {
        const limit = clampInt(
          url.searchParams.get("limit"),
          DEFAULT_LIMIT,
          1,
          MAX_LIMIT
        );
        const selfUrl = await resolveFeedUrl(env, requestFeedUrl);
        const result = await generateAndStore(env, {
          limit,
          trigger: "manual",
          selfUrl,
        });
        if (url.searchParams.get("json") === "1") {
          return json(result.meta, 200);
        }
        return rssResponse(result.xml, result.meta, { rebuilt: "1" });
      }

      // Read-only path: serve from KV
      const xml = await env.RSS_KV.get(KV_KEY_XML);
      const metaRaw = await env.RSS_KV.get(KV_KEY_META);
      const meta = metaRaw ? safeJson(metaRaw) : null;

      if (url.searchParams.get("json") === "1") {
        if (!meta && !xml) {
          return json(
            {
              ok: false,
              error: "RSS not generated yet. Wait for cron 00:00 CST or call ?rebuild=1",
              feed: requestFeedUrl,
            },
            404
          );
        }
        return json(
          {
            ok: true,
            source: "kv",
            meta,
            feed: requestFeedUrl,
            xml_bytes: xml ? new TextEncoder().encode(xml).byteLength : 0,
          },
          200
        );
      }

      if (!xml) {
        // Optional one-shot fallback: if KV empty, schedule rebuild in background
        // and tell client to retry. Keeps GET pure-read under normal conditions.
        if (env.AUTO_REBUILD_IF_EMPTY === "1") {
          ctx.waitUntil(
            (async () => {
              const selfUrl = await resolveFeedUrl(env, requestFeedUrl);
              await generateAndStore(env, {
                limit: DEFAULT_LIMIT,
                trigger: "auto-empty",
                selfUrl,
              });
            })().catch(() => {})
          );
        }
        return json(
          {
            ok: false,
            error:
              "RSS not in KV yet. Cron runs daily at 00:00 Asia/Shanghai (16:00 UTC). Use ?rebuild=1 to generate now.",
            feed: requestFeedUrl,
          },
          503
        );
      }

      return rssResponse(xml, meta, { rebuilt: "0" });
    } catch (err) {
      return json(
        {
          ok: false,
          error: String(err && err.message ? err.message : err),
        },
        500
      );
    }
  },

  // Cron: 0 16 * * *  => 00:00 Asia/Shanghai
  // No hardcoded domain: uses FEED_PUBLIC_URL env, or last URL remembered from HTTP visits.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const selfUrl = await resolveFeedUrl(env, null);
        await generateAndStore(env, {
          limit: DEFAULT_LIMIT,
          trigger: `cron:${event.cron || "scheduled"}`,
          selfUrl,
        });
      })()
    );
  },
};

function rssResponse(xml, meta, extraHeaders = {}) {
  const headers = {
    "content-type": "application/rss+xml; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": "public, max-age=300",
    "x-source": "kv",
    ...extraHeaders,
  };
  if (meta) {
    if (meta.item_count != null) headers["x-item-count"] = String(meta.item_count);
    if (meta.generated_at) headers["x-generated-at"] = String(meta.generated_at);
    if (meta.trigger) headers["x-trigger"] = String(meta.trigger);
  }
  return new Response(xml, { headers });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
    },
  });
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

async function generateAndStore(env, { limit, trigger, selfUrl }) {
  const started = Date.now();
  const { text: listHtml, status: listStatus } = await fetchDecoded(LIST_URL);
  if (listStatus >= 400) {
    throw new Error(`list page HTTP ${listStatus}`);
  }

  let items = parseList(listHtml);
  if (!items.length) {
    throw new Error("no 浮世汇 items found on list page");
  }
  items = items.slice(0, limit);
  items = await mapPool(items, CONCURRENCY, enrichItem);
  items.sort((a, b) => (b.pubDateMs || 0) - (a.pubDateMs || 0));

  const xml = buildRss(items, LIST_URL, selfUrl || LIST_URL);
  const meta = {
    ok: true,
    trigger,
    mode: "full-html+short-desc",
    desc_max: DESC_MAX,
    generated_at: new Date().toISOString(),
    generated_at_cst: formatNowRfc822Cst(),
    item_count: items.length,
    list_status: listStatus,
    duration_ms: Date.now() - started,
    upstream_url: LIST_URL,
    feed_self: selfUrl || null,
    xml_bytes: new TextEncoder().encode(xml).byteLength,
    titles: items.slice(0, 5).map((it) => it.title),
  };

  // Store XML and meta; no expiration (overwrite daily)
  await Promise.all([
    env.RSS_KV.put(KV_KEY_XML, xml),
    env.RSS_KV.put(KV_KEY_META, JSON.stringify(meta)),
  ]);

  return { xml, meta };
}

function clampInt(v, def, min, max) {
  const n = parseInt(v || "", 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

async function fetchDecoded(target) {
  const resp = await fetch(target, {
    headers: {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml",
    },
    cf: { cacheTtl: 120, cacheEverything: false },
  });
  const buf = await resp.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let text;
  try {
    text = new TextDecoder("gbk").decode(bytes);
  } catch {
    text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
  return { text, status: resp.status, bytes: bytes.byteLength };
}

function absUrl(href) {
  href = String(href || "")
    .trim()
    .replace(/^['"]|['"]$/g, "");
  if (href.startsWith("//")) return "https:" + href;
  if (href.startsWith("http://") || href.startsWith("https://")) {
    if (href.includes("dapenti.com") && href.startsWith("http://")) {
      return "https://" + href.slice("http://".length);
    }
    return href;
  }
  try {
    return new URL(href, BASE).href;
  } catch {
    return BASE + href.replace(/^\//, "");
  }
}

function stripTags(s) {
  return String(s || "").replace(/<[^>]+>/g, "");
}

function decodeEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return _;
      }
    })
    .replace(/&#(\d+);/g, (_, n) => {
      try {
        return String.fromCodePoint(parseInt(n, 10));
      } catch {
        return _;
      }
    });
}

function parseList(pageHtml) {
  const items = [];
  const seen = new Set();
  const re = /<li>\s*<a\s+href=([^\s>]+)[^>]*>(.*?)<\/a>\s*<\/li>/gis;
  let m;
  while ((m = re.exec(pageHtml)) !== null) {
    const title = decodeEntities(stripTags(m[2])).trim();
    if (!title.includes("浮世汇")) continue;
    const link = absUrl(m[1]);
    if (seen.has(link)) continue;
    seen.add(link);
    let itemId = "";
    try {
      itemId = new URL(link).searchParams.get("id") || "";
    } catch {
      /* ignore */
    }
    items.push({
      title,
      link,
      guid: link,
      id: itemId,
      description: title,
    });
  }
  return items;
}

function cleanTitle(raw) {
  let t = decodeEntities(stripTags(raw)).trim();
  t = t.replace(/^铂程斋--+/, "").trim();
  const m = t.match(/【浮世汇[^】]*】.*/);
  if (m) return m[0].trim();
  return t.replace(/^\[浮世汇\]\s*/, "").trim();
}

function extractArticleContent(pageHtml) {
  const m = pageHtml.match(
    /<(?:article|div)\b[^>]*(?:id=["']article-content["']|class=["'][^"']*\barticle-content\b[^"']*["'])[^>]*>/i
  );
  if (!m) return "";
  const start = m.index + m[0].length;
  const openTag = m[0].replace(/^</, "").split(/\s+/)[0].toLowerCase();
  const rest = pageHtml.slice(start);

  const endCandidates = [];
  for (const pat of [
    /<div[^>]*class=["'][^"']*\barticle-nav\b/i,
    /<div[^>]*class=["'][^"']*\barticle-more\b/i,
    /<div[^>]*class=["'][^"']*\barticle-note\b/i,
    /<footer\b/i,
    /class=["']legacy-footer-panel["']/i,
  ]) {
    const em = rest.search(pat);
    if (em >= 0) endCandidates.push(em);
  }
  const closeRe = new RegExp(`</${openTag}\s*>`, "i");
  const cm = rest.search(closeRe);
  if (cm >= 0) endCandidates.push(cm);

  const end =
    endCandidates.length > 0
      ? Math.min(...endCandidates)
      : Math.min(rest.length, 80000);
  return rest.slice(0, end);
}

/** Clean article HTML for content:encoded; absolutize media/links. */
function cleanContentHtml(body, pageUrl) {
  let s = String(body || "");
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  s = s.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "");
  s = s.replace(/<ins\b[^>]*>[\s\S]*?<\/ins>/gi, "");
  s = s.replace(
    /<div[^>]*class=["'][^"']*(?:\bad\b|adsbygoogle|dp-article|article-ad)[^"']*["'][^>]*>[\s\S]*?<\/div>/gi,
    ""
  );
  s = s.replace(/\son\w+\s*=\s*(['"]).*?\1/gi, "");
  // absolutize src/href
  s = s.replace(
    /\b(src|href)=(["'])([^"']+)\2/gi,
    (all, attr, q, val) => {
      if (!val || val.startsWith("data:") || val.startsWith("mailto:") || val.startsWith("#")) {
        return all;
      }
      try {
        const abs = new URL(val, pageUrl || BASE).href;
        return `${attr}=${q}${abs}${q}`;
      } catch {
        return all;
      }
    }
  );
  // bare unquoted src/href (dapenti legacy)
  s = s.replace(/\b(src|href)=([^\s"'=<>`]+)/gi, (all, attr, val) => {
    if (/^["']/.test(val)) return all;
    if (!val || val.startsWith("data:") || val.startsWith("mailto:") || val.startsWith("#")) {
      return all;
    }
    try {
      return `${attr}="${new URL(val, pageUrl || BASE).href}"`;
    } catch {
      return all;
    }
  });
  return s.trim();
}

function htmlToText(fragment) {
  let s = String(fragment || "");
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  s = s.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(p|div|li|h1|h2|h3|tr)\s*>/gi, "\n");
  s = s.replace(/<(p|div|li|h1|h2|h3|tr)\b[^>]*>/gi, "\n");
  s = stripTags(s);
  s = decodeEntities(s);
  s = s.replace(/[ \t\r\f\v]+/g, " ");
  s = s.replace(/\n\s*\n+/g, "\n\n");
  return s.trim();
}

function parseArticle(pageHtml, pageUrl) {
  const out = {};
  const h1 = pageHtml.match(
    /<h1[^>]*class=["'][^"']*\barticle-title\b[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i
  );
  if (h1) {
    out.title = cleanTitle(h1[1]);
  } else {
    const tm = pageHtml.match(/<title>([\s\S]*?)<\/title>/i);
    if (tm) out.title = cleanTitle(tm[1]);
  }

  const metaM = pageHtml.match(
    /<div[^>]*class=["'][^"']*\barticle-meta\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i
  );
  const metaText = metaM
    ? decodeEntities(stripTags(metaM[1]))
    : decodeEntities(pageHtml);
  const dm = metaText.match(
    /(20\d{2})[-/年](\d{1,2})[-/月](\d{1,2})(?:日)?(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/
  );
  if (dm) {
    const y = +dm[1];
    const mo = +dm[2];
    const d = +dm[3];
    const hh = +(dm[4] || 0);
    const mm = +(dm[5] || 0);
    const ss = +(dm[6] || 0);
    const utcMs = Date.UTC(y, mo - 1, d, hh, mm, ss) - 8 * 3600 * 1000;
    if (Number.isFinite(utcMs)) {
      out.pubDateMs = utcMs;
      out.pubDateRfc822 = formatRfc822Cst(y, mo, d, hh, mm, ss);
    }
  }

  const body = extractArticleContent(pageHtml);
  if (body) {
    const cleaned = cleanContentHtml(body, pageUrl || BASE);
    let text = htmlToText(cleaned);
    if (text.length > DESC_MAX) {
      text = text.slice(0, DESC_MAX).replace(/\s+$/, "") + "…";
    }
    out.description = text;
    out.contentHtml = cleaned;
  }
  return out;
}

async function enrichItem(item) {
  try {
    const { text, status } = await fetchDecoded(item.link);
    if (status >= 400) {
      item.description = `(正文抓取失败: HTTP ${status})`;
      return item;
    }
    const art = parseArticle(text, item.link);
    if (art.title) item.title = art.title;
    if (art.pubDateMs) {
      item.pubDateMs = art.pubDateMs;
      item.pubDateRfc822 = art.pubDateRfc822;
    }
    if (art.description) item.description = art.description;
    else if (!item.description) item.description = item.title;
    if (art.contentHtml) item.contentHtml = art.contentHtml;
  } catch (e) {
    item.description = `(正文抓取失败: ${e && e.message ? e.message : e})`;
  }
  return item;
}

async function mapPool(list, concurrency, fn) {
  const out = new Array(list.length);
  let i = 0;
  async function worker() {
    while (i < list.length) {
      const idx = i++;
      out[idx] = await fn(list[idx]);
    }
  }
  const n = Math.min(concurrency, list.length) || 1;
  await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatRfc822Cst(y, mo, d, hh, mm, ss) {
  const utcMs = Date.UTC(y, mo - 1, d, hh, mm, ss) - 8 * 3600 * 1000;
  const dt = new Date(utcMs);
  const dow = DOW[dt.getUTCDay()];
  return `${dow}, ${pad2(d)} ${MON[mo - 1]} ${y} ${pad2(hh)}:${pad2(mm)}:${pad2(
    ss
  )} +0800`;
}

function formatNowRfc822Cst() {
  const now = new Date();
  const cst = new Date(now.getTime() + 8 * 3600 * 1000);
  const y = cst.getUTCFullYear();
  const mo = cst.getUTCMonth() + 1;
  const d = cst.getUTCDate();
  const hh = cst.getUTCHours();
  const mm = cst.getUTCMinutes();
  const ss = cst.getUTCSeconds();
  return formatRfc822Cst(y, mo, d, hh, mm, ss);
}

function escXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function cdata(s) {
  return `<![CDATA[${String(s).replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
}

function buildRss(items, channelLink, selfUrl) {
  const lines = [];
  lines.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  lines.push(
    `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">`
  );
  lines.push(`<channel>`);
  lines.push(`<title>${escXml("喷嚏网 · 浮世汇")}</title>`);
  lines.push(`<link>${escXml(channelLink)}</link>`);
  lines.push(
    `<description>${escXml(
      "喷嚏网铂程斋「浮世汇」栏目文章列表（自建 RSS，非官方全站混排）"
    )}</description>`
  );
  lines.push(`<language>zh-cn</language>`);
  lines.push(`<lastBuildDate>${formatNowRfc822Cst()}</lastBuildDate>`);
  lines.push(
    `<generator>${escXml("DapentiFushihuiRSS/1.0-cf-worker")}</generator>`
  );
  // Prefer known public feed URL; if unknown (first cron before any HTTP visit),
  // fall back to channel link so the feed stays valid without hardcoding a domain.
  const atomHref = selfUrl || channelLink;
  lines.push(
    `<atom:link href="${escXml(atomHref)}" rel="self" type="application/rss+xml"/>`
  );
  lines.push(`<copyright>${escXml("dapenti.com")}</copyright>`);
  lines.push(`<webMaster>${escXml("dapenti@dapenti.com")}</webMaster>`);

  for (const it of items) {
    const title = it.title || "无标题";
    const link = it.link || channelLink;
    const desc = it.description || title;
    lines.push(`<item>`);
    lines.push(`<title>${cdata(title)}</title>`);
    lines.push(`<link>${escXml(link)}</link>`);
    lines.push(`<guid isPermaLink="true">${escXml(it.guid || link)}</guid>`);
    lines.push(`<author>${escXml("xilei")}</author>`);
    lines.push(`<dc:creator>${escXml("xilei")}</dc:creator>`);
    if (it.pubDateRfc822) {
      lines.push(`<pubDate>${it.pubDateRfc822}</pubDate>`);
    }
    // short plain-text summary for list views
    lines.push(`<description>${cdata(desc)}</description>`);
    // full article HTML for readers that support content:encoded
    if (it.contentHtml) {
      lines.push(`<content:encoded>${cdata(it.contentHtml)}</content:encoded>`);
    }
    lines.push(`</item>`);
  }

  lines.push(`</channel>`);
  lines.push(`</rss>`);
  return lines.join("\n") + "\n";
}
