// Password protection for hosted deployments.
// - Set BLOOM_PASSWORD to require a login. Sessions are signed, httpOnly cookies (30 days).
// - When running on a hosting platform (Render, Railway, Fly, or BLOOM_REQUIRE_PASSWORD=1)
//   without a password, the app refuses to serve anything but a setup notice — so a CRM that
//   can send texts is never left open on the internet.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import { DATA_DIR } from "./store.ts";

const COOKIE = "bloom_session";
const MAX_AGE_MS = 30 * 86_400_000;

export const hosted = Boolean(process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.FLY_APP_NAME || process.env.BLOOM_REQUIRE_PASSWORD);
const password = process.env.BLOOM_PASSWORD ?? "";
export const authEnabled = Boolean(password);

// Per-install secret so sessions can't be forged even if the password is guessed later; rotating the
// password invalidates every session because it is mixed into the key.
function serverSecret(): Buffer {
  const file = path.join(DATA_DIR, ".session-secret");
  try {
    return Buffer.from(fs.readFileSync(file, "utf8").trim(), "hex");
  } catch {
    const s = crypto.randomBytes(32);
    fs.writeFileSync(file, s.toString("hex"), { mode: 0o600 });
    return s;
  }
}
const key = authEnabled ? crypto.createHmac("sha256", serverSecret()).update(password).digest() : Buffer.alloc(0);

function sign(payload: string) {
  return crypto.createHmac("sha256", key).update(payload).digest("base64url");
}

function readCookie(req: Request, name: string): string {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return "";
}

function validSession(req: Request): boolean {
  const value = readCookie(req, COOKIE);
  const [exp, sig] = value.split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const expected = sign(exp);
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

function setSession(req: Request, res: Response) {
  const exp = String(Date.now() + MAX_AGE_MS);
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https";
  res.setHeader("Set-Cookie", `${COOKIE}=${exp}.${sign(exp)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_MS / 1000}${secure ? "; Secure" : ""}`);
}

// Simple brute-force protection: 10 failed attempts per IP per 15 minutes.
const attempts = new Map<string, { n: number; until: number }>();
function limited(ip: string): boolean {
  const a = attempts.get(ip);
  return Boolean(a && a.n >= 10 && a.until > Date.now());
}
function fail(ip: string) {
  const a = attempts.get(ip);
  if (!a || a.until < Date.now()) attempts.set(ip, { n: 1, until: Date.now() + 15 * 60_000 });
  else a.n++;
}

const PUBLIC = [/^\/login$/, /^\/api\/login$/, /^\/api\/health$/, /^\/api\/widget$/, /^\/api\/webhooks\//, /^\/favicon/];

export function authMiddleware(req: Request, res: Response, next: NextFunction) {
  if (PUBLIC.some((r) => r.test(req.path))) return next();
  if (hosted && !authEnabled) {
    res.status(503).type("html").send(page("Set a password to finish setup", `<p>Bloom AI is online but has no password yet, so it's locked to protect your contacts and messaging.</p><p>In your hosting dashboard, add an environment variable named <code>BLOOM_PASSWORD</code> with a strong password, then redeploy.</p>`));
    return;
  }
  if (!authEnabled || validSession(req)) return next();
  if (req.path.startsWith("/api/")) {
    res.status(401).json({ error: "Please log in", login: true });
    return;
  }
  res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
}

/** What a phone keyboard may have changed when the password was typed: curly quotes, long dashes,
 * non-breaking or trailing spaces. Case is left alone. */
export function normalizePassword(v: string): string {
  return v
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
    .replace(/\u2014/g, "--")
    .replace(/\u2013/g, "-")
    .trim();
}

export function mountAuthRoutes(app: import("express").Express) {
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  app.get("/login", (req, res) => {
    if (!authEnabled) return res.redirect("/");
    const next = typeof req.query.next === "string" && req.query.next.startsWith("/") && !req.query.next.startsWith("//") ? req.query.next : "/";
    res.type("html").send(
      page(
        "Welcome back",
        `<form id="f" autocomplete="on">
          <label for="pw">Password</label>
          <input id="pw" name="password" type="password" autocomplete="current-password" autocapitalize="none" autocorrect="off" spellcheck="false" autofocus required />
          <label style="display:flex;gap:8px;align-items:center;font-weight:400;margin-top:-4px"><input type="checkbox" id="show" style="width:auto;margin:0" /> Show password</label>
          <button type="submit">Log in</button>
          <p id="err" role="alert"></p>
        </form>
        <script>
          document.getElementById('show').addEventListener('change', (e) => { document.getElementById('pw').type = e.target.checked ? 'text' : 'password'; });
          document.getElementById('f').addEventListener('submit', async (e) => {
            e.preventDefault();
            const err = document.getElementById('err');
            err.textContent = '';
            const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: document.getElementById('pw').value }) });
            if (r.ok) location.href = ${JSON.stringify(next)};
            else err.textContent = (await r.json().catch(() => ({}))).error || 'Login failed';
          });
        </script>`,
      ),
    );
  });
  app.post("/api/login", (req, res) => {
    const ip = req.ip ?? "unknown";
    if (!authEnabled) return res.json({ ok: true });
    if (limited(ip)) return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
    // Compare hashes of the normalized text, so length isn't leaked and phone keyboards' "smart"
    // characters or a stray space don't lock the owner out. Letter case still matters.
    const digest = (v: string) => crypto.createHash("sha256").update(normalizePassword(v)).digest();
    const ok = crypto.timingSafeEqual(digest(String(req.body?.password ?? "")), digest(password));
    if (!ok) {
      fail(ip);
      return res.status(401).json({ error: "Wrong password. Capital letters count: if you set it on a phone, the first letter may have been capitalized automatically. Tick “Show password” to check what you typed." });
    }
    attempts.delete(ip);
    setSession(req, res);
    res.json({ ok: true });
  });
  app.post("/api/logout", (_req, res) => {
    res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    res.json({ ok: true });
  });
}

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bloom AI — ${title}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #f7f9fa; color: #1f3038; }
  .card { width: min(380px, 100%); background: #fff; border: 1px solid #e1e7ea; border-radius: 12px; padding: 32px; }
  .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 28px; font-weight: 600; font-size: 17px; letter-spacing: -0.02em; }
  .mark { width: 32px; height: 32px; border-radius: 8px; background: #e3f1f2; color: #0d7480; display: grid; place-items: center; }
  h1 { font-weight: 500; font-size: 24px; letter-spacing: -0.03em; margin: 0 0 16px; }
  label { display: block; font-size: 14px; font-weight: 500; color: #4f5f67; margin-bottom: 6px; }
  input { width: 100%; height: 44px; border-radius: 8px; border: 1px solid #cfd8dc; background: #fff; color: inherit; padding: 0 12px; font-size: 16px; outline: none; }
  input:focus { border-color: #0d7480; box-shadow: 0 0 0 3px #e3f1f2; }
  button { margin-top: 16px; width: 100%; height: 44px; border: 0; border-radius: 8px; background: #0d7480; color: #fff; font-weight: 500; font-size: 15px; cursor: pointer; }
  button:hover { background: #0a5f69; }
  button:active { transform: translateY(1px); }
  #err { color: #b53a2f; min-height: 20px; margin: 10px 0 0; font-size: 14px; }
  code { background: #eef2f4; padding: 1px 5px; border-radius: 4px; }
  p { color: #4f5f67; }
</style></head><body><main class="card">
<div class="brand"><span class="mark"><svg width="20" height="20" viewBox="0 0 32 32" aria-hidden="true">${[0, 72, 144, 216, 288].map((r) => `<ellipse cx="16" cy="9.5" rx="4.6" ry="7.2" fill="currentColor" transform="rotate(${r} 16 16)"/>`).join("")}</svg></span>Bloom AI</div>
<h1>${title}</h1>${body}</main></body></html>`;
}
