/* A small in-memory, per-IP, fixed-window rate limiter (no Redis, no paid service). Each Cloud Run
   instance counts on its own, so the real limit is max × instances (at most 3): fine for stopping floods.
   On by default in production; RATE_LIMIT=on|off overrides (e2e runs locally hit it hard, so it's off there). */
import type { RequestHandler } from "express";
import { config } from "../config.js";
import { HttpError } from "./http.js";

const MAX_KEYS = 50_000; // memory guard: forget everyone if a flood of IPs ever gets this far

export function rateLimit(opts: { windowMs: number; max: number; message?: string }): RequestHandler {
  const hits = new Map<string, { n: number; reset: number }>();
  setInterval(() => {
    const now = Date.now();
    for (const [k, b] of hits) if (b.reset <= now) hits.delete(k);
  }, opts.windowMs).unref();
  return (req, res, next) => {
    if (!config.rateLimit) return next();
    const key = req.ip ?? "unknown";
    const now = Date.now();
    let b = hits.get(key);
    if (!b || b.reset <= now) {
      if (hits.size >= MAX_KEYS) hits.clear();
      b = { n: 0, reset: now + opts.windowMs };
      hits.set(key, b);
    }
    b.n++;
    if (b.n > opts.max) {
      res.set("retry-after", String(Math.ceil((b.reset - now) / 1000)));
      throw new HttpError(429, opts.message ?? "Too many requests. Please wait a few minutes and try again.", "rate_limited");
    }
    next();
  };
}
