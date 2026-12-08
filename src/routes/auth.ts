import { Router } from "express";
import { createHash, randomInt } from "node:crypto";
import { z } from "zod";
import { config } from "../config.js";
import { body, HttpError, normalizePhone } from "../lib/http.js";
import { requireAuth, signToken } from "../middleware/auth.js";
import mongoose, { type Types } from "mongoose";
import { Otp, OtpSend, User } from "../models/index.js";
import { sendOtpSms } from "../lib/sms.js";
import { verifyGoogleCredential } from "../lib/google.js";
import { onlinePayments } from "../lib/payments.js";
import { acqField, cleanAcq } from "../lib/acq.js";
import { track } from "../models/analytics.js";
import { checkPinStrength, hashPin, pinMatches, pinSchema } from "../lib/pin.js";

const r = Router();
const hash = (code: string) => createHash("sha256").update(`${code}:${config.jwtSecret}`).digest("hex");

/* Login-code caps per number (kept in Mongo, so they hold across Cloud Run instances). */
const OTP_CAPS = [
  { ms: 86_400_000, max: 10, msg: "Too many codes for this number today. Try again tomorrow." },
  { ms: 3_600_000, max: 5, msg: "Too many codes for this number. Try again in an hour." },
  { ms: 60_000, max: 1, msg: "Please wait a minute before requesting another code" },
];

/** Which login methods are switched on, so the web app shows only those. */
r.get("/config", (_req, res) => {
  res.set("cache-control", "public, max-age=300");
  res.json({
    otp: config.otpDevMode || config.smsReady,
    otpDemo: config.otpDevMode,
    google: !!config.googleClientId,
    ...(config.googleClientId ? { googleClientId: config.googleClientId } : {}),
    onlinePayments, // false: hide "Pay online", offer pay at venue only
  });
});

r.post("/otp", body(z.object({ phone: z.string() })), async (req, res) => {
  if (!config.otpDevMode && !config.smsReady) throw new HttpError(503, "Phone login isn't available yet. Please use another way to log in.", "otp_off");
  const phone = normalizePhone(req.body.phone);
  // record first, then count (this request included): parallel requests can't slip past the cap
  const sent = await OtpSend.create({ phone });
  for (const cap of OTP_CAPS) {
    const n = await OtpSend.countDocuments({ phone, createdAt: { $gt: new Date(Date.now() - cap.ms) } });
    if (n > cap.max) {
      await sent.deleteOne();
      throw new HttpError(429, cap.msg);
    }
  }

  const code = String(randomInt(100000, 1000000));
  await Otp.deleteMany({ phone });
  await Otp.create({ phone, codeHash: hash(code), expiresAt: new Date(Date.now() + 5 * 60_000) });

  if (config.otpDevMode) {
    if (!config.isProd) console.log(`[otp] ${phone} → ${code}`); // never log codes in production
    res.json({ sent: true, devCode: code });
    return;
  }
  await sendOtpSms(phone, code);
  res.json({ sent: true });
});

const LOCK_SHORT = 30 * 60_000;
const LOCK_LONG = 24 * 3_600_000;
const lockedMessage = (until: Date) =>
  `Too many wrong PINs. Try again after ${until.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}.`;

/**
 * Check a PIN against the account, counting the try BEFORE comparing (one atomic write), so many guesses
 * sent at once can't all see "0 used". Every 5th wrong PIN locks the account: 30 minutes, then 24 hours from
 * the 10th on. The count lives on the user, so a new login code never resets it; only a right PIN does.
 */
export async function checkPin(userId: Types.ObjectId | string, pin: string, pinHash: string) {
  const now = new Date();
  const id = new mongoose.Types.ObjectId(String(userId));
  const counted = await User.collection.findOneAndUpdate(
    { _id: id, $or: [{ pinLockedUntil: { $exists: false } }, { pinLockedUntil: null }, { pinLockedUntil: { $lte: now } }] },
    [
      { $set: { pinFailures: { $add: [{ $ifNull: ["$pinFailures", 0] }, 1] } } },
      {
        $set: {
          pinLockedUntil: {
            $cond: [
              { $eq: [{ $mod: ["$pinFailures", 5] }, 0] },
              { $add: ["$$NOW", { $cond: [{ $gte: ["$pinFailures", 10] }, LOCK_LONG, LOCK_SHORT] }] },
              "$pinLockedUntil",
            ],
          },
        },
      },
    ],
    { returnDocument: "after", projection: { pinFailures: 1, pinLockedUntil: 1 } }
  );
  if (!counted) {
    const u = await User.findById(id, "+pinLockedUntil").lean();
    throw new HttpError(429, lockedMessage(u?.pinLockedUntil ?? new Date(now.getTime() + LOCK_SHORT)), "pin_locked");
  }
  if (await pinMatches(pin, pinHash)) {
    await User.updateOne({ _id: id }, { $set: { pinFailures: 0 }, $unset: { pinLockedUntil: 1 } });
    return;
  }
  const lockedUntil = counted.pinLockedUntil as Date | undefined;
  if (lockedUntil && lockedUntil > now) throw new HttpError(429, lockedMessage(lockedUntil), "pin_locked");
  const left = 5 - ((counted.pinFailures as number) % 5);
  throw new HttpError(401, `Wrong PIN. ${left} ${left === 1 ? "try" : "tries"} left before the account locks.`, "pin_required");
}

/**
 * The PIN step every login method shares: business and staff accounts (and anyone who set a PIN) must
 * give it after the first factor (login code or Google). A business/staff account with no PIN can't log in.
 */
export async function pinStep(existing: { _id: Types.ObjectId; role?: string | null; pinHash?: string | null } | null, pin?: string) {
  if (!existing) return;
  if (existing.role !== "user" && !existing.pinHash)
    throw new HttpError(403, "This business account needs a PIN before it can log in. Contact Nukkad support.", "pin_missing");
  if (existing.pinHash) {
    if (!pin) throw new HttpError(401, "Enter your PIN", "pin_required");
    await checkPin(existing._id, pin, existing.pinHash);
  }
}

r.post(
  "/verify",
  body(z.object({ phone: z.string(), code: z.string().length(6), name: z.string().trim().max(60).optional(), pin: z.string().max(6).optional(), acq: acqField })),
  async (req, res) => {
    const phone = normalizePhone(req.body.phone);
    // count the try before comparing, atomically, so parallel guesses share the same 5 tries
    const otp = await Otp.findOneAndUpdate({ phone, expiresAt: { $gt: new Date() }, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } }, { returnDocument: "after" });
    if (!otp) {
      if (await Otp.exists({ phone, expiresAt: { $gt: new Date() } })) throw new HttpError(429, "Too many attempts, request a new code");
      throw new HttpError(400, "Code expired, request a new one");
    }
    if (otp.codeHash !== hash(req.body.code)) throw new HttpError(400, "Wrong code");
    // a right code doesn't use up a try (the PIN step below has its own counter on the account)
    await Otp.updateOne({ _id: otp._id }, { $inc: { attempts: -1 } });

    const existing = await User.findOne({ phone }, "+pinHash").lean();
    await pinStep(existing, req.body.pin);
    await otp.deleteOne();

    const acq = existing ? undefined : cleanAcq(req.body.acq);
    const user = await User.findOneAndUpdate(
      { phone },
      { $setOnInsert: { phone, ...(acq ? { acq } : {}) }, ...(req.body.name ? { $set: { name: req.body.name } } : {}) },
      { upsert: true, returnDocument: "after" }
    );
    if (!existing) await track("signup", { user: user._id, city: user.city, props: { source: acq?.source, medium: acq?.medium, campaign: acq?.campaign, method: "otp" } });
    const token = signToken({ id: String(user._id), role: user.role as "user" });
    res.json({ token, user: { id: user._id, phone: user.phone, name: user.name, role: user.role, hasPin: !!existing?.pinHash } });
  }
);

/**
 * "Continue with Google". Same answer as /verify, and the same PIN step for business and staff accounts:
 * resend the same credential with `pin` after a pin_required reply (Google's credential is valid for an hour).
 */
r.post(
  "/google",
  body(z.object({ credential: z.string().min(20).max(4096), pin: z.string().max(6).optional(), name: z.string().trim().max(60).optional(), acq: acqField })),
  async (req, res) => {
    const g = await verifyGoogleCredential(req.body.credential);
    const existing = await User.findOne({ googleSub: g.sub }, "+pinHash").lean();
    await pinStep(existing, req.body.pin);

    const name = req.body.name || g.name;
    const acq = existing ? undefined : cleanAcq(req.body.acq);
    const upsert = () =>
      User.findOneAndUpdate(
        { googleSub: g.sub },
        { $set: { email: g.email }, $setOnInsert: { googleSub: g.sub, ...(name ? { name } : {}), ...(acq ? { acq } : {}) } },
        { upsert: true, returnDocument: "after" }
      );
    // two first logins at once: the unique index lets one insert, the other finds it
    const user = await upsert().catch((e) => {
      if ((e as { code?: number }).code === 11000) return upsert();
      throw e;
    });
    if (!existing) await track("signup", { user: user._id, city: user.city, props: { source: acq?.source, medium: acq?.medium, campaign: acq?.campaign, method: "google" } });
    const token = signToken({ id: String(user._id), role: user.role as "user" });
    res.json({ token, user: { id: user._id, phone: user.phone, name: user.name, role: user.role, hasPin: !!existing?.pinHash } });
  }
);

/** Edit your name, or the contact number venues see on your bookings (not verified; Google accounts have no login phone). */
r.patch(
  "/me",
  requireAuth,
  body(z.object({ name: z.string().trim().min(1).max(60).optional(), contactPhone: z.string().max(20).optional() })),
  async (req, res) => {
    const set: Record<string, string> = {};
    const unset: Record<string, 1> = {};
    if (req.body.name) set.name = req.body.name;
    if (req.body.contactPhone !== undefined) {
      if (req.body.contactPhone.trim()) set.contactPhone = normalizePhone(req.body.contactPhone);
      else unset.contactPhone = 1;
    }
    const user = await User.findByIdAndUpdate(req.user!.id, { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { returnDocument: "after" }).lean();
    if (!user) throw new HttpError(401, "Please log in");
    res.json({ user: { id: user._id, phone: user.phone, name: user.name, role: user.role, email: user.email, contactPhone: user.contactPhone } });
  }
);

/** Set or change the PIN. Changing it needs the current one. */
r.post("/pin", requireAuth, body(z.object({ pin: pinSchema, currentPin: z.string().max(6).optional() })), async (req, res) => {
  const user = await User.findById(req.user!.id, "+pinHash");
  if (!user) throw new HttpError(401, "Please log in");
  if (user.pinHash) {
    if (!req.body.currentPin) throw new HttpError(403, "Enter your current PIN");
    await checkPin(user._id, req.body.currentPin, user.pinHash).catch((e) => {
      throw e instanceof HttpError && e.status === 401 ? new HttpError(403, "Your current PIN is wrong") : e;
    });
  }
  const weak = checkPinStrength(req.body.pin);
  if (weak) throw new HttpError(400, weak);
  user.pinHash = await hashPin(req.body.pin);
  await user.save();
  res.json({ ok: true });
});

r.get("/me", requireAuth, async (req, res) => {
  const user = await User.findById(req.user!.id, "+pinHash").lean();
  if (!user) throw new HttpError(401, "Please log in");
  // a role change (e.g. listing a business) needs a fresh token, so hand one out whenever they differ
  const token = user.role !== req.user!.role ? signToken({ id: String(user._id), role: user.role as "user" }) : undefined;
  res.json({
    user: { id: user._id, phone: user.phone, name: user.name, role: user.role, follows: user.follows, hasPin: !!user.pinHash, email: user.email, contactPhone: user.contactPhone },
    ...(token ? { token } : {}),
  });
});

export default r;
