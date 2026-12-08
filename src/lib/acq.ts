/* UTM vocabulary (docs/launch/analytics.md section 7). Shared by POST /api/t and the first-touch `acq`
   saved on a new account. Values outside the vocabulary become "other", never an error. */
import { z } from "zod";

export const UTM_SOURCES = ["instagram", "whatsapp", "flyer", "gbp", "reddit", "college"] as const;
export const UTM_MEDIUMS = ["post", "status", "qr", "profile"] as const;
const SLUGGY = /^[a-z0-9_-]{1,32}$/;

const pick = (v: unknown, allowed: readonly string[]) => {
  if (typeof v !== "string" || !v.trim()) return undefined;
  const s = v.trim().toLowerCase();
  return allowed.includes(s) ? s : "other";
};
const sluggy = (v: unknown) => {
  if (typeof v !== "string" || !v.trim()) return undefined;
  const s = v.trim().toLowerCase();
  return SLUGGY.test(s) ? s : "other";
};

export type Utm = { source?: string; medium?: string; campaign?: string; content?: string };
export function cleanUtm(raw: unknown): Utm | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const utm: Utm = { source: pick(r.source, UTM_SOURCES), medium: pick(r.medium, UTM_MEDIUMS), campaign: sluggy(r.campaign), content: sluggy(r.content) };
  for (const k of Object.keys(utm) as (keyof Utm)[]) if (utm[k] === undefined) delete utm[k];
  return Object.keys(utm).length ? utm : undefined;
}

/** First-touch channel sent at sign-up ({ source, medium, campaign, content, landedAt }). Needs a source. */
export function cleanAcq(raw: unknown): (Utm & { landedAt?: Date }) | undefined {
  const utm = cleanUtm(raw);
  if (!utm?.source) return undefined;
  const landed = (raw as { landedAt?: unknown }).landedAt;
  const d = typeof landed === "string" ? new Date(landed) : undefined;
  const ok = d && !Number.isNaN(d.getTime()) && d.getTime() <= Date.now() + 5 * 60_000 && d.getTime() > Date.now() - 365 * 86_400_000;
  return { ...utm, ...(ok ? { landedAt: d } : {}) };
}

/** zod field for routes: accepts anything small, cleaned with cleanAcq (bad values never fail a login). */
export const acqField = z.record(z.string(), z.unknown()).optional();
