/* POST /api/t: anonymous web events from the browser (docs/launch/analytics.md section 4.4).
   Always answers 204 with no body, whatever it drops, so abusers learn nothing. Stores no IP, no
   User-Agent, no user id: only a daily-salted visitor hash (the salt is deleted after ~36 h). */
import express, { type RequestHandler } from "express";
import { createHash, randomBytes } from "node:crypto";
import { config } from "../config.js";
import { cleanUtm, UTM_SOURCES } from "../lib/acq.js";
import { AnalyticsEvent, AnalyticsSalt } from "../models/analytics.js";

const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|headless|lighthouse|python|curl|wget/i;
const MAX_EVENTS = 20;
const CHANNELS = new Set<string>([...UTM_SOURCES, "google", "facebook", "referral", "direct"]);

/* Allowed props per web event (section 5.2). Free text is never accepted: ids and slugs only. */
const SLUG = /^[a-z0-9-]{1,40}$/;
const OBJECT_ID = /^[a-f0-9]{24}$/;
const WORD = /^[a-z_]{1,30}$/;
const oneOf = (...v: string[]) => (x: string) => v.includes(x);
const re = (r: RegExp) => (x: string) => r.test(x);
const WEB_EVENTS: Record<string, Record<string, (v: string) => boolean>> = {
  page_view: {},
  gate_shown: { action: oneOf("claim", "follow", "notify", "book", "rsvp", "join", "list") },
  claim_tap: { slug: re(SLUG), deal: re(OBJECT_ID) },
  coupon_open: { deal: re(OBJECT_ID) },
  book_start: { slug: re(SLUG), sport: re(WORD) },
  share: { what: oneOf("biz", "deal", "game", "tournament", "pulse", "app"), via: oneOf("whatsapp", "native", "copy") },
  directions_tap: { slug: re(SLUG) },
  call_tap: { slug: re(SLUG) },
  list_start: { kind: re(WORD) },
  lang_switch: { to: oneOf("en", "hi") },
};

/* 60 requests a minute per IP, in memory (the IP is used here only, never stored). */
const perIp = new Map<string, number>();
setInterval(() => perIp.clear(), 60_000).unref();

/* Today's salt (IST date), created once in Mongo so every Cloud Run instance shares it; cached per day. */
let saltCache: { day: string; salt: string } | undefined;
async function todaysSalt() {
  const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  if (saltCache?.day === day) return saltCache.salt;
  const doc = await AnalyticsSalt.findOneAndUpdate(
    { _id: day },
    { $setOnInsert: { salt: randomBytes(32).toString("hex"), expiresAt: new Date(Date.now() + 36 * 3_600_000) } },
    { upsert: true, returnDocument: "after" }
  ).lean();
  saltCache = { day, salt: doc!.salt as string };
  return saltCache.salt;
}

const deviceOf = (ua: string) => (/iPad|Tablet/i.test(ua) ? "tablet" : /Mobi|Android/i.test(ua) ? "mobile" : "desktop");
const str = (v: unknown, max: number) => (typeof v === "string" && v.length <= max ? v : undefined);

function cleanEvent(e: unknown, now: number) {
  if (!e || typeof e !== "object") return null;
  const x = e as Record<string, unknown>;
  const n = str(x.n, 30);
  if (!n || !(n in WEB_EVENTS)) return null;
  if (typeof x.t !== "number" || !Number.isFinite(x.t) || x.t < now - 86_400_000 || x.t > now + 5 * 60_000) return null;
  const doc: Record<string, unknown> = { name: n, at: new Date(x.t) };
  const p = str(x.p, 2048);
  if (p !== undefined) {
    const path = p.split(/[?#]/)[0].slice(0, 120);
    if (path.startsWith("/")) doc.path = path;
  }
  if (n === "page_view" && x.first === true) {
    doc.first = true;
    const utm = cleanUtm(x.utm);
    if (utm) doc.utm = utm;
    const ch = str(x.ch, 30)?.toLowerCase();
    if (ch) doc.ch = CHANNELS.has(ch) ? ch : "other";
    const ref = str(x.ref, 253)?.toLowerCase();
    if (ref && /^[a-z0-9.-]+$/.test(ref)) doc.ref = ref;
  }
  const allowed = WEB_EVENTS[n];
  if (x.props && typeof x.props === "object") {
    const props: Record<string, string> = {};
    for (const [k, ok] of Object.entries(allowed)) {
      const v = str((x.props as Record<string, unknown>)[k], 40);
      if (v !== undefined && ok(v)) props[k] = v;
    }
    if (Object.keys(props).length) doc.props = props;
  }
  return doc;
}

export const collect: RequestHandler = async (req, res) => {
  // always 204 with no body, but only after the write: Cloud Run throttles CPU once the response is sent
  try {
    if (!config.webOrigin.includes(req.get("origin") ?? "")) return;
    const ua = req.get("user-agent") ?? "";
    if (!ua || BOT.test(ua)) return;
    const ip = req.ip ?? "";
    const hits = (perIp.get(ip) ?? 0) + 1;
    perIp.set(ip, hits);
    if (hits > 60) return;
    if (typeof req.body !== "string" || !req.body) return;

    const body = JSON.parse(req.body) as Record<string, unknown>;
    if (!body || typeof body !== "object" || !Array.isArray(body.e)) return;
    const now = Date.now();
    const events = body.e.slice(0, MAX_EVENTS).map((e) => cleanEvent(e, now)).filter((e): e is Record<string, unknown> => !!e);
    if (!events.length) return;

    const sid = str(body.sid, 32);
    const common = {
      src: "web",
      ...(sid && /^[A-Za-z0-9_-]+$/.test(sid) ? { sid } : {}),
      vid: createHash("sha256").update(`${await todaysSalt()}|${ip}|${ua}`).digest("hex").slice(0, 16),
      device: deviceOf(ua),
      ...(body.staff === true ? { staff: true } : {}),
      ...(body.lang === "en" || body.lang === "hi" ? { lang: body.lang } : {}),
    };
    await AnalyticsEvent.insertMany(events.map((e) => ({ ...common, ...e })), { ordered: false });
  } catch (e) {
    if (!(e instanceof SyntaxError)) console.error("[t]", (e as Error).message);
  } finally {
    res.status(204).end();
  }
};

/** text/plain body parser that never answers anything but 204 (too big or malformed = dropped). */
const text = express.text({ type: "text/plain", limit: "8kb" });
export const collectBody: RequestHandler = (req, res, next) =>
  text(req, res, (err?: unknown) => {
    if (err) res.status(204).end();
    else next();
  });
