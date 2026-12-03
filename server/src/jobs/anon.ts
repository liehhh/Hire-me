import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// Anonymous identity: a random opaque token in an HttpOnly cookie. Only its
// SHA-256 digest is stored, so a database leak does not yield usable cookies.

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_AGE_SECONDS = 400 * 24 * 60 * 60; // the longest lifetime browsers honour

export interface CookieOptions {
  /** Production (HTTPS): true. Plain-http local development: false. */
  secure: boolean;
  /**
   * "None" is required when the page (Amplify) and the API (Lambda URL) are different sites; it also
   * requires `secure`. Use "Lax" when both are served from one site (custom domain or a same-origin proxy).
   */
  sameSite: "None" | "Lax" | "Strict";
}

export const cookieName = (o: CookieOptions) => (o.secure ? "__Host-iai_anon" : "iai_anon");

export const newToken = () => randomBytes(32).toString("base64url");
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Reads the anonymous token from a Function URL event (payload v2: `cookies` array; `cookie` header as a fallback). */
export function readToken(
  event: { cookies?: string[]; headers?: Record<string, string | undefined> },
  options: CookieOptions
): string | undefined {
  const pairs = event.cookies ?? (event.headers?.cookie ? event.headers.cookie.split(";") : []);
  const name = cookieName(options);
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq < 0 || pair.slice(0, eq).trim() !== name) continue;
    const value = pair.slice(eq + 1).trim();
    return TOKEN_PATTERN.test(value) ? value : undefined;
  }
  return undefined;
}

export function buildCookie(token: string, options: CookieOptions): string {
  const parts = [`${cookieName(options)}=${token}`, `Max-Age=${MAX_AGE_SECONDS}`, "Path=/", "HttpOnly", `SameSite=${options.sameSite}`];
  if (options.secure) parts.push("Secure");
  // Chrome keeps partitioned cookies even when it blocks third-party cookies.
  if (options.sameSite === "None") parts.push("Partitioned");
  return parts.join("; ");
}
