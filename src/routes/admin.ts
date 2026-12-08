import { Router } from "express";
import { z } from "zod";
import { body, notFound, parseQuery } from "../lib/http.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { Business, Review, User } from "../models/index.js";
import { notify } from "../lib/notify.js";
import { track } from "../models/analytics.js";
import { getWeekly, isMonday } from "../lib/weekly.js";

/* Nukkad staff: approve self-listed businesses before they show up in the city. */
const r = Router();
r.use(requireAuth, requireRole("admin"));

r.get("/businesses", async (req, res) => {
  const { status } = parseQuery(z.object({ status: z.enum(["pending", "live", "rejected"]).default("pending") }), req.query);
  const filter: Record<string, unknown> = status === "live" ? { status: { $nin: ["pending", "rejected"] } } : { status };
  const [items, counts] = await Promise.all([
    Business.find(filter).sort({ createdAt: -1 }).limit(100).populate("owner", "name phone email contactPhone").lean(),
    Business.aggregate([{ $group: { _id: { $ifNull: ["$status", "live"] }, n: { $sum: 1 } } }]),
  ]);
  res.json({ items, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])) });
});

r.post("/businesses/:id/approve", async (req, res) => {
  const b = await Business.findByIdAndUpdate(
    req.params.id,
    { $set: { status: "live", verified: true }, $unset: { reviewNote: 1 }, $min: { approvedAt: new Date() } },
    { returnDocument: "after" }
  );
  if (!b) throw notFound("Business not found");
  await track("listing_approved", { user: req.user!.id, bizId: b._id, city: b.city });
  if (b.owner)
    await notify([b.owner], { type: "listing", emoji: "🎉", title: `${b.name} is live on Nukkad`, body: "Add a cover photo and your first deal to get customers in.", link: "/merchant" });
  res.json({ business: b });
});

r.post("/businesses/:id/reject", body(z.object({ reason: z.string().trim().min(3).max(200) })), async (req, res) => {
  const b = await Business.findByIdAndUpdate(req.params.id, { $set: { status: "rejected", reviewNote: req.body.reason } }, { returnDocument: "after" });
  if (!b) throw notFound("Business not found");
  await track("listing_rejected", { user: req.user!.id, bizId: b._id, city: b.city }); // the reason is not copied
  if (b.owner)
    await notify([b.owner], { type: "listing", emoji: "✏️", title: `${b.name} needs a change before it goes live`, body: req.body.reason, link: "/merchant" });
  res.json({ business: b });
});

/** Remove an abusive review; the business's rating is recomputed. */
r.delete("/reviews/:id", async (req, res) => {
  const review = await Review.findByIdAndDelete(req.params.id);
  if (!review) throw notFound("Review not found");
  const [agg] = await Review.aggregate([{ $match: { business: review.business } }, { $group: { _id: null, avg: { $avg: "$rating" }, count: { $sum: 1 } } }]);
  await Business.updateOne({ _id: review.business }, { $set: { rating: { avg: agg ? Math.round(agg.avg * 10) / 10 : 0, count: agg?.count ?? 0 } } });
  res.json({ ok: true });
});

/** Weekly numbers (docs/launch/analytics.md section 9.1). ?week=<Monday YYYY-MM-DD> (default: last full
    week), ?city=bareilly, ?fresh=1 to recompute instead of reading the final snapshot. */
r.get("/weekly", async (req, res) => {
  const q = parseQuery(
    z.object({
      week: z.string().refine(isMonday, "week must be a Monday, YYYY-MM-DD").optional(),
      city: z.string().trim().max(40).default("bareilly"),
      fresh: z.enum(["1", "true", "0", "false"]).optional(),
    }),
    req.query
  );
  res.json(await getWeekly({ city: q.city, week: q.week, fresh: q.fresh === "1" || q.fresh === "true" }));
});

r.get("/overview", async (_req, res) => {
  const [users, pending] = await Promise.all([User.countDocuments(), Business.countDocuments({ status: "pending" })]);
  res.json({ users, pending });
});

export default r;
