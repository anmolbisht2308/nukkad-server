import mongoose, { Schema, type Types } from "mongoose";

/* First-party, cookie-less analytics (docs/launch/analytics.md). Not called "events": that collection
   already holds community events. Server events (src "api") are written by the routes that do the
   action; web events (src "web") come anonymously from the browser through POST /api/t. */
const analyticsEventSchema = new Schema(
  {
    at: { type: Date, default: () => new Date() },
    name: { type: String, required: true },
    src: { type: String, enum: ["api", "web"], required: true },
    city: { type: String, default: "bareilly" },
    // api events only
    user: { type: Schema.Types.ObjectId, ref: "User" }, // never sent by the browser
    bizId: { type: Schema.Types.ObjectId, ref: "Business" },
    // web events only
    sid: String, // random id per browser tab (sessionStorage), dies with the tab
    vid: String, // 16 hex chars: sha256(dailySalt|ip|userAgent); the salt is deleted after ~36 h
    path: String, // pathname only, ≤120 chars, never a query string
    first: Boolean, // true on the first page_view of a session
    ch: String, // channel of this session, first page_view only
    utm: { source: String, medium: String, campaign: String, content: String }, // first page_view only
    ref: String, // referrer hostname only, first page_view only
    lang: { type: String, enum: ["en", "hi"] },
    device: { type: String, enum: ["mobile", "tablet", "desktop"] },
    staff: Boolean, // owner/merchant/admin browsing: excluded from reports
    props: { type: Schema.Types.Mixed }, // small whitelisted extras per event
  },
  { versionKey: false, collection: "analytics_events" }
);
analyticsEventSchema.index({ name: 1, at: 1 });
analyticsEventSchema.index({ bizId: 1, name: 1, at: 1 }, { partialFilterExpression: { bizId: { $exists: true } } });
// web events expire after 120 days; api events are kept (tiny, and needed for history)
analyticsEventSchema.index({ at: 1 }, { expireAfterSeconds: 120 * 86_400, partialFilterExpression: { src: "web" } });
export const AnalyticsEvent = mongoose.model("AnalyticsEvent", analyticsEventSchema);

// Daily salt for vid. Deleting it makes old vids impossible to link back to an IP.
const saltSchema = new Schema(
  { _id: String /* IST date YYYY-MM-DD */, salt: String, expiresAt: { type: Date, index: { expires: 0 } } },
  { versionKey: false, collection: "analytics_salts" }
);
export const AnalyticsSalt = mongoose.model("AnalyticsSalt", saltSchema);

// Frozen weekly numbers, so week-on-week comparisons don't drift when data is cleaned up
const weeklyReportSchema = new Schema(
  { city: String, week: String /* Monday, IST, YYYY-MM-DD */, final: Boolean, generatedAt: Date, numbers: Schema.Types.Mixed },
  { versionKey: false, collection: "weekly_reports" }
);
weeklyReportSchema.index({ city: 1, week: 1 }, { unique: true });
export const WeeklyReport = mongoose.model("WeeklyReport", weeklyReportSchema);

/** Write a server event. Never throws, so analytics can't break a real action. Always await it before
    responding: Cloud Run throttles CPU after the response, so an un-awaited write can be lost. */
export const track = (name: string, f: { user?: Types.ObjectId | string | null; bizId?: Types.ObjectId | string | null; city?: string | null; props?: Record<string, unknown> } = {}) =>
  AnalyticsEvent.create({ name, src: "api", ...f, city: f.city ?? "bareilly" }).catch((e: Error) => console.error("[track]", name, e.message));
