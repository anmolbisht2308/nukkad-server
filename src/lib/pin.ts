import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

/** New PINs are 6 digits. Older 4- and 5-digit PINs still work at login (the login check takes up to 6). */
export const pinSchema = z.string().regex(/^\d{6}$/, "PIN must be 6 digits");

const WEAK = new Set(["123456", "654321", "121212", "112233", "123123", "102030", "010203", "696969", "147258", "159753"]);
const SEQUENCES = "0123456789012345 9876543210987654";
export const checkPinStrength = (pin: string) => {
  if (WEAK.has(pin) || /^(\d)\1+$/.test(pin) || SEQUENCES.includes(pin)) return "Pick a PIN that's harder to guess";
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
