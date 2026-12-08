import mongoose, { type Types } from "mongoose";
import { Business, User } from "../models/index.js";
import { PointsEntry } from "../models/social.js";
import { notify } from "./notify.js";

/* Nukkad Points: earned for real-world actions (verified redemptions, paid bookings,
   tournament entries, events). `key` makes every award idempotent. */
export const POINTS = {
  redeem: 10,
  booking_per_100: 5,
  rsvp: 5,
  tournament: 25,
  open_game: 10,
  review: 10,
} as const;

export const tierFor = (points: number) =>
  points >= 1000 ? { name: "Legend", emoji: "👑", next: null } : points >= 400 ? { name: "Regular", emoji: "🔥", next: 1000 } : points >= 100 ? { name: "Local", emoji: "⭐", next: 400 } : { name: "Newbie", emoji: "🌱", next: 100 };

/** Most points one player can earn in one IST calendar day, whatever they do. */
export const DAILY_POINTS_CAP = 500;

const IST = 330 * 60_000;
const istDayStart = (now = Date.now()) => {
  const t = new Date(now + IST);
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()) - IST);
};

/** True when the user owns this business: no points for bookings, redemptions or entries at your own place. */
export const ownsBusiness = async (user: unknown, business: unknown) =>
  !!user && !!business && !!(await Business.exists({ _id: business, owner: user }));

export async function award(user: string | Types.ObjectId, amount: number, reason: string, key?: string) {
  if (amount <= 0) return false;
  // daily cap (points taken back on a cancel don't free up room)
  const [today] = await PointsEntry.aggregate<{ n: number }>([
    { $match: { user: new mongoose.Types.ObjectId(String(user)), amount: { $gt: 0 }, createdAt: { $gte: istDayStart() } } },
    { $group: { _id: null, n: { $sum: "$amount" } } },
  ]);
  const amt = Math.min(Math.round(amount), DAILY_POINTS_CAP - (today?.n ?? 0));
  if (amt <= 0) return false;
  try {
    await PointsEntry.create({ user, amount: amt, reason, key });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return false; // already awarded
    throw e;
  }
  await User.updateOne({ _id: user }, { $inc: { points: amt } });
  await notify([user], { type: "points", emoji: "🪙", title: `+${amt} Nukkad Points`, body: reason, link: "/me" });
  return true;
}

/**
 * Take back the points an action earned (e.g. a booking that's cancelled). Idempotent: the ledger gets one
 * "<key>:revoked" entry, so a second cancel does nothing, and the same key can't earn again afterwards.
 */
export async function revoke(key: string, reason: string) {
  const entry = await PointsEntry.findOne({ key }, "user amount").lean();
  if (!entry || entry.amount <= 0) return false;
  try {
    await PointsEntry.create({ user: entry.user, amount: -entry.amount, reason, key: `${key}:revoked` });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return false; // already taken back
    throw e;
  }
  await User.updateOne({ _id: entry.user }, { $inc: { points: -entry.amount } });
  await notify([entry.user], { type: "points", emoji: "↩️", title: `−${entry.amount} Nukkad Points`, body: reason, link: "/me" });
  return true;
}
