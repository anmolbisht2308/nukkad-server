import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

/** 4–6 digits: easy to type at a busy counter, and the login code still has to be right too. */
export const pinSchema = z.string().regex(/^\d{4,6}$/, "PIN must be 4 to 6 digits");

const WEAK = new Set(["0000", "1111", "1234", "4321", "123456", "654321", "000000", "111111", "121212", "112233"]);
export const checkPinStrength = (pin: string) => {
  if (WEAK.has(pin) || /^(\d)\1+$/.test(pin)) return "Pick a PIN that's harder to guess";
  return null;
};

export async function hashPin(pin: string) {
  const salt = randomBytes(16);
  const hash = await scrypt(pin, salt, 32);
  return `${salt.toString("hex")}:${hash.toString("hex")}`;
}

export async function pinMatches(pin: string, stored: string) {
  const [saltHex, hashHex] = stored.split(":");
  if (!saltHex || !hashHex) return false;
  const want = Buffer.from(hashHex, "hex");
  const got = await scrypt(pin, Buffer.from(saltHex, "hex"), want.length);
  return got.length === want.length && timingSafeEqual(got, want);
}
