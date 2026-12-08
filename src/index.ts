import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import mongoose from "mongoose";
import { config } from "./config.js";
import { errorHandler } from "./lib/http.js";
import { rateLimit } from "./lib/rateLimit.js";
import { runJobs, startJobs } from "./lib/jobs.js";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import auth from "./routes/auth.js";
import pub from "./routes/public.js";
import merchant from "./routes/merchant.js";
import play from "./routes/play.js";
import venue from "./routes/venue.js";
import host from "./routes/host.js";
import social from "./routes/social.js";
import admin from "./routes/admin.js";
import { collect, collectBody } from "./routes/collect.js";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1); // one hop: Google's front end. req.ip can't be faked with X-Forwarded-For
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } })); // lets the web app show uploaded photos
app.use(cors({ origin: config.webOrigin }));
// anonymous web events: before the JSON parser and the request log, so it always answers 204 and logs no IPs
app.post("/api/t", collectBody, collect);
const smallJson = express.json({ limit: "100kb" });
const photoJson = express.json({ limit: "4mb" }); // base64 photo uploads only
app.use((req, res, next) => (req.path.endsWith("/photo") ? photoJson : smallJson)(req, res, next));
app.use("/uploads", express.static(path.resolve("uploads"), { maxAge: "7d", index: false }));
// /api/t is skipped so visitors' IPs and the event volume stay out of the logs
app.use(morgan(config.isProd ? "combined" : "dev", { skip: (req) => req.originalUrl.split("?")[0] === "/api/t" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true, db: mongoose.connection.readyState === 1 });
});
/** Cloud Scheduler hits this every 5 minutes in production. */
app.post("/internal/jobs", async (req, res) => {
  const given = Buffer.from(req.get("x-jobs-secret") ?? "");
  const want = Buffer.from(config.jobsSecret ?? "");
  if (!config.jobsSecret || given.length !== want.length || !timingSafeEqual(given, want)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  await runJobs();
  res.json({ ok: true });
});
/* Per-IP limits. Generous, because many phones share one mobile-network IP in India. */
const MIN = 60_000;
const isWrite = (m: string) => m === "POST" || m === "PATCH" || m === "PUT" || m === "DELETE";
const writes = rateLimit({ windowMs: 10 * MIN, max: 300 });
app.use("/api", (req, res, next) => (isWrite(req.method) && req.path !== "/t" ? writes(req, res, next) : next()));
app.post("/api/auth/otp", rateLimit({ windowMs: 10 * MIN, max: 15, message: "Too many login codes from this network. Please wait a few minutes." }));
const authWrites = rateLimit({ windowMs: 10 * MIN, max: 40, message: "Too many login attempts from this network. Please wait a few minutes." });
app.use("/api/auth", (req, res, next) => (req.method === "POST" ? authWrites(req, res, next) : next()));
app.post("/api/waitlist", rateLimit({ windowMs: 60 * MIN, max: 10 }));
app.use("/api/auth", auth);
app.use("/api/merchant", merchant);
app.use("/api/play", play); // Phase 2: venues, slots, bookings, open games
app.use("/api/venue", venue); // Phase 2: venue-owner calendar & courts
app.use("/api/admin", admin); // listing approvals
app.use("/api/host", host); // Phase 3: tournaments, fixtures, scores, event stalls
app.use("/api", social); // notifications, points, creators, cities, uploads
app.use("/api", pub);
app.use((_req, res) => {
  res.status(404).json({ error: "Not found" });
});
app.use(errorHandler);

await mongoose.connect(config.mongoUri);
await mongoose.syncIndexes();
if (!config.onCloudRun) startJobs();
app.listen(config.port, () => console.log(`API ready on http://localhost:${config.port}`));
