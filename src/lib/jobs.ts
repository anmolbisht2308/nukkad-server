import { Business } from "../models/index.js";
import { SlotLock } from "../models/play.js";
import { weeklyDigest } from "./weekly.js";
import { notify } from "./notify.js";

/* Background jobs. Locally they run in-process every 5 minutes. On Cloud Run (which pauses idle
   instances) Cloud Scheduler calls POST /internal/jobs instead, guarded by JOBS_SECRET.
   Opening alerts: "opens tomorrow" reminder, then "open now" on the day (and flip status). */
export async function openingAlerts() {
  const now = new Date();
  const tomorrow = new Date(now.getTime() + 24 * 3_600_000);

  const remind = await Business.find({ "opening.status": "coming_soon", "opening.reminded": false, "opening.date": { $lte: tomorrow, $gt: now } }).select("+opening.notifyList");
  for (const b of remind) {
    await notify(b.opening?.notifyList ?? [], { type: "opening_day", emoji: b.emoji, title: `${b.name} opens tomorrow`, body: `${b.area} · be one of the first through the door`, link: `/b/${b.slug}` });
    b.set("opening.reminded", true);
    await b.save();
  }

  const open = await Business.find({ "opening.status": "coming_soon", "opening.date": { $lte: now } }).select("+opening.notifyList");
  for (const b of open) {
    await notify(b.opening?.notifyList ?? [], { type: "opening_day", emoji: "🎉", title: `${b.name} is open now!`, body: "Opening-day deals are live", link: `/b/${b.slug}` });
    b.set("opening.status", "open");
    b.set("opening.announced", true);
    await b.save();
  }
}

/** Slot locks made before they carried expiresAt (TTL) are cleared here once their date is 3+ days old. */
export async function cleanup() {
  const cutoff = new Date(Date.now() + 330 * 60_000 - 3 * 86_400_000).toISOString().slice(0, 10);
  await SlotLock.deleteMany({ expiresAt: { $exists: false }, date: { $lt: cutoff } });
}

/** Everything the 5-minute scheduler runs. */
export async function runJobs() {
  await openingAlerts();
  await cleanup();
  // Monday 09:00 IST digest and Wednesday finalise of last week's numbers (in-app, to admins).
  // Its own try: a slow or failing report must never stop the opening alerts above.
  await weeklyDigest().catch((e) => console.error("[jobs] weeklyDigest", e));
}

export function startJobs() {
  const run = () => runJobs().catch((e) => console.error("[jobs]", e));
  run();
  return setInterval(run, 5 * 60_000);
}
