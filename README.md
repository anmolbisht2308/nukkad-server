# Nukkad — server

REST API for **Nukkad**, a hyperlocal city app for Tier 2/3 cities (starting with Bareilly).

Frontend: [nukkad-frontend](https://github.com/anmolbisht2308/nukkad-frontend).

**Stack:** Node.js, Express 5, MongoDB (Mongoose), Zod validation, JWT phone-OTP auth, TypeScript.

## Run locally

Needs MongoDB running on `127.0.0.1:27017` (e.g. `mongod --dbpath ./.data/db`).

```bash
npm install
cp .env.example .env
npm run seed      # demo Bareilly data (WIPES the database)
npm run dev       # http://localhost:4000
```

Dev mode: OTPs are returned in the API response (no SMS) and payments are simulated (no Razorpay keys).
Demo logins: merchant `9999999999` · organiser `9888888888` · admin `9000000001` · creator `9820000001`. Business and staff accounts also need a PIN after the code; the seed gives them `2580`.

## API

| Mount | What |
|---|---|
| `/api/auth` | Phone OTP request / verify (+ PIN for business and staff accounts), set PIN, `me` |
| `/api` (public) | City feed, stats, businesses, list your business (`POST /businesses`, waits for approval), verified-visit reviews, follow / notify, deal claims, events, RSVP, sitemap data, waitlist |
| `/api/merchant` | Business management, edit listing, go live, deals, redeem codes, stats, cover photo upload, review replies |
| `/api/admin` | Approve or send back self-listed businesses, remove abusive reviews |
| `/api/play` | Venues, courts, slot availability, bookings (unique slot lock prevents double booking), split payments, open games |
| `/api/venue` | Venue owner calendar: walk-ins, blocks, played / no-show, revenue, pricing |
| `/api/host` | Tournaments (knockout + league), fixtures, scores, event stall grids |
| `/api` (social) | Cities, notifications, points & leaderboard, creators, campaigns |

Background jobs (every 5 min): opening-tomorrow reminders and flipping openings to "open now". Locally they run in-process; on Cloud Run, Cloud Scheduler calls `POST /internal/jobs` (guarded by `JOBS_SECRET`).

## Deploy to Google Cloud Run

Needs: a GCP project with billing (free trial is fine), the `gcloud` CLI logged in, and a MongoDB Atlas connection string (Network Access must allow `0.0.0.0/0`, since Cloud Run has no fixed IP).

```bash
PROJECT_ID=your-project-id MONGO_URI='mongodb+srv://user:pass@cluster.mongodb.net/nukkad' ./deploy/gcp.sh
```

It enables the APIs, creates a runtime service account, stores `MONGO_URI` / `JWT_SECRET` / `JOBS_SECRET` in Secret Manager, creates a public photo bucket, builds this Dockerfile with Cloud Build, deploys to Cloud Run in Mumbai (`asia-south1`), and schedules the jobs. Re-run it to redeploy. Once the frontend is live, re-run with `WEB_ORIGIN=https://your-frontend-url` so the browser may call the API.

After the December 2026 release (PINs), run once against production so existing business/staff accounts get a PIN (written to the git-ignored `deploy/staff-pins.local`) and ratings are recomputed from real reviews:

```bash
set -a; . deploy/.env.deploy; set +a; npx tsx src/scripts/secure-staff.ts
```

To load demo data into Atlas: `MONGO_URI='mongodb+srv://…' npx tsx src/seed.ts` (wipes that database).

## Production — still needed

- **Google sign-in (free):** create an OAuth 2.0 "Web application" client in Google Cloud Console (APIs & Services → Credentials) with the web origin as an authorised JavaScript origin, then deploy with `GOOGLE_CLIENT_ID=<client id>`. Unset = `POST /api/auth/google` answers 503.
- **SMS OTP:** `OTP_DEV_MODE=false` + `MSG91_AUTH_KEY` / `MSG91_TEMPLATE_ID` (`src/lib/sms.ts`, untested against MSG91).
- **Payments:** `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` (`src/lib/payments.ts`, untested against Razorpay). Refunds are only flagged (`refund_due`); venue payouts not built.
- **Push / WhatsApp** delivery of notifications (in-app only; hook in `src/lib/notify.ts`).
- **Photos:** stored in Cloud Storage when `GCS_BUCKET` is set (the deploy script does this), `uploads/` locally.
- **`OTP_DEV_MODE` is off in production unless it is exactly `true`** (the deploy passes `false` unless you set it). With it on, login codes are shown on screen and anyone can log in as any number: private demos only. `GET /api/auth/config` tells the web app which login methods are on.

```bash
npm run build && npm start
```
