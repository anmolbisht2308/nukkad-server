const required = (k: string, fallback?: string) => {
  const v = process.env[k] ?? fallback;
  if (v === undefined) throw new Error(`Missing env var ${k}`);
  return v;
};

const isProd = process.env.NODE_ENV === "production";

export const config = {
  port: Number(process.env.PORT ?? 4000),
  mongoUri: required("MONGO_URI", "mongodb://127.0.0.1:27017/nukkad"),
  jwtSecret: required("JWT_SECRET", "dev-secret"),
  webOrigin: (process.env.WEB_ORIGIN ?? "http://localhost:3200").split(","),
  /** Login codes shown on screen instead of sent by SMS. Off in production unless OTP_DEV_MODE is exactly "true". */
  otpDevMode: isProd ? process.env.OTP_DEV_MODE === "true" : process.env.OTP_DEV_MODE !== "false",
  /** Real SMS login codes (MSG91) are set up. */
  smsReady: !!(process.env.MSG91_AUTH_KEY && process.env.MSG91_TEMPLATE_ID),
  /** Google Identity Services OAuth client ID. Unset = "Continue with Google" is off. */
  googleClientId: process.env.GOOGLE_CLIENT_ID?.trim() || undefined,
  isProd,
  /** Per-IP rate limits: on in production, off locally; RATE_LIMIT=on|off overrides. */
  rateLimit: process.env.RATE_LIMIT ? process.env.RATE_LIMIT !== "off" : isProd,
  /** Cloud Run sets K_SERVICE; there the scheduler drives jobs instead of setInterval. */
  onCloudRun: !!process.env.K_SERVICE,
  jobsSecret: process.env.JOBS_SECRET,
};

if (config.isProd && config.jwtSecret === "dev-secret") throw new Error("Set JWT_SECRET in production");
