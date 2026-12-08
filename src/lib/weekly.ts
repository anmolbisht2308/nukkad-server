/* Weekly numbers (docs/launch/analytics.md sections 8 and 9). Weeks run Monday 00:00 to Monday 00:00 IST.
   Rules everywhere: only businesses created on or after 23 Nov 2026 (the seed ran on 22 Nov) in the city,
   no self-redeems or self-bookings (customer = owner), no admin accounts, and never the seed-inflated
   counters (deals.claimedCount, businesses.followersCount, ...): always count real documents. */
import type { PipelineStage, Types } from "mongoose";
import { Business, Claim, User } from "../models/index.js";
import { Booking } from "../models/play.js";
import { AnalyticsEvent, WeeklyReport } from "../models/analytics.js";
import { notify } from "./notify.js";

const IST = 330 * 60_000;
const H = 3_600_000;
const D = 24 * H;
/** Excludes the 22 Nov 2026 seed. */
export const CUTOFF = new Date("2026-11-23T00:00:00+05:30");
export const TARGETS = { verifiedVisitsWeek6: 100, activeMerchantsWeek2: 20, returningPct: 25 };

const istDateStr = (d: Date) => new Date(d.getTime() + IST).toISOString().slice(0, 10);
const weekStart = (week: string) => new Date(`${week}T00:00:00+05:30`);
/** Monday 00:00 IST of the week containing `d`. */
export const mondayOf = (d: Date) => {
  const t = new Date(d.getTime() + IST);
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - ((t.getUTCDay() + 6) % 7)) - IST);
};
/** The last full week (Monday, YYYY-MM-DD IST). */
export const lastFullWeek = (now = new Date()) => istDateStr(new Date(mondayOf(now).getTime() - 7 * D));
export const isMonday = (week: string) => /^\d{4}-\d{2}-\d{2}$/.test(week) && new Date(`${week}T12:00:00Z`).getUTCDay() === 1;
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);

export async function weeklyNumbers({ city = "bareilly", week, now = new Date() }: { city?: string; week: string; now?: Date }) {
  const FROM = weekStart(week);
  const TO = new Date(FROM.getTime() + 7 * D);
  const PREV = new Date(FROM.getTime() - 7 * D);
  const fromStr = week;
  const toStr = istDateStr(TO);
  const prevStr = istDateStr(PREV);
  const admins: Types.ObjectId[] = (await User.find({ role: "admin" }, "_id").lean()).map((a) => a._id);
  const notAdmin = { user: { $nin: admins } };

  const realBiz = (field = "business"): PipelineStage[] => [
    { $lookup: { from: "businesses", localField: field, foreignField: "_id", as: "b", pipeline: [{ $project: { city: 1, owner: 1, createdAt: 1, kind: 1, name: 1, slug: 1 } }] } },
    { $unwind: "$b" },
    { $match: { "b.city": city, "b.createdAt": { $gte: CUTOFF } } },
  ];
  const notSelf: PipelineStage = { $match: { $expr: { $ne: ["$user", "$b.owner"] } } };
  const count = async (p: Promise<{ n: number }[]>) => (await p)[0]?.n ?? 0;

  /* Q1 coupons redeemed (by redeemedAt) and Q2 app bookings played (by IST play date) */
  const redeemed = (from: Date, to: Date) =>
    count(Claim.aggregate([{ $match: { status: "redeemed", redeemedAt: { $gte: from, $lt: to }, ...notAdmin } }, ...realBiz(), notSelf, { $count: "n" }]));
  const played = (from: string, to: string) =>
    count(Booking.aggregate([{ $match: { source: "app", status: "completed", date: { $gte: from, $lt: to }, ...notAdmin } }, ...realBiz(), notSelf, { $count: "n" }]));

  /* Q-trend: verified visits for the 8 weeks ending with this one */
  const trend = async () => {
    const start = new Date(FROM.getTime() - 49 * D);
    const rows = await Claim.aggregate<{ _id: Date; verifiedVisits: number }>([
      { $match: { status: "redeemed", redeemedAt: { $gte: start, $lt: TO }, ...notAdmin } },
      ...realBiz(),
      notSelf,
      { $project: { wk: { $dateTrunc: { date: "$redeemedAt", unit: "week", timezone: "Asia/Kolkata", startOfWeek: "monday" } } } },
      {
        $unionWith: {
          coll: "bookings",
          pipeline: [
            { $match: { source: "app", status: "completed", date: { $gte: istDateStr(start), $lt: toStr }, ...notAdmin } },
            ...realBiz(),
            notSelf,
            { $project: { wk: { $dateTrunc: { date: { $dateFromString: { dateString: "$date", timezone: "Asia/Kolkata" } }, unit: "week", timezone: "Asia/Kolkata", startOfWeek: "monday" } } } },
          ] as never,
        },
      },
      { $group: { _id: "$wk", verifiedVisits: { $sum: 1 } } },
    ]);
    const by = new Map(rows.map((r) => [istDateStr(r._id), r.verifiedVisits]));
    return Array.from({ length: 8 }, (_, i) => {
      const w = istDateStr(new Date(start.getTime() + i * 7 * D));
      return { week: w, verifiedVisits: by.get(w) ?? 0 };
    });
  };

  /* S1 weekly active merchants (went live, posted a deal, redeemed, or venue marked/added bookings) */
  const merchants = async (from: Date, to: Date) => {
    const [r] = await Business.aggregate([
      { $match: { city, createdAt: { $gte: CUTOFF }, status: { $nin: ["pending", "rejected"] } } },
      { $lookup: { from: "deals", let: { b: "$_id" }, as: "posted", pipeline: [{ $match: { $expr: { $eq: ["$business", "$$b"] }, createdAt: { $gte: from, $lt: to } } }, { $limit: 1 }] } },
      {
        $lookup: {
          from: "claims",
          let: { b: "$_id", o: "$owner" },
          as: "redeemed",
          pipeline: [{ $match: { $expr: { $and: [{ $eq: ["$business", "$$b"] }, { $ne: ["$user", "$$o"] }] }, status: "redeemed", redeemedAt: { $gte: from, $lt: to } } }, { $limit: 1 }],
        },
      },
      { $lookup: { from: "analytics_events", let: { b: "$_id" }, as: "wentLive", pipeline: [{ $match: { $expr: { $eq: ["$bizId", "$$b"] }, name: "live_start", at: { $gte: from, $lt: to } } }, { $limit: 1 }] } },
      {
        $lookup: {
          from: "bookings",
          let: { b: "$_id" },
          as: "venueWork",
          pipeline: [
            {
              $match: {
                $expr: { $eq: ["$business", "$$b"] },
                $or: [{ status: { $in: ["completed", "no_show"] }, updatedAt: { $gte: from, $lt: to } }, { source: "walkin", createdAt: { $gte: from, $lt: to } }],
              },
            },
            { $limit: 1 },
          ],
        },
      },
      {
        $project: {
          posted: { $gt: [{ $size: "$posted" }, 0] },
          redeemed: { $gt: [{ $size: "$redeemed" }, 0] },
          wentLive: { $gt: [{ $size: "$wentLive" }, 0] },
          venueWork: { $gt: [{ $size: "$venueWork" }, 0] },
        },
      },
      { $match: { $or: [{ posted: true }, { redeemed: true }, { wentLive: true }, { venueWork: true }] } },
      {
        $group: {
          _id: null,
          active: { $sum: 1 },
          wentLive: { $sum: { $cond: ["$wentLive", 1, 0] } },
          postedDeal: { $sum: { $cond: ["$posted", 1, 0] } },
          redeemed: { $sum: { $cond: ["$redeemed", 1, 0] } },
          venueWork: { $sum: { $cond: ["$venueWork", 1, 0] } },
        },
      },
    ]);
    return { active: r?.active ?? 0, wentLive: r?.wentLive ?? 0, postedDeal: r?.postedDeal ?? 0, redeemed: r?.redeemed ?? 0, venueWork: r?.venueWork ?? 0 };
  };

  /* S2 claim → redeem within 48 h, cohort = claims made this week */
  const claimRedeem = async () => {
    const [r] = await Claim.aggregate([
      { $match: { createdAt: { $gte: FROM, $lt: TO }, ...notAdmin } },
      ...realBiz(),
      notSelf,
      {
        $group: {
          _id: null,
          claims: { $sum: 1 },
          redeemed48h: { $sum: { $cond: [{ $and: [{ $eq: ["$status", "redeemed"] }, { $lte: [{ $subtract: ["$redeemedAt", "$createdAt"] }, 48 * H] }] }, 1, 0] } },
          redeemedAny: { $sum: { $cond: [{ $eq: ["$status", "redeemed"] }, 1, 0] } },
        },
      },
    ]);
    const claims = r?.claims ?? 0;
    const redeemed48h = r?.redeemed48h ?? 0;
    return { claims, redeemed48h, redeemedAny: r?.redeemedAny ?? 0, rate48h: pct(redeemed48h, claims), final: now.getTime() >= TO.getTime() + 48 * H };
  };

  /* S3 returning users: acted last week and this week ÷ acted last week */
  const returning = async () => {
    const win = { $gte: PREV, $lt: TO };
    const act = (coll: string, match: Record<string, unknown>, t: string): PipelineStage =>
      ({ $unionWith: { coll, pipeline: [{ $match: match }, { $project: { _id: 0, user: "$user", t } }] } }) as PipelineStage;
    const [r] = await Claim.aggregate([
      { $match: { createdAt: win } },
      { $project: { _id: 0, user: 1, t: "$createdAt" } },
      act("bookings", { source: "app", status: { $ne: "pending" }, createdAt: win }, "$createdAt"),
      act("pointsentries", { key: { $regex: "^(rsvp|game):" }, createdAt: win }, "$createdAt"),
      act("reviews", { createdAt: win }, "$createdAt"),
      act("analytics_events", { src: "api", name: { $in: ["follow", "notify_me"] }, at: win }, "$at"),
      { $match: { user: { $ne: null } } },
      { $group: { _id: "$user", prev: { $max: { $lt: ["$t", FROM] } }, cur: { $max: { $gte: ["$t", FROM] } } } },
      { $lookup: { from: "users", localField: "_id", foreignField: "_id", as: "u", pipeline: [{ $project: { role: 1, city: 1 } }] } },
      { $match: { "u.role": { $ne: "admin" }, "u.city": city } },
      {
        $group: {
          _id: null,
          actorsPrev: { $sum: { $cond: ["$prev", 1, 0] } },
          actorsThis: { $sum: { $cond: ["$cur", 1, 0] } },
          returning: { $sum: { $cond: [{ $and: ["$prev", "$cur"] }, 1, 0] } },
        },
      },
    ]);
    const actorsPrev = r?.actorsPrev ?? 0;
    return { actorsPrev, actorsThis: r?.actorsThis ?? 0, returning: r?.returning ?? 0, returningPct: pct(r?.returning ?? 0, actorsPrev), target: TARGETS.returningPct };
  };

  /* S4 live truck-hours: each live_start runs to the earliest of its until, the next start/stop, now, week end */
  const truckHours = async (from: Date, to: Date) => {
    const [r] = await AnalyticsEvent.aggregate([
      { $match: { src: "api", city, name: { $in: ["live_start", "live_stop"] }, at: { $gte: new Date(from.getTime() - 16 * H), $lt: to } } },
      { $setWindowFields: { partitionBy: "$bizId", sortBy: { at: 1 }, output: { nextAt: { $shift: { output: "$at", by: 1 } } } } },
      { $match: { name: "live_start" } },
      { $project: { bizId: 1, s: { $max: ["$at", from] }, e: { $min: ["$props.until", { $ifNull: ["$nextAt", "$props.until"] }, now, to] } } },
      { $project: { bizId: 1, h: { $max: [0, { $divide: [{ $subtract: ["$e", "$s"] }, H] }] } } },
      { $group: { _id: null, truckHours: { $sum: "$h" }, trucks: { $addToSet: "$bizId" } } },
      { $project: { _id: 0, truckHours: { $round: ["$truckHours", 1] }, trucks: { $size: "$trucks" } } },
    ]);
    return { hours: r?.truckHours ?? 0, trucks: r?.trucks ?? 0 };
  };

  /* S5 follows + notify-me in the first 7 days, for listings approved LAST week (their window has closed) */
  const newListings = async () => {
    const [r] = await Business.aggregate([
      { $match: { city, approvedAt: { $gte: PREV, $lt: FROM } } },
      {
        $lookup: {
          from: "analytics_events",
          let: { b: "$_id", a: "$approvedAt" },
          as: "pull",
          pipeline: [
            { $match: { src: "api", name: { $in: ["follow", "notify_me"] }, $expr: { $and: [{ $eq: ["$bizId", "$$b"] }, { $gte: ["$at", "$$a"] }, { $lt: ["$at", { $add: ["$$a", 7 * D] }] }] } } },
            { $group: { _id: { u: "$user", n: "$name" } } },
          ],
        },
      },
      { $project: { name: 1, slug: 1, pull: { $size: "$pull" } } },
      { $group: { _id: null, listings: { $sum: 1 }, perListing: { $avg: "$pull" }, each: { $push: { slug: "$slug", name: "$name", pull: "$pull" } } } },
    ]);
    return { listings: r?.listings ?? 0, perListing: r ? Math.round(r.perListing * 10) / 10 : null, each: r?.each ?? [] };
  };

  /* Channels: Q8 landing sessions, Q10 new users, Q9 verified visits, by first-touch source */
  const channels = async () => {
    const [sessions, newUsers, vvClaims, vvBookings] = await Promise.all([
      AnalyticsEvent.aggregate<{ _id: { ch?: string; content?: string }; sessions: number }>([
        { $match: { src: "web", city, name: "page_view", first: true, staff: { $ne: true }, at: { $gte: FROM, $lt: TO } } },
        { $group: { _id: { ch: "$ch", content: "$utm.content" }, sessions: { $sum: 1 } } },
      ]),
      User.aggregate<{ _id: string; n: number }>([
        { $match: { createdAt: { $gte: FROM, $lt: TO }, role: { $ne: "admin" }, city } },
        { $group: { _id: { $ifNull: ["$acq.source", "unknown"] }, n: { $sum: 1 } } },
      ]),
      Claim.aggregate<{ _id: string; n: number }>([
        { $match: { status: "redeemed", redeemedAt: { $gte: FROM, $lt: TO }, ...notAdmin } },
        ...realBiz(),
        notSelf,
        { $lookup: { from: "users", localField: "user", foreignField: "_id", as: "u", pipeline: [{ $project: { acq: 1 } }] } },
        { $group: { _id: { $ifNull: [{ $first: "$u.acq.source" }, "unknown"] }, n: { $sum: 1 } } },
      ]),
      Booking.aggregate<{ _id: string; n: number }>([
        { $match: { source: "app", status: "completed", date: { $gte: fromStr, $lt: toStr }, ...notAdmin } },
        ...realBiz(),
        notSelf,
        { $lookup: { from: "users", localField: "user", foreignField: "_id", as: "u", pipeline: [{ $project: { acq: 1 } }] } },
        { $group: { _id: { $ifNull: [{ $first: "$u.acq.source" }, "unknown"] }, n: { $sum: 1 } } },
      ]),
    ]);
    type Row = { source: string; sessions: number; newUsers: number; verifiedVisits: number; byContent?: { content: string; sessions: number }[] };
    const rows = new Map<string, Row>();
    const row = (source: string) => {
      if (!rows.has(source)) rows.set(source, { source, sessions: 0, newUsers: 0, verifiedVisits: 0 });
      return rows.get(source)!;
    };
    for (const s of sessions) {
      const r = row(s._id.ch ?? "unknown");
      r.sessions += s.sessions;
      if (s._id.content) (r.byContent ??= []).push({ content: s._id.content, sessions: s.sessions });
    }
    for (const u of newUsers) row(u._id).newUsers += u.n;
    for (const v of [...vvClaims, ...vvBookings]) row(v._id).verifiedVisits += v.n;
    for (const r of rows.values()) r.byContent?.sort((a, b) => b.sessions - a.sessions);
    return [...rows.values()].sort((a, b) => b.verifiedVisits - a.verifiedVisits || b.sessions - a.sessions || b.newUsers - a.newUsers);
  };

  /* Q11 web funnel steps (distinct sessions) and web totals */
  const web = async () => {
    const webMatch = { src: "web", city, staff: { $ne: true }, at: { $gte: FROM, $lt: TO } };
    const [[steps], [totals], visitorDays, topPages] = await Promise.all([
      AnalyticsEvent.aggregate([
        { $match: webMatch },
        {
          $group: {
            _id: "$sid",
            discover: { $max: { $and: [{ $eq: ["$name", "page_view"] }, { $regexMatch: { input: { $ifNull: ["$path", ""] }, regex: "^/(pulse|b/)" } }] } },
            claimTap: { $max: { $eq: ["$name", "claim_tap"] } },
            claimGate: { $max: { $and: [{ $eq: ["$name", "gate_shown"] }, { $eq: ["$props.action", "claim"] }] } },
            play: { $max: { $and: [{ $eq: ["$name", "page_view"] }, { $regexMatch: { input: { $ifNull: ["$path", ""] }, regex: "^/play" } }] } },
            bookStart: { $max: { $eq: ["$name", "book_start"] } },
            list: { $max: { $and: [{ $eq: ["$name", "page_view"] }, { $eq: ["$path", "/list"] }] } },
            listStart: { $max: { $eq: ["$name", "list_start"] } },
          },
        },
        {
          $group: {
            _id: null,
            sessions: { $sum: 1 },
            discover: { $sum: { $cond: ["$discover", 1, 0] } },
            claimTap: { $sum: { $cond: ["$claimTap", 1, 0] } },
            claimGate: { $sum: { $cond: ["$claimGate", 1, 0] } },
            play: { $sum: { $cond: ["$play", 1, 0] } },
            bookStart: { $sum: { $cond: ["$bookStart", 1, 0] } },
            list: { $sum: { $cond: ["$list", 1, 0] } },
            listStart: { $sum: { $cond: ["$listStart", 1, 0] } },
          },
        },
      ]),
      AnalyticsEvent.aggregate([
        { $match: { ...webMatch, name: "page_view" } },
        { $group: { _id: null, pageViews: { $sum: 1 }, hi: { $sum: { $cond: [{ $eq: ["$lang", "hi"] }, 1, 0] } }, withLang: { $sum: { $cond: [{ $in: ["$lang", ["en", "hi"]] }, 1, 0] } } } },
      ]),
      // distinct visitor per IST day, summed over the week (the salt changes daily by design)
      AnalyticsEvent.aggregate([
        { $match: { ...webMatch, vid: { $exists: true } } },
        { $group: { _id: { d: { $dateToString: { date: "$at", format: "%Y-%m-%d", timezone: "Asia/Kolkata" } }, v: "$vid" } } },
        { $count: "n" },
      ]),
      AnalyticsEvent.aggregate<{ _id: string; views: number }>([
        { $match: { ...webMatch, name: "page_view", path: { $exists: true } } },
        { $group: { _id: "$path", views: { $sum: 1 } } },
        { $sort: { views: -1 } },
        { $limit: 10 },
      ]),
    ]);
    return {
      steps: steps ?? { sessions: 0, discover: 0, claimTap: 0, claimGate: 0, play: 0, bookStart: 0, list: 0, listStart: 0 },
      sessions: steps?.sessions ?? 0,
      pageViews: totals?.pageViews ?? 0,
      visitorDays: visitorDays[0]?.n ?? 0,
      topPages: topPages.map((p) => ({ path: p._id, views: p.views })),
      hindiShare: totals?.withLang ? Math.round((totals.hi / totals.withLang) * 100) / 100 : null,
    };
  };

  /* Play funnel: app bookings made this week (not abandoned online holds), and no-shows by play date */
  const bookingsMade = () =>
    count(Booking.aggregate([{ $match: { source: "app", status: { $ne: "pending" }, createdAt: { $gte: FROM, $lt: TO }, ...notAdmin } }, ...realBiz(), notSelf, { $count: "n" }]));
  const noShows = () =>
    count(Booking.aggregate([{ $match: { source: "app", status: "no_show", date: { $gte: fromStr, $lt: toStr }, ...notAdmin } }, ...realBiz(), notSelf, { $count: "n" }]));
  const eventCount = (name: string) => AnalyticsEvent.countDocuments({ src: "api", city, name, at: { $gte: FROM, $lt: TO } });

  /* Hygiene: Q12 bookings whose day has passed but the venue never marked; pending listings; counter friction */
  const hygiene = async () => {
    const [unmarked, pendingListings, refused] = await Promise.all([
      Booking.aggregate<{ venue: string; slug: string; n: number }>([
        { $match: { source: "app", status: "confirmed", date: { $lt: istDateStr(now) } } },
        ...realBiz(),
        { $group: { _id: "$business", n: { $sum: 1 }, venue: { $first: "$b.name" }, slug: { $first: "$b.slug" } } },
        { $sort: { n: -1 } },
        { $project: { _id: 0, venue: 1, slug: 1, n: 1 } },
      ]),
      Business.countDocuments({ city, status: "pending" }),
      AnalyticsEvent.aggregate<{ _id: string; n: number }>([
        { $match: { src: "api", name: "redeem_refused", at: { $gte: FROM, $lt: TO } } },
        { $group: { _id: "$props.reason", n: { $sum: 1 } } },
      ]),
    ]);
    return { unmarkedBookings: unmarked, pendingListings, redeemRefused: Object.fromEntries(refused.map((r) => [r._id, r.n])) };
  };

  const [redeemedNow, playedNow, redeemedPrev, playedPrev, trendRows, merch, merchPrev, cr, ret, trucks, trucksPrev, listings, ch, w, made, noShow, submitted, approved, hyg] =
    await Promise.all([
      redeemed(FROM, TO),
      played(fromStr, toStr),
      redeemed(PREV, FROM),
      played(prevStr, fromStr),
      trend(),
      merchants(FROM, TO),
      merchants(PREV, FROM),
      claimRedeem(),
      returning(),
      truckHours(FROM, TO),
      truckHours(PREV, FROM),
      newListings(),
      channels(),
      web(),
      bookingsMade(),
      noShows(),
      eventCount("listing_submitted"),
      eventCount("listing_approved"),
      hygiene(),
    ]);

  const verifiedVisits = redeemedNow + playedNow;
  const prev = redeemedPrev + playedPrev;
  return {
    city,
    week,
    from: FROM,
    to: TO,
    generatedAt: now,
    final: now.getTime() >= TO.getTime() + 48 * H,
    northStar: {
      verifiedVisits,
      redeemedCoupons: redeemedNow,
      playedBookings: playedNow,
      prev,
      changePct: prev > 0 ? Math.round(((verifiedVisits - prev) / prev) * 1000) / 10 : null,
      trend: trendRows,
      target: { week6: TARGETS.verifiedVisitsWeek6 },
    },
    merchants: { ...merch, prev: merchPrev.active, target: { week2: TARGETS.activeMerchantsWeek2 } },
    claimRedeem: cr,
    returning: ret,
    truckHours: { hours: trucks.hours, trucks: trucks.trucks, prev: trucksPrev.hours },
    newListings: listings,
    channels: ch,
    funnels: {
      deal: { sessions: w.steps.sessions, discover: w.steps.discover, claimTap: w.steps.claimTap, claimGate: w.steps.claimGate, claims: cr.claims, redeemed: cr.redeemedAny },
      play: { sessions: w.steps.sessions, play: w.steps.play, bookStart: w.steps.bookStart, bookings: made, played: playedNow, noShow },
      merchant: { listViews: w.steps.list, listStart: w.steps.listStart, submitted, approved },
    },
    web: { sessions: w.sessions, pageViews: w.pageViews, visitorDays: w.visitorDays, topPages: w.topPages, hindiShare: w.hindiShare },
    hygiene: hyg,
  };
}
export type WeeklyNumbers = Awaited<ReturnType<typeof weeklyNumbers>>;

/** For GET /api/admin/weekly: a final snapshot if there is one (unless fresh), else computed live. */
export async function getWeekly({ city = "bareilly", week, fresh = false, now = new Date() }: { city?: string; week?: string; fresh?: boolean; now?: Date }) {
  const w = week ?? lastFullWeek(now);
  if (!fresh) {
    const snap = await WeeklyReport.findOne({ city, week: w, final: true }).lean();
    if (snap) return snap.numbers as WeeklyNumbers;
  }
  const numbers = await weeklyNumbers({ city, week: w, now });
  // freeze a final week the first time it's computed, so later clean-ups don't change history
  if (numbers.final)
    await WeeklyReport.updateOne({ city, week: w, final: { $ne: true } }, { $set: { final: true, generatedAt: now, numbers } }, { upsert: true }).catch((e) => {
      if ((e as { code?: number }).code !== 11000) throw e; // a final snapshot already exists
    });
  return numbers;
}

/* ---------- Monday digest + Wednesday finalise (run from the 5-minute job) ---------- */
const weekLabel = (week: string) => weekStart(week).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
const signed = (n: number | null) => (n === null ? "" : ` (${n >= 0 ? "+" : ""}${Math.round(n)}%)`);
const orDash = (n: number | null, unit = "%") => (n === null ? "–" : `${Math.round(n)}${unit}`);

function digestText(n: WeeklyNumbers) {
  const top = n.channels.find((c) => c.source !== "unknown" && (c.verifiedVisits || c.sessions || c.newUsers));
  return {
    title: `Week of ${weekLabel(n.week)}: ${n.northStar.verifiedVisits} verified visits${signed(n.northStar.changePct)}`,
    body: [
      `Merchants ${n.merchants.active}`,
      `claim→redeem ${orDash(n.claimRedeem.rate48h)}${n.claimRedeem.final ? "" : " (provisional)"}`,
      `returning ${orDash(n.returning.returningPct)}`,
      `truck-hours ${Math.round(n.truckHours.hours)}`,
      `top channel: ${top?.source ?? "none yet"}`,
    ].join(" · "),
  };
}

const notifyAdmins = async (t: { title: string; body: string }) => {
  const admins = (await User.find({ role: "admin" }, "_id").lean()).map((a) => a._id);
  await notify(admins, { type: "weekly", emoji: "📊", ...t, link: "/admin?tab=numbers" });
};

/**
 * From Monday 09:00 IST: snapshot last week (final: false) and send the digest to admins, once (the unique
 * index on city+week decides who wins). From Wednesday 00:00 IST: recompute, mark final, and notify again
 * only if verified visits moved by 5% or more.
 */
export async function weeklyDigest(now = new Date(), city = "bareilly") {
  const thisMonday = mondayOf(now);
  const week = istDateStr(new Date(thisMonday.getTime() - 7 * D));
  if (now.getTime() < thisMonday.getTime() + 9 * H) return;

  const snap = await WeeklyReport.findOne({ city, week }, "final numbers.northStar.verifiedVisits").lean();
  if (!snap) {
    const numbers = await weeklyNumbers({ city, week, now });
    try {
      await WeeklyReport.create({ city, week, final: numbers.final, generatedAt: now, numbers });
    } catch (e) {
      if ((e as { code?: number }).code === 11000) return; // another instance sent it
      throw e;
    }
    await notifyAdmins(digestText(numbers));
    return;
  }
  if (snap.final || now.getTime() < thisMonday.getTime() + 2 * D) return;
  const numbers = await weeklyNumbers({ city, week, now });
  const done = await WeeklyReport.updateOne({ city, week, final: { $ne: true } }, { $set: { final: true, generatedAt: now, numbers } });
  if (!done.modifiedCount) return;
  const before = (snap.numbers as WeeklyNumbers | undefined)?.northStar?.verifiedVisits ?? 0;
  const after = numbers.northStar.verifiedVisits;
  if (after !== before && Math.abs(after - before) >= 0.05 * Math.max(before, 1)) {
    const t = digestText(numbers);
    await notifyAdmins({ title: `Final: ${t.title} (was ${before})`, body: t.body });
  }
}
