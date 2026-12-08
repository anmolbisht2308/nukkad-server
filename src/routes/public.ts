import { Router } from "express";
import { customAlphabet } from "nanoid";
import { z } from "zod";
import type { Types } from "mongoose";
import { body, HttpError, normalizePhone, notFound, parseQuery } from "../lib/http.js";
import { daysAgo, window, type When } from "../lib/time.js";
import { optionalAuth, requireAuth, signToken } from "../middleware/auth.js";
import { BUSINESS_KINDS, Business, Claim, Deal, Event, PUBLIC_BIZ, Review, User, Waitlist } from "../models/index.js";
import { Booking } from "../models/play.js";
import { Tournament } from "../models/host.js";
import { award, POINTS } from "../lib/points.js";
import { notify } from "../lib/notify.js";
import { CITIES } from "../lib/cities.js";
import { checkPinStrength, hashPin, pinSchema } from "../lib/pin.js";
import { track } from "../models/analytics.js";

const r = Router();
const couponCode = customAlphabet("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 6);

const liveFilter = () => ({ "live.isLive": true, "live.until": { $gt: new Date() } });
const activeDeal = () => ({ active: true, startsAt: { $lte: new Date() }, endsAt: { $gt: new Date() }, $expr: { $lt: ["$claimedCount", "$limit"] } });

/* ---------- Feed: everything happening in the city for a time window ---------- */
r.get("/feed", async (req, res) => {
  const { when, city } = parseQuery(
    z.object({ when: z.enum(["today", "tonight", "weekend", "week"]).default("today"), city: z.string().default("bareilly") }),
    req.query
  );
  const { from, to } = window(when as When);

  const cityBiz = (await Business.find({ city, ...PUBLIC_BIZ }, "_id").lean()).map((b) => b._id);
  const [liveTrucks, newOpenings, comingSoon, deals, events] = await Promise.all([
    Business.find({ city, ...PUBLIC_BIZ, ...liveFilter() }).sort({ "live.updatedAt": -1 }).limit(12).lean(),
    Business.find({ city, ...PUBLIC_BIZ, "opening.status": "open", "opening.date": { $gte: daysAgo(21), $lte: new Date() } }).sort({ "opening.date": -1 }).limit(8).lean(),
    Business.find({ city, ...PUBLIC_BIZ, "opening.status": "coming_soon" }).sort({ "opening.date": 1 }).limit(8).lean(),
    // only this city's deals (it used to show every city's)
    Deal.find({ ...activeDeal(), business: { $in: cityBiz } }).sort({ claimedCount: -1 }).limit(10).populate("business", "slug name emoji theme area kind").lean(),
    Event.find({ city, startsAt: { $gte: from, $lte: to } }).sort({ startsAt: 1 }).limit(12).lean(),
  ]);
  res.json({ when, window: { from, to }, liveTrucks, newOpenings, comingSoon, deals, events });
});

/* ---------- Stats for the landing page ---------- */
r.get("/stats", async (_req, res) => {
  const [live, businesses, deals, events, waitlist] = await Promise.all([
    Business.countDocuments({ ...PUBLIC_BIZ, ...liveFilter() }),
    Business.countDocuments(PUBLIC_BIZ),
    Deal.countDocuments(activeDeal()),
    Event.countDocuments({ startsAt: { $gte: new Date() } }),
    Waitlist.countDocuments(),
  ]);
  res.json({ live, businesses, deals, events, waitlist });
});

/* ---------- Businesses ---------- */
r.get("/businesses", async (req, res) => {
  const q = parseQuery(
    z.object({
      kind: z.enum(BUSINESS_KINDS).optional(),
      q: z.string().trim().max(60).optional(),
      lng: z.coerce.number().optional(),
      lat: z.coerce.number().optional(),
      km: z.coerce.number().max(50).default(10),
      limit: z.coerce.number().max(50).default(24),
      city: z.string().default("bareilly"),
    }),
    req.query
  );
  const filter: Record<string, unknown> = { city: q.city, ...PUBLIC_BIZ };
  if (q.kind) filter.kind = q.kind;
  if (q.q) filter.$text = { $search: q.q };
  if (q.lng !== undefined && q.lat !== undefined && !q.q)
    filter.location = { $near: { $geometry: { type: "Point", coordinates: [q.lng, q.lat] }, $maxDistance: q.km * 1000 } };
  const items = await Business.find(filter).limit(q.limit).lean();
  res.json({ items });
});

r.get("/businesses/:slug", optionalAuth, async (req, res) => {
  const b = await Business.findOne({ slug: req.params.slug }).lean();
  // a listing waiting for approval is visible only to its owner and admins
  const canSeeHidden = !!req.user && (req.user.role === "admin" || String(b?.owner) === req.user.id);
  if (!b || (b.status && b.status !== "live" && !canSeeHidden)) throw notFound("Business not found");
  const deals = await Deal.find({ business: b._id, ...activeDeal() }).sort({ endsAt: 1 }).lean();
  let me: { following: boolean; notified: boolean; claims: Record<string, string> } | undefined;
  if (req.user) {
    const [u, notified, claims] = await Promise.all([
      User.findById(req.user.id, "follows").lean(),
      Business.exists({ _id: b._id, "opening.notifyList": req.user.id }),
      Claim.find({ user: req.user.id, business: b._id }, "deal code").lean(),
    ]);
    me = {
      following: !!u?.follows?.some((f) => String(f) === String(b._id)),
      notified: !!notified,
      claims: Object.fromEntries(claims.map((c) => [String(c.deal), c.code])),
    };
  }
  res.json({ business: b, deals, me });
});

r.post("/businesses/:slug/follow", requireAuth, async (req, res) => {
  const b = await Business.findOne({ slug: req.params.slug, ...PUBLIC_BIZ }, "_id city");
  if (!b) throw notFound("Business not found");
  const added = await User.updateOne({ _id: req.user!.id, follows: { $ne: b._id } }, { $push: { follows: b._id } });
  if (added.modifiedCount) {
    await Business.updateOne({ _id: b._id }, { $inc: { followersCount: 1 } });
    await track("follow", { user: req.user!.id, bizId: b._id, city: b.city });
    res.json({ following: true });
    return;
  }
  const removed = await User.updateOne({ _id: req.user!.id }, { $pull: { follows: b._id } });
  await Business.updateOne({ _id: b._id, followersCount: { $gt: 0 } }, { $inc: { followersCount: -1 } });
  if (removed.modifiedCount) await track("unfollow", { user: req.user!.id, bizId: b._id, city: b.city });
  res.json({ following: false });
});

r.post("/businesses/:slug/notify", requireAuth, async (req, res) => {
  const upd = await Business.updateOne(
    { slug: req.params.slug, ...PUBLIC_BIZ, "opening.status": "coming_soon", "opening.notifyList": { $ne: req.user!.id } },
    { $push: { "opening.notifyList": req.user!.id }, $inc: { "opening.notifyCount": 1 } }
  );
  if (upd.modifiedCount) {
    const b = await Business.findOne({ slug: req.params.slug }, "_id city").lean();
    if (b) await track("notify_me", { user: req.user!.id, bizId: b._id, city: b.city });
  }
  res.json({ notified: true, added: upd.modifiedCount > 0 });
});

/* ---------- Deals & coupons ---------- */
r.post("/deals/:id/claim", requireAuth, async (req, res) => {
  const existing = await Claim.findOne({ deal: req.params.id, user: req.user!.id }).lean();
  if (existing) {
    res.json({ claim: existing });
    return;
  }
  // atomic: only increments if the deal is still live and under its limit
  const deal = await Deal.findOneAndUpdate({ _id: req.params.id, ...activeDeal() }, { $inc: { claimedCount: 1 } }, { returnDocument: "after" });
  if (!deal) throw new HttpError(410, "This deal has ended or is fully claimed");
  try {
    const claim = await Claim.create({ deal: deal._id, business: deal.business, user: req.user!.id, code: couponCode() });
    res.status(201).json({ claim });
  } catch (e) {
    await Deal.updateOne({ _id: deal._id }, { $inc: { claimedCount: -1 } });
    // a double tap raced us to it: hand back the coupon the other request created
    if ((e as { code?: number }).code === 11000) {
      const mine = await Claim.findOne({ deal: deal._id, user: req.user!.id }).lean();
      if (mine) {
        res.json({ claim: mine });
        return;
      }
    }
    throw e;
  }
});

r.get("/me/claims", requireAuth, async (req, res) => {
  const claims = await Claim.find({ user: req.user!.id })
    .sort({ createdAt: -1 })
    .populate("deal", "title description endsAt")
    .populate("business", "slug name emoji theme area")
    .lean();
  res.json({ claims });
});

/* ---------- Events ---------- */
r.get("/events", async (req, res) => {
  const { when, kind, city } = parseQuery(
    z.object({ when: z.enum(["today", "tonight", "weekend", "week", "upcoming"]).default("week"), kind: z.string().optional(), city: z.string().default("bareilly") }),
    req.query
  );
  // "upcoming" = everything from now on (event listings and the sitemap)
  const { from, to } = when === "upcoming" ? { from: new Date(), to: new Date(Date.now() + 365 * 86_400_000) } : window(when as When);
  const filter: Record<string, unknown> = { city, startsAt: { $gte: from, $lte: to } };
  if (kind) filter.kind = kind;
  const events = await Event.find(filter).sort({ startsAt: 1 }).lean();
  res.json({ events });
});

r.post("/events/:slug/rsvp", requireAuth, async (req, res) => {
  const uid = req.user!.id;
  const event = await Event.findOne({ slug: req.params.slug }, "startsAt endsAt").lean();
  if (!event) throw notFound("Event not found");
  if ((event.endsAt ?? event.startsAt).getTime() <= Date.now()) throw new HttpError(409, "This event has ended", "event_ended");
  const joined = await Event.updateOne(
    { slug: req.params.slug, attendees: { $ne: uid }, $expr: { $lt: ["$rsvpCount", "$capacity"] } },
    { $push: { attendees: uid }, $inc: { rsvpCount: 1 } }
  );
  if (joined.modifiedCount) {
    const ev = await Event.findOne({ slug: req.params.slug }, "title").lean();
    await award(uid, POINTS.rsvp, `RSVP: ${ev?.title ?? "event"}`, `rsvp:${req.params.slug}:${uid}`);
    res.json({ going: true });
    return;
  }
  const left = await Event.updateOne({ slug: req.params.slug, attendees: uid }, { $pull: { attendees: uid }, $inc: { rsvpCount: -1 } });
  if (!left.modifiedCount) {
    if (!(await Event.exists({ slug: req.params.slug }))) throw notFound("Event not found");
    throw new HttpError(409, "This event is full");
  }
  res.json({ going: false });
});

/* ---------- List your business (self-serve; an admin approves it before it goes public) ---------- */
const slugify = (s: string) =>
  s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 50) || "business";

const KIND_LOOK: Record<string, { emoji: string; from: string; to: string }> = {
  food_truck: { emoji: "🚚", from: "#FFB703", to: "#FB5607" },
  street_stall: { emoji: "🫖", from: "#BC6C25", to: "#7F4F24" },
  cafe: { emoji: "☕", from: "#6F4E37", to: "#2B2118" },
  restaurant: { emoji: "🍛", from: "#E63946", to: "#9D0208" },
  bakery: { emoji: "🎂", from: "#FF8FAB", to: "#C9184A" },
  shop: { emoji: "🛍️", from: "#7209B7", to: "#3A0CA3" },
  sports_venue: { emoji: "🏟️", from: "#38B000", to: "#007200" },
};

r.post(
  "/businesses",
  requireAuth,
  body(
    z.object({
      name: z.string().trim().min(2, "Enter the business name").max(60),
      kind: z.enum(BUSINESS_KINDS),
      city: z.string().default("bareilly"),
      area: z.string().trim().min(2, "Enter the area").max(60),
      address: z.string().trim().max(160).optional(),
      phone: z.string().optional(),
      hours: z.string().trim().max(60).optional(),
      tagline: z.string().trim().max(90).optional(),
      description: z.string().trim().max(600).optional(),
      opensOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), // set = "coming soon" with a countdown
      lng: z.number().min(-180).max(180).optional(),
      lat: z.number().min(-90).max(90).optional(),
      pin: pinSchema.optional(),
    })
  ),
  async (req, res) => {
    const city = CITIES.find((c) => c.slug === req.body.city);
    if (!city || city.status === "coming_soon") throw new HttpError(400, "We're not in that city yet");
    const user = await User.findById(req.user!.id, "+pinHash");
    if (!user) throw new HttpError(401, "Please log in");
    if (!user.pinHash) {
      if (!req.body.pin) throw new HttpError(400, "Set a PIN to protect your business account", "pin_required");
      const weak = checkPinStrength(req.body.pin);
      if (weak) throw new HttpError(400, weak);
      user.pinHash = await hashPin(req.body.pin);
    }
    if ((await Business.countDocuments({ owner: user._id, status: "pending" })) >= 3)
      throw new HttpError(429, "You already have 3 listings waiting for approval");

    const { pin: _pin, lng, lat, opensOn, phone, ...rest } = req.body;
    const at: [number, number] = lng !== undefined && lat !== undefined ? [lng, lat] : [...city.center];
    const look = KIND_LOOK[rest.kind];
    const opening = opensOn
      ? { status: "coming_soon", date: new Date(`${opensOn}T10:00:00+05:30`) }
      : { status: "open", date: new Date() };
    if (opensOn && opening.date.getTime() < Date.now()) throw new HttpError(400, "The opening date has to be in the future");

    const base = slugify(`${rest.name} ${rest.area}`);
    let b;
    for (let attempt = 0; ; attempt++) {
      const slug = attempt === 0 ? base : `${base}-${Math.random().toString(36).slice(2, 6)}`;
      try {
        b = await Business.create({
          ...rest,
          slug,
          city: city.slug,
          phone: phone ? normalizePhone(phone) : undefined,
          emoji: look.emoji,
          theme: { from: look.from, to: look.to },
          location: { type: "Point", coordinates: at },
          owner: user._id,
          status: "pending",
          opening,
          tags: [],
        });
        break;
      } catch (e) {
        if ((e as { code?: number }).code !== 11000 || attempt >= 4) throw e;
      }
    }
    if (user.role === "user") user.role = "merchant";
    await user.save();

    await track("listing_submitted", { user: user._id, bizId: b._id, city: b.city, props: { kind: b.kind } });
    const admins = (await User.find({ role: "admin" }, "_id").lean()).map((a) => a._id);
    await notify(admins, { type: "listing", emoji: "🆕", title: `New listing to review: ${b.name}`, body: `${b.area}, ${city.name}`, link: "/admin" });
    res.status(201).json({ business: b, token: signToken({ id: String(user._id), role: user.role as "merchant" }) });
  }
);

/* ---------- Reviews: only from people Nukkad saw walk in (a redeemed coupon or a played booking) ---------- */
async function visitProof(userId: string, businessId: Types.ObjectId): Promise<"coupon" | "booking" | null> {
  if (await Claim.exists({ user: userId, business: businessId, status: "redeemed" })) return "coupon";
  const today = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  // marked played by the venue, or a confirmed slot on an earlier day
  const played = await Booking.exists({
    business: businessId,
    $and: [
      { $or: [{ user: userId }, { "participants.user": userId }] },
      { $or: [{ status: "completed" }, { status: "confirmed", date: { $lt: today } }] },
    ],
  });
  return played ? "booking" : null;
}

async function refreshRating(businessId: Types.ObjectId) {
  const [agg] = await Review.aggregate([{ $match: { business: businessId } }, { $group: { _id: null, avg: { $avg: "$rating" }, count: { $sum: 1 } } }]);
  await Business.updateOne({ _id: businessId }, { $set: { rating: { avg: agg ? Math.round(agg.avg * 10) / 10 : 0, count: agg?.count ?? 0 } } });
}

r.get("/businesses/:slug/reviews", optionalAuth, async (req, res) => {
  const b = await Business.findOne({ slug: req.params.slug, ...PUBLIC_BIZ }, "_id rating").lean();
  if (!b) throw notFound("Business not found");
  const reviews = await Review.find({ business: b._id }).sort({ updatedAt: -1 }).limit(30).populate("user", "name").lean();
  const items = reviews.map((x) => {
    const u = x.user as unknown as { _id: unknown; name?: string } | null;
    const first = u?.name?.trim().split(/\s+/)[0];
    return { _id: x._id, rating: x.rating, text: x.text, visit: x.visit, reply: x.reply?.text ? x.reply : undefined, at: x.updatedAt, by: first || "A local", mine: !!req.user && String(u?._id) === req.user.id };
  });
  let me: { canReview: boolean; visit: string | null } | undefined;
  if (req.user) {
    const visit = await visitProof(req.user.id, b._id);
    me = { canReview: !!visit, visit };
  }
  res.json({ rating: b.rating, items, me });
});

r.post(
  "/businesses/:slug/reviews",
  requireAuth,
  body(z.object({ rating: z.number().int().min(1).max(5), text: z.string().trim().max(400).optional() })),
  async (req, res) => {
    const b = await Business.findOne({ slug: req.params.slug, ...PUBLIC_BIZ }, "_id name slug owner").lean();
    if (!b) throw notFound("Business not found");
    if (String(b.owner) === req.user!.id) throw new HttpError(403, "You can't review your own business");
    const visit = await visitProof(req.user!.id, b._id);
    if (!visit) throw new HttpError(403, "Reviews are only for people who visited: use a Nukkad coupon here or play a booking first", "no_visit");
    const existing = await Review.exists({ business: b._id, user: req.user!.id });
    const review = await Review.findOneAndUpdate(
      { business: b._id, user: req.user!.id },
      { $set: { rating: req.body.rating, text: req.body.text || undefined, visit } },
      { upsert: true, returnDocument: "after" }
    );
    await refreshRating(b._id);
    if (!existing) {
      await award(req.user!.id, POINTS.review, `Reviewed ${b.name}`, `review:${b._id}:${req.user!.id}`);
      if (b.owner) await notify([b.owner], { type: "review", emoji: "⭐", title: `New ${req.body.rating}★ review for ${b.name}`, body: req.body.text?.slice(0, 80), link: `/b/${b.slug}#reviews` });
    }
    res.status(existing ? 200 : 201).json({ review });
  }
);

r.delete("/businesses/:slug/reviews/mine", requireAuth, async (req, res) => {
  const b = await Business.findOne({ slug: req.params.slug }, "_id").lean();
  if (!b) throw notFound("Business not found");
  await Review.deleteOne({ business: b._id, user: req.user!.id });
  await refreshRating(b._id);
  res.json({ ok: true });
});

/* ---------- Sitemap: every public page the web app should list for search engines ---------- */
r.get("/sitemap", async (_req, res) => {
  const [businesses, events, tournaments] = await Promise.all([
    Business.find(PUBLIC_BIZ, "slug kind city updatedAt").lean(),
    Event.find({ startsAt: { $gte: daysAgo(30) } }, "slug updatedAt").lean(),
    Tournament.find({}, "slug updatedAt").lean(),
  ]);
  res.set("cache-control", "public, max-age=600");
  res.json({
    businesses: businesses.map((b) => ({ slug: b.slug, kind: b.kind, city: b.city, updatedAt: b.updatedAt })),
    events: events.map((e) => ({ slug: e.slug, updatedAt: e.updatedAt })),
    tournaments: tournaments.map((t) => ({ slug: t.slug, updatedAt: (t as { updatedAt?: Date }).updatedAt })),
    cities: CITIES.filter((c) => c.status !== "coming_soon").map((c) => c.slug),
  });
});

/* ---------- Waitlist ---------- */
r.post(
  "/waitlist",
  body(
    z.object({
      phone: z.string(),
      name: z.string().trim().max(60).optional(),
      role: z.enum(["player", "foodie", "business", "venue", "organizer"]).default("foodie"),
      area: z.string().trim().max(60).optional(),
    })
  ),
  async (req, res) => {
    const phone = normalizePhone(req.body.phone);
    // first sign-up wins: nobody can overwrite someone else's name or role by re-sending their number
    const r2 = await Waitlist.updateOne({ phone }, { $setOnInsert: { ...req.body, phone } }, { upsert: true });
    const position = await Waitlist.countDocuments();
    res.status(r2.upsertedCount ? 201 : 200).json({ ok: true, position, ...(r2.upsertedCount ? {} : { already: true }) });
  }
);

export default r;
