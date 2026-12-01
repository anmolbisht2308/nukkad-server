/**
 * One-off, safe to re-run. For production after the PIN release:
 *  1. Gives every business/staff account that has no PIN a random 6-digit one and writes them to
 *     deploy/staff-pins.local (git-ignored), so nobody can log into those accounts with a phone number alone.
 *  2. Recomputes every business's rating from real reviews (older demo listings carried made-up numbers).
 *
 *   set -a; . deploy/.env.deploy; set +a; npx tsx src/scripts/secure-staff.ts
 */
import fs from "node:fs";
import { randomInt } from "node:crypto";
import mongoose from "mongoose";
import { Business, Review, User } from "../models/index.js";
import { hashPin } from "../lib/pin.js";

await mongoose.connect(process.env.MONGO_URI ?? "mongodb://127.0.0.1:27017/nukkad");

const staff = await User.find({ role: { $ne: "user" }, $or: [{ pinHash: { $exists: false } }, { pinHash: null }] }, "phone name role").lean();
const lines: string[] = [];
for (const u of staff) {
  let pin: string;
  do pin = String(randomInt(100000, 1000000));
  while (/^(\d)\1+$/.test(pin));
  await User.updateOne({ _id: u._id }, { $set: { pinHash: await hashPin(pin) } });
  lines.push(`${u.phone}\t${u.role}\t${u.name ?? ""}\tPIN ${pin}`);
}
if (lines.length) {
  fs.appendFileSync("deploy/staff-pins.local", `# set ${new Date().toISOString()}\n${lines.join("\n")}\n`, { mode: 0o600 });
}
console.log(`PINs set for ${lines.length} business/staff account(s)${lines.length ? " → deploy/staff-pins.local" : ""}`);

const ratings = await Review.aggregate([{ $group: { _id: "$business", avg: { $avg: "$rating" }, count: { $sum: 1 } } }]);
const byBiz = new Map(ratings.map((r) => [String(r._id), r]));
let fixed = 0;
for (const b of await Business.find({}, "rating").lean()) {
  const r = byBiz.get(String(b._id));
  const want = { avg: r ? Math.round(r.avg * 10) / 10 : 0, count: r?.count ?? 0 };
  if (b.rating?.avg !== want.avg || b.rating?.count !== want.count) {
    await Business.updateOne({ _id: b._id }, { $set: { rating: want } });
    fixed++;
  }
}
console.log(`Ratings recomputed from real reviews for ${fixed} business(es)`);
await mongoose.disconnect();
