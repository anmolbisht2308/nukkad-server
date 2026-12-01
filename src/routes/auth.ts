import { Router } from "express";
import { createHash, randomInt } from "node:crypto";
import { z } from "zod";
import { config } from "../config.js";
import { body, HttpError, normalizePhone } from "../lib/http.js";
import { requireAuth, signToken } from "../middleware/auth.js";
import { Otp, User } from "../models/index.js";
import { sendOtpSms } from "../lib/sms.js";
import { checkPinStrength, hashPin, pinMatches, pinSchema } from "../lib/pin.js";

const r = Router();
const hash = (code: string) => createHash("sha256").update(`${code}:${config.jwtSecret}`).digest("hex");

r.post("/otp", body(z.object({ phone: z.string() })), async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const recent = await Otp.countDocuments({ phone, expiresAt: { $gt: new Date(Date.now() + 4 * 60_000) } });
  if (recent > 0) throw new HttpError(429, "Please wait a minute before requesting another code");

  const code = String(randomInt(100000, 1000000));
  await Otp.deleteMany({ phone });
  await Otp.create({ phone, codeHash: hash(code), expiresAt: new Date(Date.now() + 5 * 60_000) });

  if (config.otpDevMode) {
    console.log(`[otp] ${phone} → ${code}`);
    res.json({ sent: true, devCode: code });
    return;
  }
  await sendOtpSms(phone, code);
  res.json({ sent: true });
});

r.post(
  "/verify",
  body(z.object({ phone: z.string(), code: z.string().length(6), name: z.string().trim().max(60).optional(), pin: z.string().max(6).optional() })),
  async (req, res) => {
    const phone = normalizePhone(req.body.phone);
    const otp = await Otp.findOne({ phone });
    if (!otp || otp.expiresAt < new Date()) throw new HttpError(400, "Code expired, request a new one");
    if (otp.attempts >= 5) throw new HttpError(429, "Too many attempts, request a new code");
    if (otp.codeHash !== hash(req.body.code)) {
      otp.attempts += 1;
      await otp.save();
      throw new HttpError(400, "Wrong code");
    }

    // Accounts with a PIN (every business and staff account) need it as well. The code stays valid
    // while they type it, and wrong PINs use up the same 5 attempts as wrong codes.
    const existing = await User.findOne({ phone }, "+pinHash").lean();
    // a business or staff account with no PIN yet can't be opened with a code alone
    if (existing && existing.role !== "user" && !existing.pinHash)
      throw new HttpError(403, "This business account needs a PIN before it can log in. Contact Nukkad support.", "pin_missing");
    if (existing?.pinHash) {
      if (!req.body.pin) throw new HttpError(401, "Enter your PIN", "pin_required");
      if (!(await pinMatches(req.body.pin, existing.pinHash))) {
        otp.attempts += 1;
        await otp.save();
        throw new HttpError(401, otp.attempts >= 5 ? "Wrong PIN. Request a new code to try again" : "Wrong PIN", "pin_required");
      }
    }
    await otp.deleteOne();

    const user = await User.findOneAndUpdate(
      { phone },
      { $setOnInsert: { phone }, ...(req.body.name ? { $set: { name: req.body.name } } : {}) },
      { upsert: true, returnDocument: "after" }
    );
    const token = signToken({ id: String(user._id), role: user.role as "user" });
    res.json({ token, user: { id: user._id, phone: user.phone, name: user.name, role: user.role, hasPin: !!existing?.pinHash } });
  }
);

/** Set or change the PIN. Changing it needs the current one. */
r.post("/pin", requireAuth, body(z.object({ pin: pinSchema, currentPin: z.string().max(6).optional() })), async (req, res) => {
  const user = await User.findById(req.user!.id, "+pinHash");
  if (!user) throw new HttpError(401, "Please log in");
  if (user.pinHash && !(req.body.currentPin && (await pinMatches(req.body.currentPin, user.pinHash))))
    throw new HttpError(403, "Your current PIN is wrong");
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
  res.json({ user: { id: user._id, phone: user.phone, name: user.name, role: user.role, follows: user.follows, hasPin: !!user.pinHash }, ...(token ? { token } : {}) });
});

export default r;
