/* "Continue with Google": verify a Google Identity Services ID token on our side, for free.
   Google's public signing keys (JWKS) are fetched and cached by jose; no paid service, no SDK. */
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { config } from "../config.js";
import { HttpError } from "./http.js";

const GOOGLE_ISSUERS = ["accounts.google.com", "https://accounts.google.com"];
const jwks = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"), { timeoutDuration: 5000 });

export type GoogleIdentity = { sub: string; email: string; name?: string };

export async function verifyGoogleCredential(credential: string): Promise<GoogleIdentity> {
  if (!config.googleClientId) throw new HttpError(503, "Google sign-in isn't set up yet.", "google_off");
  let payload;
  try {
    // checks the signature, alg, iss, aud == our client ID, and exp/iat (with 30 s of clock slack)
    ({ payload } = await jwtVerify(credential, jwks, {
      issuer: GOOGLE_ISSUERS,
      audience: config.googleClientId,
      algorithms: ["RS256"],
      clockTolerance: 30,
      requiredClaims: ["sub", "exp", "iat"],
    }));
  } catch (e) {
    // couldn't fetch Google's keys: our side or theirs, not the user's fault
    if (e instanceof errors.JWKSTimeout || !(e instanceof errors.JOSEError)) throw new HttpError(503, "Couldn't reach Google. Please try again.", "google_unreachable");
    throw new HttpError(401, "Google sign-in didn't work. Please try again.", "google_invalid");
  }
  const { sub, email, email_verified: verified, name } = payload as { sub?: unknown; email?: unknown; email_verified?: unknown; name?: unknown };
  if (typeof sub !== "string" || !sub) throw new HttpError(401, "Google sign-in didn't work. Please try again.", "google_invalid");
  if (typeof email !== "string" || !(verified === true || verified === "true"))
    throw new HttpError(401, "Your Google account's email isn't verified yet.", "google_unverified");
  return { sub, email: email.toLowerCase(), name: typeof name === "string" && name.trim() ? name.trim().slice(0, 60) : undefined };
}
