import { Router } from "express";
import { z } from "zod";
import { body, HttpError, normalizePhone, notFound } from "../lib/http.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { Business, Claim, Deal, Review, User } from "../models/index.js";
import { notify } from "../lib/notify.js";
import { award, POINTS } from "../lib/points.js";
import { savePublicFile } from "../lib/storage.js";
import { track } from "../models/analytics.js";

const followersOf = async (businessId: unknown) => {
  const filter: Record<string, unknown> = { follows: businessId };
  return (await User.find(filter, "_id").lean()).map((u) => u._id);
};

/* Tools for business owners: go live, redeem coupons, create deals, see results. */
const r = Router();
r.use(requireAuth, requireRole("merchant", "admin"));

const owned = async (id: string, userId: string, role: string) => {
  const b = await Business.findOne(role === "admin" ? { _id: id } : { _id: id, owner: userId });
  if (!b) throw notFound("Business not found");
  return b;
};
/** Going live and posting deals wait until Nukkad has approved the listing. */
const ownedLive = async (id: string, userId: string, role: string) => {
  const b = await owned(id, userId, role);
  if (b.status === "pending") throw new HttpError(409, "Your listing is waiting for approval. You can do this once it's live.");
  if (b.status === "rejected") throw new HttpError(409, "This listing wasn't approved. Edit it and send it again.");
  return b;
};

r.get("/businesses", async (req, res) => {
  const filter = req.user!.role === "admin" ? {} : { owner: req.user!.id };
  const items = await Business.find(filter).sort({ name: 1 }).lean();
  res.json({ items });
});

r.post(
  "/businesses/:id/live",
  body(z.object({ lng: z.number(), lat: z.number(), spot: z.string().trim().min(2).max(80), hours: z.number().min(0.5).max(16).default(4) })),
  async (req, res) => {
    const b = await ownedLive(String(req.params.id), req.user!.id, req.user!.role);
    const { lng, lat, spot, hours } = req.body;
    b.set("live", {
      isLive: true,
      spot,
      location: { type: "Point", coordinates: [lng, lat] },
      until: new Date(Date.now() + hours * 3_600_000),
      updatedAt: new Date(),
    });
    await b.save();
    await track("live_start", { user: req.user!.id, bizId: b._id, city: b.city, props: { hours, until: b.live?.until } });
    await notify(await followersOf(b._id), { type: "truck_live", emoji: b.emoji, title: `${b.name} is live now`, body: `📍 ${spot} · serving for ${hours}h`, link: `/b/${b.slug}` });
    res.json({ live: b.live });
  }
);

r.delete("/businesses/:id/live", async (req, res) => {
  const b = await owned(String(req.params.id), req.user!.id, req.user!.role);
  const wasLive = !!(b.live?.isLive && b.live.until && b.live.until > new Date());
  b.set("live.isLive", false);
  b.set("live.updatedAt", new Date());
  await b.save();
  // only a real early stop ends a session (a stop after "until" adds nothing to truck-hours)
  if (wasLive) await track("live_stop", { user: req.user!.id, bizId: b._id, city: b.city });
  res.json({ live: b.live });
});

r.post(
  "/businesses/:id/deals",
  body(
    z.object({
      title: z.string().trim().min(3).max(80),
      description: z.string().trim().max(240).optional(),
      kind: z.enum(["first_n", "percent", "flat", "bogo", "freebie"]).default("percent"),
      value: z.number().min(0).default(0),
      limit: z.number().int().min(1).max(10000).default(100),
      days: z.number().min(1).max(90).default(7),
    })
  ),
  async (req, res) => {
    const b = await ownedLive(String(req.params.id), req.user!.id, req.user!.role);
    const { days, ...rest } = req.body;
    const deal = await Deal.create({ ...rest, business: b._id, endsAt: new Date(Date.now() + days * 86_400_000) });
    await notify(await followersOf(b._id), { type: "new_deal", emoji: "🎟️", title: `New at ${b.name}: ${deal.title}`, body: `${deal.limit} coupons · claim before they're gone`, link: `/b/${b.slug}` });
    res.status(201).json({ deal });
  }
);

r.get("/businesses/:id/stats", async (req, res) => {
  const b = await owned(String(req.params.id), req.user!.id, req.user!.role);
  const [deals, recent] = await Promise.all([
    Deal.find({ business: b._id }).sort({ createdAt: -1 }).lean(),
    Claim.find({ business: b._id, status: "redeemed" }).sort({ redeemedAt: -1 }).limit(10).populate("deal", "title").lean(),
  ]);
  const claimed = deals.reduce((s, d) => s + d.claimedCount, 0);
  const redeemed = deals.reduce((s, d) => s + d.redeemedCount, 0);
  res.json({
    followers: b.followersCount,
    notify: b.opening?.notifyCount ?? 0,
    claimed,
    redeemed,
    conversion: claimed ? Math.round((redeemed / claimed) * 100) : 0,
    deals,
    recent,
  });
});

/** Edit the listing's details. A sent-back listing goes back into the approval queue. */
r.patch(
  "/businesses/:id",
  body(
    z.object({
      name: z.string().trim().min(2).max(60).optional(),
      area: z.string().trim().min(2).max(60).optional(),
      address: z.string().trim().max(160).optional(),
      phone: z.string().trim().max(20).optional(),
      hours: z.string().trim().max(60).optional(),
      tagline: z.string().trim().max(90).optional(),
      description: z.string().trim().max(600).optional(),
      lng: z.number().min(-180).max(180).optional(),
      lat: z.number().min(-90).max(90).optional(),
    })
  ),
  async (req, res) => {
    const b = await owned(String(req.params.id), req.user!.id, req.user!.role);
    const { lng, lat, phone, ...rest } = req.body;
    b.set(rest);
    if (phone !== undefined) b.set("phone", phone ? normalizePhone(phone) : undefined);
    if (lng !== undefined && lat !== undefined) b.set("location", { type: "Point", coordinates: [lng, lat] });
    if (b.status === "rejected") {
      b.set("status", "pending");
      b.set("reviewNote", undefined);
      const admins = (await User.find({ role: "admin" }, "_id").lean()).map((a) => a._id);
      await notify(admins, { type: "listing", emoji: "🔁", title: `Listing sent again: ${b.name}`, body: b.area, link: "/admin" });
    }
    await b.save();
    res.json({ business: b });
  }
);

/** The owner answers a review, once per review (sending again replaces it). */
r.post("/reviews/:id/reply", body(z.object({ text: z.string().trim().min(2).max(300) })), async (req, res) => {
  const review = await Review.findById(req.params.id);
  if (!review) throw notFound("Review not found");
  await owned(String(review.business), req.user!.id, req.user!.role);
  review.set("reply", { text: req.body.text, at: new Date() });
  await review.save();
  await notify([review.user], { type: "review_reply", emoji: "💬", title: "The owner replied to your review", body: req.body.text.slice(0, 80) });
  res.json({ review });
});

r.get("/businesses/:id/reviews", async (req, res) => {
  const b = await owned(String(req.params.id), req.user!.id, req.user!.role);
  const items = await Review.find({ business: b._id }).sort({ createdAt: -1 }).limit(50).populate("user", "name").lean();
  res.json({ items, rating: b.rating });
});

/** Cover photo, sent as a base64 data URL (≤3 MB). Cloud Storage in production, ./uploads locally. */
r.post("/businesses/:id/photo", body(z.object({ dataUrl: z.string().max(4_200_000) })), async (req, res) => {
  const b = await owned(String(req.params.id), req.user!.id, req.user!.role);
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(req.body.dataUrl);
  if (!m) throw new HttpError(400, "Upload a JPG, PNG or WebP image");
  const buf = Buffer.from(m[2], "base64");
  if (buf.length > 3_000_000) throw new HttpError(413, "Image must be under 3 MB");
  const file = `${b._id}-${Date.now()}.${m[1] === "jpeg" ? "jpg" : m[1]}`;
  b.set("photo", await savePublicFile(file, buf, `image/${m[1]}`));
  await b.save();
  res.json({ photo: b.photo });
});

/** Shop counter scans/enters the customer's code. */
r.post("/redeem", body(z.object({ code: z.string().trim().toUpperCase().length(6) })), async (req, res) => {
  const claim = await Claim.findOne({ code: req.body.code }).populate("deal", "title endsAt").populate("business", "name owner");
  // counter friction for the weekly numbers (the code itself is never stored)
  const refused = (reason: "not_found" | "other_business" | "already_used") => track("redeem_refused", { user: req.user!.id, props: { reason } });
  if (!claim) {
    await refused("not_found");
    throw new HttpError(404, "Code not found");
  }
  const biz = claim.business as unknown as { _id: unknown; name: string; owner?: unknown };
  if (req.user!.role !== "admin" && String(biz.owner) !== req.user!.id) {
    await refused("other_business");
    throw new HttpError(403, "This code belongs to another business");
  }
  if (claim.status === "redeemed") {
    await refused("already_used");
    throw new HttpError(409, `Already used on ${claim.redeemedAt?.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}`);
  }

  const done = await Claim.updateOne({ _id: claim._id, status: "claimed" }, { $set: { status: "redeemed", redeemedAt: new Date() } });
  if (!done.modifiedCount) {
    await refused("already_used");
    throw new HttpError(409, "Already used");
  }
  await Deal.updateOne({ _id: (claim.deal as unknown as { _id: unknown })._id }, { $inc: { redeemedCount: 1 } });
  // no points for redeeming at your own business
  if (String(claim.user) !== String(biz.owner)) await award(claim.user, POINTS.redeem, `Redeemed at ${biz.name}`, `redeem:${claim._id}`);
  res.json({ ok: true, deal: claim.deal, business: biz.name });
});

export default r;
