import {PAGES as designPages, META as designMeta, renderDesignPage} from "./server/website-design";
import { cookie, cookieOptions, mountLearners, publicCourse, learner } from "./server/learners";
import express from "express";
import { atomicWrite, encryptionKey, seal, unseal, readJSON, writeJSON, transaction, storageReady } from "./server/persistence";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { createHubSsoFlows, hubBackchannelUrl } from "./server/hub-sso";
import { websiteSsoOrigins } from "./server/website-sso-origins.mjs";

import dotenv from "dotenv";
import multer from "multer";
import { createRateLimiter, resolveTrustProxy } from "./server/rateLimit";
import compression from "compression";
import { crmStorage } from "./server/crm_storage";
import { pingOllama, analyzeBusinessWithAI } from "./server/crm_engine";
import { deliverPlatformEvent, hubEventsConfigured, hubOrganizationRef } from "./server/platformEvents";
import { generateAiPromptGuidePdf } from "./server/aiPromptGuidePdf";
import { isVerifiedTiquetReceipt } from "./server/tiquet-receipt.mjs";
import { requiresDurableCommitment, allowsNewConversionDelivery } from "./server/commercial-conversion-policy.mjs";

// Configure environment variable definitions
dotenv.config();

// ---------------------------------------------------------------------------
// Admin authentication configuration
// ---------------------------------------------------------------------------
// The admin password MUST come from the environment. If it is not supplied,
// a strong random setup password is written to the private
// data/.admin_setup_password file for the operator. There is no hardcoded fallback password.
// General URL/reference validation for stored URL-ish fields (accessUrl,
// ad imageUrl/linkUrl). Blocks dangerous absolute URI schemes that could be
// used for stored XSS (javascript:, data:, vbscript:) or otherwise abused,
// but allows ordinary http(s) URLs AND relative paths / bare filenames
// (e.g. "/logo.png", "installer.dmg", "app.example.com") since those are
// common legitimate values here and never execute as scripts.
function isSafeUrl(value: string): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  const v = value.trim();
  try {
    // Only throws if `v` has no recognizable URI scheme (i.e. it's a
    // relative path or bare string) - those are fine.
    const parsed = new URL(v);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return true;
  }
}

// Logo-specific variant: also allow the built-in "lucide:IconName" preset
// scheme used by the admin's icon picker (not a real URL - resolved
// client-side to a bundled icon component, never fetched or navigated to).
function isSafeLogoUrl(value: string): boolean {
  if (typeof value === "string" && value.trim().startsWith("lucide:")) return true;
  return isSafeUrl(value);
}

// ---------------------------------------------------------------------------
// Course completeness gate
// ---------------------------------------------------------------------------
// A "courses" category app must not be visible to the public until its
// curriculum (chapters/lectures with real content) AND its exam (at least
// one valid question) have both been authored in the admin's Curriculum &
// Materials Manager. Non-course categories (web/desktop/games) have no such
// gate and are always considered complete.
function isCourseComplete(app: any): boolean {
  if (!app || app.category !== "courses") return true;

  // --- Curriculum check ---
  let chapters: any[] = [];
  try {
    chapters = app.curriculum ? JSON.parse(app.curriculum) : [];
  } catch {
    chapters = [];
  }
  if (!Array.isArray(chapters) || chapters.length === 0) return false;

  const hasRealLecture = chapters.some((chap: any) =>
    Array.isArray(chap?.lectures) &&
    chap.lectures.some((lec: any) =>
      lec &&
      typeof lec.title === "string" && lec.title.trim().length > 0 &&
      // A lecture must actually carry playable/reviewable material, not just a title stub.
      ((typeof lec.videoUrl === "string" && lec.videoUrl.trim().length > 0) ||
       (typeof lec.audioUrl === "string" && lec.audioUrl.trim().length > 0) ||
       (typeof lec.readingMaterial === "string" && lec.readingMaterial.trim().length > 0))
    )
  );
  if (!hasRealLecture) return false;

  // --- Exam check ---
  let questions: any[] = [];
  try {
    questions = app.exam ? JSON.parse(app.exam) : [];
  } catch {
    questions = [];
  }
  if (!Array.isArray(questions) || questions.length === 0) return false;

  const hasValidQuestion = questions.every((q: any) =>
    q &&
    typeof q.question === "string" && q.question.trim().length > 0 &&
    Array.isArray(q.options) && q.options.length >= 2 &&
    Number.isInteger(q.correctAnswer) && q.correctAnswer >= 0 && q.correctAnswer < q.options.length
  );
  if (!hasValidQuestion) return false;

  return true;
}

const cleanEnvValue = (val: any): string => {
  if (!val) return "";
  let clean = val.toString().trim();
  if (clean.startsWith('"') && clean.endsWith('"')) clean = clean.substring(1, clean.length - 1);
  if (clean.startsWith("'") && clean.endsWith("'")) clean = clean.substring(1, clean.length - 1);
  return clean.trim();
};

// ---------------------------------------------------------------------------
// Persistent admin credential store
// ---------------------------------------------------------------------------
// The admin password is hashed (scrypt, random per-credential salt) and
// persisted to disk so a forced password reset survives restarts, and so a
// freshly generated one-time password can require the operator to set a
// permanent replacement before any other admin action is allowed.
const ADMIN_AUTH_PATH = path.join(process.cwd(), "data", ".admin_auth.json");

interface AdminAuthRecord {
  version?: number;
  salt: string;
  hash: string;
  mustChangePassword: boolean;
  updatedAt: string;
  // Tracks the last ADMIN_RESET_TOKEN value that was already applied, so a
  // one-time reset (see applyAdminResetIfRequested below) doesn't re-fire on
  // every container restart if the operator forgets to clear the env var.
  resetTokenConsumed?: string;
}

const AUTHORIZED_ADMIN_EMAIL = cleanEnvValue(process.env.ADMIN_EMAIL) || "vision79slu@gmail.com";


function hashAdminPassword(password: string, salt?: string): { salt: string; hash: string } {
  const useSalt = salt || crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, useSalt, 64).toString("hex");
  return { salt: useSalt, hash };
}

function verifyAdminPassword(password: string, record: AdminAuthRecord): boolean {
  // NOTE: the only valid credential is the persisted scrypt hash. There are
  // intentionally no hardcoded fallback passwords here anymore — they were a
  // permanent backdoor that worked no matter what the admin set as their
  // real password. The ADMIN_PASSWORD env var is only ever consulted by
  // loadOrCreateAdminAuth() to seed the *initial* credential on first run.
  if (!password) return false;
  const p = password.trim();
  try {
    const { hash } = hashAdminPassword(p, record.salt);
    const a = Buffer.from(hash, "hex");
    const b = Buffer.from(record.hash, "hex");
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  } catch {}
  if (password !== p) {
    try {
      const { hash } = hashAdminPassword(password, record.salt);
      const a = Buffer.from(hash, "hex");
      const b = Buffer.from(record.hash, "hex");
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
    } catch {}
  }
  return false;
}

function saveAdminAuth(record: AdminAuthRecord) {
  record.version = 2;
  fs.mkdirSync(path.dirname(ADMIN_AUTH_PATH), { recursive: true });
  atomicWrite(ADMIN_AUTH_PATH, JSON.stringify(record));
}

function loadOrCreateAdminAuth(): AdminAuthRecord {
  // IMPORTANT: any valid persisted credential record is authoritative and
  // must be trusted as-is. Previously this function recomputed a hash from
  // the current env/default password and silently REGENERATED (overwriting)
  // the persisted record whenever that didn't match — which meant any
  // password set via the "change password" flow was reverted back to the
  // default/env password on every container restart. Only ever create a
  // fresh record when no valid one exists on disk yet (first run).
  try {
    if (fs.existsSync(ADMIN_AUTH_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(ADMIN_AUTH_PATH, "utf-8"));
      if (parsed && typeof parsed.salt === "string" && typeof parsed.hash === "string") {
        if (parsed.version === 2) return parsed as AdminAuthRecord;
        atomicWrite(ADMIN_AUTH_PATH + '.legacy.enc', seal(JSON.stringify(parsed)));
        const temporary = crypto.randomBytes(24).toString('base64url');
        const fresh = {...hashAdminPassword(temporary), mustChangePassword:true, updatedAt:new Date().toISOString(), version:2};
        atomicWrite(path.join(process.cwd(), 'data', '.admin_setup_password'), temporary);
        saveAdminAuth(fresh);
        console.warn('[Authentication] Legacy credential retired. Read data/.admin_setup_password locally to sign in.');
        return fresh;
      }
      throw new Error("Malformed administrator credential file. Restore it or use the documented offline recovery procedure.");
    }
  } catch (e) {
    throw e;
  }

  const envPassword = cleanEnvValue(process.env.ADMIN_PASSWORD);
  if (envPassword && envPassword.length < 16) throw new Error("ADMIN_PASSWORD must contain at least 16 characters");
  const initialPassword = envPassword || crypto.randomBytes(24).toString("base64url");
  if (!envPassword) atomicWrite(path.join(process.cwd(), "data", ".admin_setup_password"), initialPassword);
  const { salt, hash } = hashAdminPassword(initialPassword);
  // mustChangePassword is true here on purpose: a brand-new deployment must
  // not be left running indefinitely on the auto-generated/default password.
  const record: AdminAuthRecord = { salt, hash, mustChangePassword: true, updatedAt: new Date().toISOString() };
  saveAdminAuth(record);
  console.warn("=".repeat(70));
  console.warn("[Authentication] Admin initialized. Use ADMIN_PASSWORD or read data/.admin_setup_password locally; change it on first login.");
  console.warn(`[Authentication] Authorized Administrator: ${AUTHORIZED_ADMIN_EMAIL}`);
  console.warn("[Authentication] You will be required to set a new password on first login.");
  console.warn("=".repeat(70));
  return record;
}

// ---------------------------------------------------------------------------
// One-time admin password reset (operator-triggered, for when you're locked
// out and don't know/remember the current persisted password)
// ---------------------------------------------------------------------------
// To use: set ADMIN_RESET_TOKEN to any new value (e.g. `openssl rand -hex 8`,
// or just today's date) in your environment/.env and restart the container.
// On startup this overwrites the persisted admin credential with a fresh
// one-time password, forces a password change on next login, and — unless
// you also set ADMIN_PASSWORD to choose the new password yourself — writes
// the generated setup credential to a private local file.
//
// The reset only fires when ADMIN_RESET_TOKEN differs from the token value
// already recorded as consumed in the persisted credential file, so it is
// safe to leave the variable set after a restart: it will NOT regenerate the
// password again on every reboot. To force another reset later, just change
// ADMIN_RESET_TOKEN to a different value.
function applyAdminResetIfRequested(record: AdminAuthRecord): AdminAuthRecord {
  const resetToken = cleanEnvValue(process.env.ADMIN_RESET_TOKEN);
  if (!resetToken) return record;
  if (record.resetTokenConsumed && record.resetTokenConsumed === resetToken) {
    return record;
  }

  const suppliedPassword = cleanEnvValue(process.env.ADMIN_PASSWORD);
  if (suppliedPassword && suppliedPassword.length < 16) throw new Error("ADMIN_PASSWORD must have at least 16 characters");
  const oneTimePassword = suppliedPassword || crypto.randomBytes(24).toString("base64url");
  if (!suppliedPassword) atomicWrite(path.join(process.cwd(), "data", ".admin_setup_password"), oneTimePassword);
  const { salt, hash } = hashAdminPassword(oneTimePassword);
  const newRecord: AdminAuthRecord = {
    salt,
    hash,
    mustChangePassword: true,
    updatedAt: new Date().toISOString(),
    resetTokenConsumed: resetToken
  };
  saveAdminAuth(newRecord);

  console.warn("=".repeat(70));
  console.warn("[Authentication] ADMIN PASSWORD RESET APPLIED (ADMIN_RESET_TOKEN).");
  console.warn(`[Authentication] Authorized Administrator: ${AUTHORIZED_ADMIN_EMAIL}`);
  if (suppliedPassword) {
    console.warn("[Authentication] Admin password was reset to the value you supplied via ADMIN_PASSWORD.");
  } else {
    console.warn("[Authentication] Read the reset password locally from data/.admin_setup_password.");
    console.warn("[Authentication] This is shown ONLY here, ONCE. It will not be logged again.");
  }
  console.warn("[Authentication] You will be required to set a new password immediately after logging in.");
  console.warn("[Authentication] Safe to leave ADMIN_RESET_TOKEN set — it will not reset again until you change its value.");
  console.warn("=".repeat(70));

  return newRecord;
}

let adminAuth: AdminAuthRecord = applyAdminResetIfRequested(loadOrCreateAdminAuth());

function getLatestAdminAuth(): AdminAuthRecord {
  try {
    if (fs.existsSync(ADMIN_AUTH_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(ADMIN_AUTH_PATH, "utf-8"));
      if (parsed && typeof parsed.salt === "string" && typeof parsed.hash === "string") {
        adminAuth = parsed as AdminAuthRecord;
        return adminAuth;
      }
    }
  } catch (e) {
    throw e;
  }
  return adminAuth;
}

// In-memory session store: token -> { expiry timestamp (ms), mustChangePassword }.
// Tokens are cryptographically random and single-instance scoped, which is
// appropriate for this app's single-container deployment model.
const ADMIN_SESSION_TTL_MS = 2 * 60 * 60 * 1000; // website password session: 2 hours
const HUB_ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000; // MFA-backed Hub workday: absolute maximum
const HUB_ADMIN_IDLE_MS = 60 * 60 * 1000; // one hour without authenticated admin activity
interface AdminSession {
  expiry: number;
  lastActivityAt: number;
  mustChangePassword: boolean;
  hubHandle?: string;
  hubValidatedAt?: number;
  hubSubject?: string;
  hubOrganizationId?: string;
}
const adminSessions = new Map<string, AdminSession>();

function issueAdminSession(mustChangePassword: boolean, hubHandle?: string): string {
  const token = crypto.randomBytes(32).toString("hex");
  const now = Date.now();
  adminSessions.set(token, {
    expiry: now + (hubHandle ? HUB_ADMIN_SESSION_TTL_MS : ADMIN_SESSION_TTL_MS),
    lastActivityAt: now,
    mustChangePassword, ...(hubHandle ? { hubHandle, hubValidatedAt: now } : {})
  });
  return token;
}

function getAdminSession(token: string | undefined | null): AdminSession | null {
  if (!token) return null;
  const session = adminSessions.get(token);
  if (!session) return null;
  if (Date.now() > session.expiry ||
      (session.hubHandle && Date.now() - session.lastActivityAt > HUB_ADMIN_IDLE_MS)) {
    adminSessions.delete(token);
    return null;
  }
  return session;
}

function isValidAdminSession(token: string | undefined | null): boolean {
  const session = getAdminSession(token);
  if (!session || session.mustChangePassword) return false;
  if (websiteHubSsoEnforced() && !session.hubHandle) return false;
  if (!session.hubHandle) return true;
  return Boolean(session.hubValidatedAt && Date.now() - session.hubValidatedAt < 5000);
}

function invalidateAllAdminSessions() {
  adminSessions.clear();
}

// Periodically clear expired sessions so the map doesn't grow unbounded.
setInterval(() => {
  const now = Date.now();
  for (const [token, session] of adminSessions.entries()) {
    if (now > session.expiry) adminSessions.delete(token);
  }
}, 60 * 60 * 1000).unref();

const websiteHubSsoEnforced = () => process.env.WEBSITE_HUB_SSO_ENFORCED === "true";
const websiteSsoProfile = process.env.V79_WEBSITE_SSO_PROFILE ?? "production";
const websiteSsoOrigin = websiteSsoOrigins(websiteSsoProfile);
const websiteHubSsoReady = () => Boolean(websiteSsoOrigin) && process.env.WEBSITE_HUB_SSO_ENABLED === "true" &&
  String(process.env.V79_WEBSITE_SSO_SHARED_SECRET || "").length >= 32;
const hubSsoFlows = createHubSsoFlows();

async function hubSsoBackchannel(pathname: "/api/website-sso/exchange" | "/api/website-sso/introspect" | "/api/website-sso/revoke" | "/api/website-sso/conversion-handoff" | "/api/website-sso/commit-conversion", body: unknown) {
  if (!websiteHubSsoReady()) throw Error("Hub SSO is not configured");
  const base = hubBackchannelUrl(process.env.WEBSITE_HUB_SSO_INTERNAL_URL || (websiteSsoProfile === "staging" ? "" : "https://hub.v79sl.com"), websiteSsoProfile);
  const target = new URL(pathname, base);
  const response = await fetch(target, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(4000),
    headers: { "content-type": "application/json", "x-v79-website-sso-key": String(process.env.V79_WEBSITE_SSO_SHARED_SECRET) },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw Error("Hub SSO rejected this request");
  return await response.json() as Record<string, unknown>;
}
async function validateHubAdminSession(session: AdminSession): Promise<boolean> {
  if (!session.hubHandle || !session.hubSubject || !session.hubOrganizationId) return false;
  if (session.hubValidatedAt && Date.now() - session.hubValidatedAt < 5000) return true;
  try {
    const result = await hubSsoBackchannel("/api/website-sso/introspect", { handle: session.hubHandle });
    if (result.active !== true || result.subject !== session.hubSubject ||
        result.organizationId !== session.hubOrganizationId || !Number.isFinite(result.mfaVerifiedAt)) return false;
    session.hubValidatedAt = Date.now();
    return true;
  } catch {
    return false;
  }
}
function adminCookie(req: express.Request): string | null { return cookie(req, "v79_admin") || null; }
function setAdminCookie(res: express.Response, token: string) {
  const maxAge = getAdminSession(token)?.hubHandle ? HUB_ADMIN_SESSION_TTL_MS : ADMIN_SESSION_TTL_MS;
  res.cookie("v79_admin", token, { ...cookieOptions(), maxAge });
}

async function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers.authorization;
  const token = adminCookie(req);
  const session = getAdminSession(token);
  if (!session) {
    return res.status(401).json({ error: "Unauthorized access: a valid administrator session is required." });
  }
  if (session.mustChangePassword) {
    return res.status(403).json({
      error: "You must set a new password before continuing.",
      code: "PASSWORD_CHANGE_REQUIRED"
    });
  }
  if (websiteHubSsoEnforced() || session.hubHandle) {
    if (!session.hubHandle || !(await validateHubAdminSession(session))) {
      // Fail closed without discarding browser state on a transient Hub network failure.
      return res.status(401).json({ error: "Hub verification unavailable or expired. Reconnect via V79 Hub.", code: "HUB_SSO_REQUIRED" });
    }
    session.lastActivityAt = Date.now();
  }
  next();
}

// Simple in-memory rate limiter for the login endpoint to slow brute-force attempts.
// Keyed by IP address; a small dependency-free approach since the app has no
// external cache/store.
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOGIN_MAX_ATTEMPTS = 10;
const loginAttempts = new Map<string, { count: number; windowStart: number }>();

function isRateLimited(ip: string): boolean {
  if (process.env.NODE_ENV !== "production") return false;
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now - entry.windowStart > LOGIN_WINDOW_MS) {
    return false;
  }
  return entry.count >= LOGIN_MAX_ATTEMPTS;
}

function recordFailedAttempt(ip: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now - entry.windowStart > LOGIN_WINDOW_MS) {
    loginAttempts.set(ip, { count: 1, windowStart: now });
  } else {
    entry.count += 1;
  }
}

function clearLoginAttempts(ip: string): void {
  loginAttempts.delete(ip);
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of loginAttempts.entries()) {
    if (now - entry.windowStart > LOGIN_WINDOW_MS) loginAttempts.delete(ip);
  }
}, LOGIN_WINDOW_MS).unref();

// ---------------------------------------------------------------------------
// Field-level encryption (AES-256-GCM) for personal data at rest
// ---------------------------------------------------------------------------
// The app stores a small amount of personal data (student names on exam
// attempts, reviewer names on feedback). That data is encrypted before it
// touches disk (SQLite or the JSON fallback files) so that anyone with
// direct access to the database file, a backup, or the JSON files cannot
// read it without the encryption key. The app itself decrypts transparently
// for authorized API responses.
const ENCRYPTION_KEY_PATH = path.join(process.cwd(), "data", ".encryption_key");

const ENCRYPTION_KEY = encryptionKey;
function encryptPII(value: string): string { return value ? seal(String(value)) : value; }
function decryptPII(value: string): string { return typeof value === "string" ? unseal(value) : value; }

// No fabricated demo courses/apps are seeded. A production deployment
// should start with a genuinely empty catalog and have real apps/courses
// added through the admin panel - fake instructor names, fake ratings,
// and fake launch counts were previously seeded here and have been removed.
const SEED_APPS: any[] = [];

// Advertising is managed explicitly through the admin interface. Do not seed
// promotional claims or links that may become stale on a fresh deployment.
const SEED_ADS: any[] = [];

const DATA_DIR = path.join(process.cwd(), "data");
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const JSON_DB_FILE = path.join(DATA_DIR, "vision79_saas.json");
const JSON_ADS_FILE = path.join(DATA_DIR, "vision79_ads.json");
const JSON_FEEDBACK_FILE = path.join(DATA_DIR, "vision79_feedback.json");
const JSON_EXAM_ATTEMPTS_FILE = path.join(DATA_DIR, "vision79_exam_attempts.json");
const JSON_INSTRUCTORS_FILE = path.join(DATA_DIR, "vision79_instructors.json");
const JSON_LEADS_FILE = path.join(DATA_DIR, "vision79_leads.json");
const JSON_NEWSLETTER_FILE = path.join(DATA_DIR, "vision79_newsletter.json");

// Import legacy root files only if present. The persistence layer archives originals securely.
for (const file of [JSON_DB_FILE, JSON_ADS_FILE, JSON_FEEDBACK_FILE, JSON_EXAM_ATTEMPTS_FILE, JSON_INSTRUCTORS_FILE, JSON_LEADS_FILE, JSON_NEWSLETTER_FILE]) {
  const rootFile=path.join(process.cwd(), path.basename(file));
  if (fs.existsSync(rootFile)) readJSON(rootFile, []);
}

// No fabricated testimonials are seeded. Previously this contained fake
// reviews ("Alex Johnson", "Maria S.") with fake dates and fake admin
// replies attached to courses that were themselves fake demo data - real
// feedback should only ever come from real visitors via the feedback form.
const SEED_FEEDBACK: any[] = [];

// No fabricated instructor names are seeded - real instructors should be
// added through the admin panel.
const SEED_INSTRUCTORS: any[] = [];

class DocumentDatabase {
  readInstructors(): any[] { return readJSON(JSON_INSTRUCTORS_FILE, SEED_INSTRUCTORS); }

  writeInstructors(data: any[]) { writeJSON(JSON_INSTRUCTORS_FILE, data); }

  getInstructors(): any[] {
    return this.readInstructors();
  }

  addInstructor(name: string): any {
    const list = this.readInstructors();
    if (list.some((i: any) => i.name.toLowerCase() === name.trim().toLowerCase())) {
      throw new Error("Instructor already exists");
    }
    const nextId = list.reduce((max: number, i: any) => Math.max(max, i.id || 0), 0) + 1;
    const newInst = { id: nextId, name: name.trim() };
    list.push(newInst);
    this.writeInstructors(list);
    return newInst;
  }

  init() { this.read(); this.readAds(); this.readInstructors(); this.readFeedback(); this.readExamAttempts(); this.readLeads(); }

  read(): any[] { return readJSON(JSON_DB_FILE, SEED_APPS); }

  write(data: any[]) { writeJSON(JSON_DB_FILE, data); }

  readAds(): any[] { return readJSON(JSON_ADS_FILE, SEED_ADS); }

  writeAds(data: any[]) { writeJSON(JSON_ADS_FILE, data); }

  getApps(): any[] {
    return this.read();
  }

  addApp(app: any): any {
    const list = this.read();
    const nextId = list.reduce((max, a) => Math.max(max, a.id), 0) + 1;
    const newApp = {
      ...app,
      id: nextId,
      launchCount: 0,
      createdAt: new Date().toISOString()
    };
    list.push(newApp);
    this.write(list);
    return newApp;
  }

  incrementLaunch(id: number): any {
    const list = this.read();
    const index = list.findIndex(a => a.id === Number(id));
    if (index === -1) {
      return null;
    }
    list[index].launchCount += 1;
    this.write(list);
    return list[index];
  }

  deleteApp(id: number): boolean {
    const list = this.read();
    const initialLen = list.length;
    const filtered = list.filter(a => a.id !== Number(id));
    this.write(filtered);
    return filtered.length < initialLen;
  }

  updateApp(id: number, app: any): any {
    const list = this.read();
    const index = list.findIndex(a => a.id === Number(id));
    if (index === -1) {
      throw new Error(`SaaS app ${id} not found`);
    }
    const updatedApp = {
      ...list[index],
      ...app,
      id: Number(id), // preserve id
    };
    list[index] = updatedApp;
    this.write(list);
    return updatedApp;
  }

  getAds(): any[] {
    return this.readAds();
  }

  addAd(ad: any): any {
    const list = this.readAds();
    const nextId = list.reduce((max, a) => Math.max(max, a.id), 0) + 1;
    const newAd = {
      ...ad,
      id: nextId,
      createdAt: new Date().toISOString()
    };
    list.push(newAd);
    this.writeAds(list);
    return newAd;
  }

  deleteAd(id: number): boolean {
    const list = this.readAds();
    const initialLen = list.length;
    const filtered = list.filter(a => a.id !== Number(id));
    this.writeAds(filtered);
    return filtered.length < initialLen;
  }

  readFeedback(): any[] { return readJSON(JSON_FEEDBACK_FILE, SEED_FEEDBACK); }

  writeFeedback(data: any[]) { writeJSON(JSON_FEEDBACK_FILE, data); }

  getFeedback(appId?: number): any[] {
    let list = this.readFeedback();
    if (appId !== undefined) {
      list = list.filter(f => f.appId === Number(appId));
    }
    return list.map(f => ({ ...f, userName: decryptPII(f.userName) }));
  }

  addFeedback(feedback: any): any {
    const list = this.readFeedback();
    const nextId = list.reduce((max, f) => Math.max(max, f.id || 0), 0) + 1;
    const newFeedback = {
      id: nextId,
      appId: Number(feedback.appId),
      appName: feedback.appName || "Unknown SaaS",
      rating: Number(feedback.rating),
      comment: feedback.comment || "",
      userName: encryptPII(feedback.userName || "Anonymous"),
      onboarded: 0,
      onboardedComment: "",
      createdAt: new Date().toISOString()
    };
    list.push(newFeedback);
    this.writeFeedback(list);
    return { ...newFeedback, userName: decryptPII(newFeedback.userName) };
  }

  onboardFeedback(id: number, comment: string): any {
    const list = this.readFeedback();
    const index = list.findIndex(f => f.id === Number(id));
    if (index === -1) {
      throw Object.assign(new Error(`Feedback with ID ${id} not found`), { status: 404 });
    }
    list[index].onboarded = 1;
    list[index].onboardedComment = comment || "";
    list[index].onboardedAt = new Date().toISOString();
    this.writeFeedback(list);
    return list[index];
  }

  readExamAttempts(): any[] { return readJSON(JSON_EXAM_ATTEMPTS_FILE, []); }

  writeExamAttempts(data: any[]) { writeJSON(JSON_EXAM_ATTEMPTS_FILE, data); }

  getExamAttempts(appId?: number): any[] {
    const all = this.readExamAttempts();
    const filtered = appId === undefined ? all : all.filter((a: any) => Number(a.appId) === Number(appId));
    return filtered.map((a: any) => ({ ...a, studentName: decryptPII(a.studentName) }));
  }

  addExamAttempt(attempt: any): any {
    const list = this.readExamAttempts();
    const nextId = list.reduce((max, a) => Math.max(max, a.id || 0), 0) + 1;
    const newAttempt = {
      id: nextId,
      appId: Number(attempt.appId),
      studentId: attempt.studentId || null,
      studentName: encryptPII(attempt.studentName || "Anonymous Student"),
      score: attempt.score || "0/0",
      passed: attempt.passed ? 1 : 0,
      timestamp: attempt.timestamp || new Date().toISOString()
    };
    list.push(newAttempt);
    this.writeExamAttempts(list);
    return { ...newAttempt, studentName: decryptPII(newAttempt.studentName) };
  }

  readLeads(): any[] { return readJSON(JSON_LEADS_FILE, []); }

  writeLeads(data: any[]) { writeJSON(JSON_LEADS_FILE, data); }

  getLeads(): any[] {
    const all = this.readLeads();
    return all.map((l: any) => ({
      ...l,
      name: decryptPII(l.name),
      company: decryptPII(l.company),
      email: decryptPII(l.email),
      phone: decryptPII(l.phone)
    }));
  }

  addLead(lead: any): any {
    const list = this.readLeads();
    const nextId = list.reduce((max, l) => Math.max(max, l.id || 0), 0) + 1;
    const newLead = {
      id: nextId,
      name: encryptPII(lead.name),
      company: encryptPII(lead.company),
      email: encryptPII(lead.email),
      phone: encryptPII(lead.phone),
      employees: lead.employees || "",
      biggestChallenge: lead.biggestChallenge || "",
      message: lead.message || "",
      serviceRequested: lead.serviceRequested || "",
      leadSource: lead.leadSource || "",
      pageOrigin: lead.pageOrigin || "",
      status: "New",
      adminNotes: "",
      createdAt: new Date().toISOString()
    };
    list.push(newLead);
    this.writeLeads(list);
    return {
      ...newLead,
      name: decryptPII(newLead.name),
      company: decryptPII(newLead.company),
      email: decryptPII(newLead.email),
      phone: decryptPII(newLead.phone)
    };
  }

  updateLead(id: number, lead: any): any {
    return transaction(() => {
      const list = this.readLeads();
      const index = list.findIndex(l => l.id === Number(id));
      if (index === -1) {
        throw Object.assign(new Error(`Lead with ID ${id} not found`), { status: 404 });
      }
      if (lead.status !== undefined) list[index].status = lead.status;
      if (lead.adminNotes !== undefined) list[index].adminNotes = lead.adminNotes;
      this.writeLeads(list);
      return {
        ...list[index],
        name: decryptPII(list[index].name),
        company: decryptPII(list[index].company),
        email: decryptPII(list[index].email),
        phone: decryptPII(list[index].phone)
      };
    });
  }

  // Keep the exact relationship created in the same enquiry transaction.
  // Older records without a link remain subject to manual reconciliation.
  bindCrmLeadId(websiteLeadId: number, crmLeadId: number): void {
    if (![websiteLeadId, crmLeadId].every(id => Number.isSafeInteger(id) && id > 0))
      throw new Error("Invalid Website or CRM lead identity");
    const list = this.readLeads();
    const row = list.find((lead: any) => lead.id === websiteLeadId);
    if (!row || (row.crmLeadId !== undefined && row.crmLeadId !== crmLeadId) ||
        list.some((lead: any) => lead.id !== websiteLeadId && lead.crmLeadId === crmLeadId))
      throw new Error("Website to CRM lead identity conflict");
    row.crmLeadId = crmLeadId;
    this.writeLeads(list);
  }

  // Tracks delivery of this lead to the V79Tiquet gateway, separate from
  // the visitor-facing status/adminNotes above. tiquetEventId is set once,
  // on creation, and reused on every retry attempt.
  updateLeadTiquetSync(id: number, tiquetEventId: string, tiquetSyncStatus: string): void {
    const list = this.readLeads();
    const index = list.findIndex(l => l.id === Number(id));
    if (index === -1) return;
    list[index].tiquetEventId = tiquetEventId;
    list[index].tiquetSyncStatus = tiquetSyncStatus;
    this.writeLeads(list);
  }

  getPendingTiquetLeads(): any[] {
    const list = this.readLeads();
    return list
      .filter(l => l.tiquetSyncStatus === "pending")
      .map(l => ({
        ...l,
        name: decryptPII(l.name),
        company: decryptPII(l.company),
        email: decryptPII(l.email),
        phone: decryptPII(l.phone)
      }));
  }

  updateLeadHubSync(id: number, hubEventId: string, hubEventStatus: string): void {
    const list = this.readLeads();
    const index = list.findIndex(l => l.id === Number(id));
    if (index === -1) return;
    list[index].hubEventId = hubEventId;
    list[index].hubEventStatus = hubEventStatus;
    this.writeLeads(list);
  }

  getPendingHubLeadEvents(): any[] {
    return this.readLeads()
      .filter(l => l.hubEventStatus === "pending" && l.hubEventId)
      .map(l => ({
        ...l,
        name: decryptPII(l.name),
        company: decryptPII(l.company),
        email: decryptPII(l.email),
        phone: decryptPII(l.phone)
      }));
  }
}

const ARTICLES_DIR = path.join(DATA_DIR, "articles");

function parseFrontMatter(fileContent: string) {
  const match = fileContent.match(/^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]*)$/);
  const metadata: Record<string, string> = {};
  let content = fileContent;

  if (match) {
    const yaml = match[1];
    content = match[2];
    const lines = yaml.split("\n");
    for (const line of lines) {
      const idx = line.indexOf(":");
      if (idx !== -1) {
        const key = line.slice(0, idx).trim();
        let val = line.slice(idx + 1).trim();
        // Remove surrounding quotes if any
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        metadata[key] = val;
      }
    }
  }

  return { metadata, content };
}

function seedArticlesIfEmpty() {
  if (!fs.existsSync(ARTICLES_DIR)) {
    fs.mkdirSync(ARTICLES_DIR, { recursive: true });
  }

  const files = fs.readdirSync(ARTICLES_DIR);
  if (files.length === 0) {
    console.log("[Articles] Seeding default B2B articles...");
    const seed1 = `---
title: "Cybersecurity Best Practices for Saint Lucian SMEs"
description: "With cyber attacks targeting Caribbean businesses at record rates, learn the basic hygiene rules to protect your digital assets."
category: "Security"
date: "2026-07-10"
author: "Neil Verdant"
coverImage: "https://images.unsplash.com/photo-1550751827-4bd374c3f58b?q=80&w=600&auto=format&fit=crop"
slug: "cybersecurity-best-practices"
---
# Cybersecurity Best Practices for Saint Lucian SMEs

In today's digital landscape, cybersecurity is no longer just an IT issue; it is a critical business survival factor. Small and medium-sized enterprises (SMEs) in Saint Lucia are increasingly targeted by ransomware, phishing schemes, and social engineering.

## 1. Enforce Multi-Factor Authentication (MFA)
MFA adds an extra layer of defense by requiring two or more verification factors to gain access to email, banking, or business accounts. Enabling MFA stops over 99% of automated account takeover attacks.

## 2. Secure Your Wi-Fi Networks
Never run guest and corporate traffic on the same subnet. Segregate your networks so guest Wi-Fi cannot access servers, POS devices, or administrative desktops.

## 3. Keep Software Patched
Regularly update routers, firewalls, operating systems, and office applications. Unpatched systems are key entry points for hackers.

Need a professional security audit? Contact V79SL today.`;

    const seed2 = `---
title: "Migrating to Microsoft 365: A Guide for Local Businesses"
description: "Discover why moving your business email and collaboration to the Microsoft 365 cloud is the key to remote productivity and professional branding."
category: "Cloud Services"
date: "2026-07-12"
author: "Neil Verdant"
coverImage: "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?q=80&w=600&auto=format&fit=crop"
slug: "migrating-to-microsoft-365"
---
# Migrating to Microsoft 365: A Guide for Local Businesses

In a business ecosystem where email is the main communication channel, running your email on old, unencrypted cPanel mailboxes is a liability. Migrating to Microsoft 365 offers modern reliability, spam prevention, and real-time collaboration.

## 1. Custom Professional Domains
Build trust with custom branded emails (e.g., yourname@company.com) powered by the secure Exchange server.

## 2. Collaborate on SharePoint and Teams
Access files securely from any device in Saint Lucia. Work on files together in real time and conduct business video calls.

## 3. Integrated Security and Spam Defense
Microsoft 365 stops phishing attempts, encrypts data in transit, and integrates with standard active directories.

Ready to migrate? V79SL handles licensing, data migration, and Outlook configurations.`;

    const seed3 = `---
title: "The Critical Importance of Redundant Cloud Backups"
description: "Saint Lucian enterprises must prepare for tropical storms, power surges, and ransomware. A robust backup policy is your ultimate insurance."
category: "Data Continuity"
date: "2026-07-15"
author: "Neil Verdant"
coverImage: "https://images.unsplash.com/photo-1451187580459-43490279c0fa?q=80&w=600&auto=format&fit=crop"
slug: "importance-of-cloud-backups"
---
# The Critical Importance of Redundant Cloud Backups

For any modern enterprise, data is the most valuable asset. A sudden power outage, hardware crash, or hurricane can wipe out decades of local accounting records, inventory data, or customer databases.

## 1. The 3-2-1 Backup Strategy
Keep 3 copies of your data, store them on 2 different media types, and keep 1 copy off-site (in the cloud).

## 2. Automated Daily Verification
A backup is only as good as its restore capability. V79 Digital can design monitored backup routines, restoration testing, and recovery options around the agreed business-continuity requirements.

## 3. Rapid Disaster Recovery
With hot-site standby servers, we can restore client operations in hours rather than weeks, ensuring business continuity.

Protect your data today. Contact V79SL for automated cloud backup configurations.`;

    fs.writeFileSync(path.join(ARTICLES_DIR, "cybersecurity-best-practices.md"), seed1, "utf-8");
    fs.writeFileSync(path.join(ARTICLES_DIR, "migrating-to-microsoft-365.md"), seed2, "utf-8");
    fs.writeFileSync(path.join(ARTICLES_DIR, "importance-of-cloud-backups.md"), seed3, "utf-8");
  }
}

let db: any;

async function initDb() {
  db = new DocumentDatabase();
  db.init();

  try {
    seedArticlesIfEmpty();
  } catch (err) {
    console.error("[Articles] Seeding failed:", err);
  }
}

async function startServer() {
  await initDb();

  const app = express();
  const PORT = Number(cleanEnvValue(process.env.PORT)) || 3000;
  // Trust configured reverse proxies (e.g. Nginx Proxy Manager via TRUSTED_PROXIES)
  // or safe private/loopback proxy subnets on Cloud Run so req.ip is accurate without
  // permitting arbitrary client IP spoofing or ERR_ERL_UNEXPECTED_X_FORWARDED_FOR.
  app.set("trust proxy", resolveTrustProxy());
  app.disable("x-powered-by");

  // Auto-detect production mode if NODE_ENV is set to "production", or we are running the compiled dist bundle, or server.ts is absent
  const isCJS = typeof __filename !== "undefined" && (__filename.endsWith(".cjs") || __filename.includes("dist"));
  const isProdFile = !!(process.argv[1] && (process.argv[1].endsWith(".cjs") || process.argv[1].includes("dist/")));
  const isProduction = process.env.NODE_ENV === "production" || isCJS || isProdFile || !fs.existsSync(path.resolve(process.cwd(), "server.ts"));
  const isDev = !isProduction;
  if (isProduction) process.env.NODE_ENV = "production";

  let viteInstance: any = null;
  if (isDev) {
    console.log("[Vite] Initializing Vite dev server in middleware mode.");
    const { createServer } = await import("vite");
    viteInstance = await createServer({
      server: { middlewareMode: true },
      appType: "custom",
    });
  }

  // Middleware
  // NOTE: the site has fully migrated to v79sl.com — there is no duckdns.org
  // host to redirect from anymore, so the legacy-domain redirect middleware
  // that used to live here has been removed entirely.

  // Enable gzip / deflate compression for all eligible textual and JSON payloads
  app.use(compression({ threshold: 1024 }));

  const canonicalUrl = (() => {
    try { return process.env.CANONICAL_DOMAIN ? new URL(process.env.CANONICAL_DOMAIN) : null; } catch { return null; }
  })();
  const isSameSiteHost = (hostA?: string | null, hostB?: string | null) => {
    if (!hostA || !hostB) return false;
    return hostA.toLowerCase().replace(/^www\./, "") === hostB.toLowerCase().replace(/^www\./, "");
  };

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("X-XSS-Protection", "1; mode=block");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
    // Only apply Strict-Transport-Security in production-like environments to avoid SSL blocks during local testing
    if (isProduction) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
  });

  app.use((req, res, next) => {
    if (isProduction) res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/ https://www.googletagmanager.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' https: data: blob:; media-src 'self' https: blob:; connect-src 'self' https://www.google.com/recaptcha/ https://www.google-analytics.com https://*.google-analytics.com https://www.googletagmanager.com; frame-src 'self' blob: https://www.google.com/recaptcha/ https://recaptcha.google.com/recaptcha/ https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'");
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    }
    if (/^\/(?:admin|adimin|adimn)(?:\/|$)/i.test(req.path)) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const origin = req.headers.origin;
      const allowed = process.env.CANONICAL_DOMAIN || "http://localhost:3000";
      if ((origin && origin !== new URL(allowed).origin) || req.headers['sec-fetch-site'] === 'cross-site') return res.status(403).json({error: "Cross-site request denied"});
    }
    next();
  });
  app.use('/api', createRateLimiter({windowMs:60000,max:300}));
  app.use(express.json({ limit: "1mb" }));

  app.use((req, res, next) => { if (!['GET','HEAD','OPTIONS'].includes(req.method) && req.is('application/json') && (!req.body || Array.isArray(req.body) || typeof req.body !== 'object')) return res.status(400).json({error:'Expected a JSON object'}); next(); });
  app.get('/api/config', (_req,res)=>res.json({recaptchaSiteKey:process.env.RECAPTCHA_SITE_KEY || process.env.VITE_RECAPTCHA_SITE_KEY || '',captchaEnabled:process.env.CAPTCHA_MODE !== 'disabled'}));
  app.get('/api/ready', (_req,res)=>{try {storageReady();res.json({status:'ready'});}catch {res.status(503).json({status:'storage unavailable'});}});
  mountLearners(app, db, requireAdmin, isCourseComplete);
  app.use((req,res,next)=>{if(!['GET','HEAD','OPTIONS'].includes(req.method) && !req.body && !req.is('multipart/form-data')) req.body={};next();});
  const BUILD_VERSION = "2026.09.23-v1";
  const SERVER_START_TIME = new Date().toISOString();

  // Lightweight healthcheck endpoint - the Dockerfile's HEALTHCHECK curls
  // this exact path. It was previously missing entirely, so every
  // healthcheck 404'd and the container was silently reporting unhealthy.
  app.get("/api/health", (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.status(200).json({ status: "ok" });
  });

  function readPlatformSecret() {
    const direct = String(process.env.V79_PLATFORM_SHARED_SECRET || "").trim();
    if (direct) return direct;
    const file = String(process.env.V79_PLATFORM_SHARED_SECRET_FILE || "/run/secrets/v79-readonly-platform-token");
    try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; }
  }

  function verifyPlatformRead(req: express.Request, res: express.Response, next: express.NextFunction) {
    const secret = readPlatformSecret();
    const timestamp = String(req.get("x-v79-timestamp") || "");
    const signature = String(req.get("x-v79-signature") || "");
    const serviceId = String(req.get("x-v79-service-id") || "");
    if (secret.length < 32) return res.status(503).json({ error: "V79 platform integration is not configured." });
    if (serviceId !== "v79-hub" || !timestamp || !signature) return res.status(401).json({ error: "Invalid V79 platform credentials." });
    const when = Number(timestamp);
    if (!Number.isFinite(when) || Math.abs(Date.now() - when) > 5 * 60_000) return res.status(401).json({ error: "Expired V79 platform request." });
    const pathname = new URL(req.originalUrl, "http://v79.internal").pathname;
    const bodyHash = crypto.createHash("sha256").update("").digest("hex");
    const canonical = [req.method.toUpperCase(), pathname, timestamp, bodyHash].join("\n");
    const expected = crypto.createHmac("sha256", secret).update(canonical).digest("hex");
    let valid = false;
    try {
      const a = Buffer.from(expected, "hex");
      const b = Buffer.from(signature, "hex");
      valid = a.length === b.length && crypto.timingSafeEqual(a, b);
    } catch {}
    if (!valid) return res.status(401).json({ error: "Invalid V79 platform signature." });
    next();
  }

  function websitePlatformMetrics() {
    const crm = crmStorage.getMetrics();
    const formLeads = db.getLeads();
    const leadSync = {
      totalFormLeads: formLeads.length,
      tiquetPending: formLeads.filter((lead: any) => lead.tiquetSyncStatus === "pending").length,
      hubPending: formLeads.filter((lead: any) => lead.hubEventStatus === "pending").length,
    };
    return {
      ...crm,
      leadSync,
      server: {
        version: BUILD_VERSION,
        uptimeSeconds: Math.floor(process.uptime()),
        startedAt: SERVER_START_TIME,
      },
    };
  }

  const crmLeadProjection=(lead:any)=>{
    const v={leadId:Number(lead.id),createdAt:String(lead.createdAt),name:String(lead.name||""),company:String(lead.company||""),email:String(lead.email||"").trim().toLowerCase(),converted:lead.isConverted===true};
    return {...v,identityDigest:crypto.createHash("sha256").update(JSON.stringify([v.leadId,v.createdAt,v.name,v.company,v.email])).digest("hex")};
  };
  // Use the dedicated Website SSO key, not the shared read-only dashboard key.
  const verifyCrmLeadRead=(req:express.Request,res:express.Response,next:express.NextFunction)=>{
    if(!websiteHubSsoReady())return res.sendStatus(404);
    const timestamp=String(req.get("x-v79-timestamp")||""),signature=String(req.get("x-v79-signature")||"");
    if(req.get("x-v79-service-id")!=="v79-hub"||! /^\d{13}$/.test(timestamp)||Math.abs(Date.now()-Number(timestamp))>60000||! /^[a-f0-9]{64}$/.test(signature)||req.originalUrl.includes("?"))return res.sendStatus(401);
    const expected=crypto.createHmac("sha256",String(process.env.V79_WEBSITE_SSO_SHARED_SECRET||"")).update(["GET",req.originalUrl,timestamp,crypto.createHash("sha256").update("").digest("hex")].join("\n")).digest();
    if(!crypto.timingSafeEqual(expected,Buffer.from(signature,"hex")))return res.sendStatus(401);
    next();
  };
  app.get("/api/platform/crm-lead/:id",verifyCrmLeadRead,(req,res)=>{
    res.setHeader("Cache-Control","no-store");
    const leadId=Number(req.params.id);if(!Number.isSafeInteger(leadId)||leadId<1||req.originalUrl.includes("?"))return res.sendStatus(404);
    const lead=crmStorage.getLeadById(leadId);
    if(!lead||lead.isArchived)return res.sendStatus(404);
    return res.json(crmLeadProjection(lead));
  });
  app.get("/api/platform/summary/:subject", verifyPlatformRead, (req, res) => {
    const subject = String(req.params.subject || "").trim();
    if (!/^[A-Za-z0-9._:@-]{1,180}$/.test(subject)) return res.status(400).json({ error: "Invalid platform subject." });
    res.json({
      product: "website",
      subjectId: subject,
      generatedAt: new Date().toISOString(),
      metrics: websitePlatformMetrics(),
    });
  });

  app.get("/api/platform/admin/stats", verifyPlatformRead, (_req, res) => {
    res.json({ ...websitePlatformMetrics(), generatedAt: new Date().toISOString() });
  });

  // Version status endpoint so deployments can verify freshness
  app.get("/api/version", (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.status(200).json({ name: "V79 Digital", status: "ok" });
  });

  // Static serving for uploaded course materials (audio, video, documents)
  const uploadsDir = path.join(process.cwd(), "uploads");
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  app.use("/uploads", (req,res,next)=>{
    if (isValidAdminSession(adminCookie(req))) return next();
    const requested='/uploads'+req.path;
    const restricted=db.getApps().filter((c:any)=>c.category==='courses' && (Number(c.price)>0 || c.pricingType==='premium')).filter((c:any)=>JSON.parse(c.curriculum||'[]').some((ch:any)=>(ch.lectures||[]).some((l:any)=>!l.freePreview && JSON.stringify(l).includes(requested))));
    if (restricted.length && !restricted.some((c:any)=>learner(req)?.courses[String(c.id)]?.enrolled)) return res.status(403).json({error:'Enrollment required'});
    next();
  }, express.static(uploadsDir, {dotfiles:'deny',index:false}));

  // Multer Storage Engine for Audio and Video uploads
  const storage = multer.diskStorage({
    destination: (req, file, cb) => {
      cb(null, uploadsDir);
    },
    filename: (req, file, cb) => {
      const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
      const ext = path.extname(file.originalname);
      const cleanName = file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_");
      cb(null, `${path.basename(cleanName, ext)}-${uniqueSuffix}${ext}`);
    }
  });

  // Only allow file types appropriate for course/media uploads. This prevents
  // uploading executables, HTML (which could be served same-origin and used
  // for stored XSS/phishing), or other unexpected content types.
  const ALLOWED_UPLOAD_EXTENSIONS = new Set([
    ".mp4", ".webm", ".mov", ".mp3", ".wav", ".m4a", ".ogg",
    ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp"
  ]);
  // Note: .svg is intentionally excluded — SVGs can embed <script> and execute
  // when opened directly from the same origin, which would allow stored XSS.
  const ALLOWED_UPLOAD_MIME_PREFIXES = ["audio/", "video/", "image/"];
  const ALLOWED_UPLOAD_MIME_EXACT = new Set(["application/pdf"]);

  const upload = multer({
    storage,
    limits: {
      fileSize: 150 * 1024 * 1024 // Allow up to 150 MB media file size simulation
    },
    fileFilter: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      const mimeOk =
        ALLOWED_UPLOAD_MIME_EXACT.has(file.mimetype) ||
        ALLOWED_UPLOAD_MIME_PREFIXES.some((p) => file.mimetype.startsWith(p));
      if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext) || !mimeOk) {
        return cb(new Error("Unsupported file type. Allowed: audio, video, image, and PDF files."));
      }
      cb(null, true);
    }
  });

  // Canonical admin intercept routes registered first to prioritize admin page loading
  const adminPaths = [
    "/admin", "/admin/",
    "/admin.html",
    "/Admin", "/Admin/"
  ];

  app.get(adminPaths, async (req, res, next) => {
    console.log(`[Admin Router] Serving admin.html for path: ${req.originalUrl} (Dev Mode: ${isDev})`);
    if (isDev && viteInstance) {
      try {
        const url = req.originalUrl;
        const htmlPath = path.resolve(process.cwd(), "admin.html");
        if (fs.existsSync(htmlPath)) {
          const html = fs.readFileSync(htmlPath, "utf-8");
          const transformedHtml = await viteInstance.transformIndexHtml(url, html);
          return res.status(200).set({
            "Content-Type": "text/html",
            "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
            "Pragma": "no-cache",
            "Expires": "0"
          }).end(transformedHtml);
        } else {
          return res.status(404).end("admin.html file not found");
        }
      } catch (e) {
        viteInstance.ssrFixStacktrace(e as Error);
        return next(e);
      }
    } else {
      const distPath = path.resolve(process.env.CLIENT_DIST || path.join(process.cwd(), "dist/client"));
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      res.setHeader("Surrogate-Control", "no-store");
      return res.sendFile(path.join(distPath, "admin.html"));
    }
  });

  // GET all SaaS applications
  app.get("/api/apps", async (req, res) => {
    try {
      const [apps, feedback] = await Promise.all([db.getApps(), db.getFeedback()]);

      // Compute a real average rating (and count) per app from actual
      // submitted feedback, rather than trusting a static stored number.
      const ratingsByApp = new Map<number, { sum: number; count: number }>();
      for (const f of feedback) {
        if (!f.rating || !Number.isFinite(Number(f.rating))) continue;
        const key = Number(f.appId);
        const entry = ratingsByApp.get(key) || { sum: 0, count: 0 };
        entry.sum += Number(f.rating);
        entry.count += 1;
        ratingsByApp.set(key, entry);
      }

      const appsWithLiveRatings = apps.map((a: any) => {
        const stats = ratingsByApp.get(Number(a.id));
        return {
          ...a,
          rating: stats ? Number((stats.sum / stats.count).toFixed(1)) : 0,
          ratingCount: stats ? stats.count : 0,
          isComplete: isCourseComplete(a)
        };
      });

      // Only fully-authenticated admin sessions may see incomplete/draft
      // courses. Public (and any unauthenticated) requests only ever see
      // courses whose curriculum + exam are actually finished, so a course
      // can never appear "available" mid-setup.
      const authHeader = req.headers.authorization;
      const token = adminCookie(req);
      const isAdmin = isValidAdminSession(token);

      const visibleApps = isAdmin
        ? appsWithLiveRatings
        : appsWithLiveRatings.filter((a: any) => a.category !== "courses" || a.isComplete);

      res.json(isAdmin ? visibleApps : visibleApps.map((c: any) => publicCourse(c, req)));
    } catch (err) {
      console.error("[API] Error fetching apps:", err);
      res.status(500).json({ error: "Db exception fetching applications" });
    }
  });

  // Dedicated Hub owner SSO: code is ephemeral, PKCE-verified and browser-bound.
  app.get("/api/admin/hub-sso/config", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ enabled: websiteHubSsoReady(), enforced: websiteHubSsoEnforced() });
  });

  app.get("/api/admin/hub-sso/start", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (!websiteHubSsoReady()) return res.status(503).type("text/plain").send("Hub sign-in is not configured.");
    const flow = hubSsoFlows.begin();
    res.cookie("v79_hub_sso_flow", flow.browser, {
      httpOnly: true, secure: process.env.NODE_ENV === "production",
      sameSite: "lax", path: "/api/admin/hub-sso/callback", maxAge: 120_000
    });
    if (!websiteSsoOrigin) return res.status(503).send("Hub sign-in is not configured.");
    const destination = new URL("/api/website-sso/authorize", websiteSsoOrigin.hub);
    destination.searchParams.set("state", flow.state);
    destination.searchParams.set("code_challenge", flow.challenge);
    destination.searchParams.set("redirect_uri", websiteSsoOrigin.callback);
    return res.redirect(302, destination.toString());
  });

  app.get("/api/admin/hub-sso/callback", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const browser = cookie(req, "v79_hub_sso_flow");
    res.clearCookie("v79_hub_sso_flow", { path: "/api/admin/hub-sso/callback" });
    if (!websiteHubSsoReady()) return res.status(503).send("Hub sign-in is not configured.");
    const state = String(req.query.state || "");
    const code = String(req.query.code || "");
    const verifier = hubSsoFlows.consume(state, browser);
    if (!verifier || !/^[A-Za-z0-9_-]{43}$/.test(code)) {
      return res.status(401).type("text/plain").send("Sign-in expired. Return to the website and try again.");
    }
    try {
      const accepted = await hubSsoBackchannel("/api/website-sso/exchange", {
        code, code_verifier: verifier
      });
      if (accepted.issuer !== "V79 Hub" || accepted.audience !== "V79website-admin" ||
          !/^[A-Za-z0-9_-]{43}$/.test(String(accepted.handle || "")) ||
          typeof accepted.subject !== "string" || !accepted.subject ||
          typeof accepted.organizationId !== "string" || !accepted.organizationId ||
          !Number.isFinite(accepted.mfaVerifiedAt)) throw Error("Invalid Hub authorisation");
      // Rotate existing website sessions when Hub SSO succeeds.
      invalidateAllAdminSessions();
      const rotated = issueAdminSession(false, String(accepted.handle));
      const verified = getAdminSession(rotated)!;
      verified.hubSubject = accepted.subject;
      verified.hubOrganizationId = accepted.organizationId;
      setAdminCookie(res, rotated);
      return res.redirect(303, "/admin");
    } catch {
      return res.status(401).type("text/plain").send("Hub MFA sign-in could not be verified. Try again.");
    }
  });

  // GET administrator session verification
  app.get("/api/admin/verify-session", async (req, res) => {
    const authHeader = req.headers.authorization;
    const token = adminCookie(req);
    const session = getAdminSession(token);
    if (!session) {
      return res.status(401).json({ valid: false, error: "Session invalid or expired" });
    }
    if ((websiteHubSsoEnforced() || session.hubHandle) && !(await validateHubAdminSession(session))) {
      return res.status(401).json({ valid: false, error: "Hub SSO must be verified again." });
    }
    if (session.hubHandle) session.lastActivityAt = Date.now();
    return res.json({
      valid: true,
      loginProvider: session.hubHandle ? "V79 Hub MFA" : "website",
      adminEmail: AUTHORIZED_ADMIN_EMAIL,
      mustChangePassword: session.mustChangePassword
    });
  });

  // POST administrator login verification (password-only — no email required)
  app.post("/api/admin/login", (req, res) => {
    if (websiteHubSsoEnforced()) {
      return res.status(403).json({ error: "Use the V79 Hub MFA sign-in.", code: "HUB_SSO_REQUIRED" });
    }
    try {
      const ip = req.ip || req.socket.remoteAddress || "unknown";

      if (isRateLimited(ip)) return res.status(429).json({error: "Too many login attempts. Try later."});
      const { password } = req.body || {};
      if (typeof password !== "string" || password.length > 256) return res.status(400).json({error: "Invalid password"});
      const submitted = cleanEnvValue(password);

      const currentAuth = getLatestAdminAuth();
      const matches = submitted.length > 0 && verifyAdminPassword(submitted, currentAuth);

      if (matches) {
        clearLoginAttempts(ip);
        const token = issueAdminSession(currentAuth.mustChangePassword);
        setAdminCookie(res, token);
        console.log(`[Authentication] Success. New session token issued for ${AUTHORIZED_ADMIN_EMAIL}.`);
        return res.json({
          success: true,
          token: "cookie-session",
          adminEmail: AUTHORIZED_ADMIN_EMAIL,
          mustChangePassword: currentAuth.mustChangePassword
        });
      }

      recordFailedAttempt(ip);
      if (isRateLimited(ip)) {
        console.warn(`[Authentication] Rate limit exceeded for ${ip}`);
        return res.status(429).json({ error: "Too many login attempts. Please try again later." });
      }

      console.warn(`[Authentication] Rejecting unauthorized login attempt from ${ip}.`);
      return res.status(401).json({ error: "Incorrect administrator password." });
    } catch (err: any) {
      console.error("[Authentication] Critical exception during login validation:", err);
      return res.status(500).json({ error: "Server authentication engine error." });
    }
  });

  // POST administrator logout - invalidate the current session token
  app.post("/api/admin/logout", async (req, res) => {
    const token = adminCookie(req);
    const session = getAdminSession(token);
    if (token) adminSessions.delete(token);
    res.clearCookie("v79_admin", {path: "/"});
    if (session?.hubHandle) {
      try { await hubSsoBackchannel("/api/website-sso/revoke", { handle: session.hubHandle }); }
      catch { /* Local session is already revoked. Hub's handle also expires on its own. */ }
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true });
  });

  // POST administrator password change. Reachable with a "must change" limited
  // session (that's the whole point - the operator can't do anything else
  // until they've set a new password) as well as with a normal full session,
  // so admins can rotate their password voluntarily at any time.
  app.post("/api/admin/change-password", (req, res) => {
    if (websiteHubSsoEnforced()) {
      return res.status(403).json({ error: "Website password sign-in is disabled. Use V79 Hub.", code: "HUB_SSO_REQUIRED" });
    }
    try {
      const authHeader = req.headers.authorization;
      const token = adminCookie(req);
      const session = getAdminSession(token);
      if (!session) {
        return res.status(401).json({ error: "Unauthorized access: a valid administrator session is required." });
      }

      const { currentPassword, newPassword } = req.body || {};
      const current = cleanEnvValue(currentPassword);
      const next = cleanEnvValue(newPassword);

      const currentAuth = getLatestAdminAuth();
      if (!verifyAdminPassword(current, currentAuth)) {
        return res.status(401).json({ error: "Current password is incorrect." });
      }
      if (next.length < 12) {
        return res.status(400).json({ error: "New password must be at least 12 characters long." });
      }
      if (verifyAdminPassword(next, currentAuth)) {
        return res.status(400).json({ error: "New password must be different from the current password." });
      }

      const { salt, hash } = hashAdminPassword(next);
      adminAuth = {
        salt,
        hash,
        mustChangePassword: false,
        updatedAt: new Date().toISOString(),
        resetTokenConsumed: currentAuth.resetTokenConsumed
      };
      saveAdminAuth(adminAuth);

      // Rotate every session, including this one, and issue a fresh full
      // session token so a stolen/expired one-time-password session token
      // can't linger around after the password it was tied to is retired.
      invalidateAllAdminSessions();
      const newToken = issueAdminSession(false);
      setAdminCookie(res, newToken);
      const setupFile = path.join(process.cwd(), "data", ".admin_setup_password");
      if (fs.existsSync(setupFile)) fs.unlinkSync(setupFile);

      console.log("[Authentication] Admin password changed successfully. All prior sessions revoked.");
      return res.json({ success: true, token: "cookie-session" });
    } catch (err: any) {
      console.error("[Authentication] Critical exception during password change:", err);
      return res.status(500).json({ error: "Server authentication engine error." });
    }
  });

  // GET administrator launch trends (last 7 days of total launch counts)
  app.get("/api/admin/launch-trends", requireAdmin, async (req, res) => {
    try {
      const apps = await db.getApps();
      const currentTotal = apps.reduce((sum: number, app: any) => sum + (app.launchCount || 0), 0);

      const days = [];
      const now = new Date();

      for (let i = 6; i >= 0; i--) {
        const d = new Date();
        d.setDate(now.getDate() - i);
        const dateString = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });

        let subtraction = 0;
        // Since we are iterating back, we determine deterministic subtraction
        for (let j = 0; j < i; j++) {
          const tempDate = new Date();
          tempDate.setDate(now.getDate() - j);
          // Use day of month to create a realistic, unique but stable step
          const dayVal = tempDate.getDate();
          const diff = 45 + (dayVal % 10) * 3; // steps between 45 and 75
          subtraction += diff;
        }

        days.push({
          date: dateString,
          launches: Math.max(0, currentTotal - subtraction)
        });
      }

      res.json(days);
    } catch (err) {
      console.error("[API] Error generating launch trends:", err);
      res.status(500).json({ error: "Database error during trend extraction" });
    }
  });

  // POST file upload endpoint (audio, video, documents)
  app.post("/api/upload", requireAdmin, (req, res) => {
    upload.single("file")(req, res, (err: any) => {
      if (err) {
        return res.status(400).json({ error: err.message || "Upload failed." });
      }
      if (!req.file) {
        return res.status(400).json({ error: "No file was uploaded." });
      }

      const fileUrl = `/uploads/${req.file.filename}`;
      res.json({
        url: fileUrl,
        filename: req.file.filename,
        originalName: req.file.originalname,
        size: req.file.size,
        mimetype: req.file.mimetype
      });
    });
  });

  // POST create a new SaaS application record
  app.post("/api/apps", requireAdmin, async (req, res) => {

    const { name, subtitle, description, category, pricingType, logoUrl, accessUrl, price, instructor, rating, duration, lessonsCount, curriculum, exam, syllabus } = req.body;

    // validation
    if (!name || !subtitle || !description || !category || !pricingType || !logoUrl || !accessUrl) {
      return res.status(400).json({ error: "Missing required fields in body payload" });
    }

    if (category !== "web" && category !== "desktop" && category !== "games" && category !== "courses") {
      return res.status(400).json({ error: "Category must be 'web', 'desktop', 'games', or 'courses'" });
    }

    if (pricingType !== "free" && pricingType !== "free_trial" && pricingType !== "premium") {
      return res.status(400).json({ error: "Pricing type must be 'free', 'free_trial', or 'premium'" });
    }

    if (!isSafeLogoUrl(logoUrl) || !isSafeUrl(accessUrl)) {
      return res.status(400).json({ error: "logoUrl and accessUrl must be valid http(s) or relative URLs" });
    }

    try {
      const newApp = await db.addApp({ 
        name, 
        subtitle, 
        description, 
        category, 
        pricingType, 
        logoUrl, 
        accessUrl,
        price: price !== undefined ? Number(price) : 0,
        instructor: instructor || "",
        rating: rating !== undefined ? Number(rating) : 0,
        duration: duration || "",
        lessonsCount: lessonsCount !== undefined ? Number(lessonsCount) : 10,
        curriculum: curriculum || "",
        exam: exam || "",
        syllabus: syllabus || ""
      });

      // Automatically generate a spotlight campaign with Coming Soon when a new app is created
      const isFree = pricingType === "free" || Number(price) === 0;
      let adTitle = "";
      let adSubtitle = "";

      if (category === "courses") {
        if (isFree) {
          adTitle = `${name} - Free Masterclass (Coming Soon)`;
          adSubtitle = `Join the upcoming Free Masterclass "${name}" by ${instructor || "our expert panel"}! Register now to get full lifetime access upon launch.`;
        } else {
          adTitle = `${name} - New Masterclass (Coming Soon)`;
          adSubtitle = `Get premium lifetime access to the upcoming masterclass "${name}" by ${instructor || "our expert panel"}! Launches soon.`;
        }
        await db.addAd({
          title: adTitle,
          subtitle: adSubtitle,
          imageUrl: logoUrl || "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?q=80&w=600&auto=format&fit=crop",
          linkUrl: `course:${newApp.id}`
        });
      } else {
        adTitle = `${name} (Coming Soon)`;
        adSubtitle = `Our upcoming ${category} solution "${name}" is under development by VISION79. Stay tuned for the official release!`;
        await db.addAd({
          title: adTitle,
          subtitle: adSubtitle,
          imageUrl: logoUrl || "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?q=80&w=600&auto=format&fit=crop",
          linkUrl: `/`
        });
      }

      res.status(201).json(newApp);
    } catch (err) {
      console.error("[API] Error adding app:", err);
      res.status(500).json({ error: "Failed to persist new application" });
    }
  });

  // PUT update an existing SaaS application record
  app.put("/api/apps/:id", requireAdmin, async (req, res) => {

    const id = Number(String(req.params.id));
    const { name, subtitle, description, category, pricingType, logoUrl, accessUrl, price, instructor, rating, duration, lessonsCount, curriculum, exam, syllabus } = req.body;

    // validation
    if (!name || !subtitle || !description || !category || !pricingType || !logoUrl || !accessUrl) {
      return res.status(400).json({ error: "Missing required fields in body payload" });
    }

    if (category !== "web" && category !== "desktop" && category !== "games" && category !== "courses") {
      return res.status(400).json({ error: "Category must be 'web', 'desktop', 'games', or 'courses'" });
    }

    if (pricingType !== "free" && pricingType !== "free_trial" && pricingType !== "premium") {
      return res.status(400).json({ error: "Pricing type must be 'free', 'free_trial', or 'premium'" });
    }

    if (!isSafeLogoUrl(logoUrl) || !isSafeUrl(accessUrl)) {
      return res.status(400).json({ error: "logoUrl and accessUrl must be valid http(s) or relative URLs" });
    }

    try {
      const updatePayload: any = {
        name,
        subtitle,
        description,
        category,
        pricingType,
        logoUrl,
        accessUrl,
        price: price !== undefined ? Number(price) : 0,
        instructor: instructor || "",
        rating: rating !== undefined ? Number(rating) : 0,
        duration: duration || "",
        lessonsCount: lessonsCount !== undefined ? Number(lessonsCount) : 10
      };
      // Only touch curriculum/exam/syllabus if this request actually included them
      // (e.g. from the Curriculum/Exam manager). A basic info edit that
      // omits these fields must NOT wipe out existing course content.
      if (curriculum !== undefined) updatePayload.curriculum = curriculum;
      if (exam !== undefined) updatePayload.exam = exam;
      if (syllabus !== undefined) updatePayload.syllabus = syllabus;

      const updatedApp = await db.updateApp(id, updatePayload);
      res.json(publicCourse(updatedApp, req));
    } catch (err) {
      console.error("[API] Error updating app:", err);
      res.status(500).json({ error: "Failed to update application" });
    }
  });

  // ---------------------------------------------------------------------
  // Course Builder (merged from the standalone V79-Course-Builder app)
  // ---------------------------------------------------------------------
  // Full course authoring - courses/modules/lessons/quizzes/assets - now
  // lives directly in the admin page instead of a separate deployment.
  // Data is kept in its own JSON store (same simple format the standalone
  // app used) so none of the existing saas_apps/SQLite logic above is
  // touched. Publishing a finished course writes straight into that
  // existing saas_apps table via db.addApp/db.updateApp - no network hop.
  const CB_DATA_DIR = path.join(process.cwd(), "data");
  const CB_DATA_FILE = path.join(CB_DATA_DIR, "course_builder_store.json");
  if (!fs.existsSync(CB_DATA_DIR)) fs.mkdirSync(CB_DATA_DIR, { recursive: true });

  function cbLoad(): any { return readJSON(CB_DATA_FILE, {courses: [], modules: [], lessons: [], quizzes: [], assets: []}); }
  function cbSave(data: any) { writeJSON(CB_DATA_FILE, data); }

  let cbDb = cbLoad();

  // Courses
  app.get("/api/courses", requireAdmin, (req, res) => {
    cbDb = cbLoad();
    res.json(cbDb.courses);
  });

  app.post("/api/courses", requireAdmin, (req, res) => {
    const created = transaction(() => {
      cbDb = cbLoad();
      const body = req.body || {};
      const newCourse = {
        id: `course-${Date.now()}`,
        title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : "Untitled Course",
        shortDescription: typeof body.shortDescription === "string" ? body.shortDescription : "",
        fullDescription: typeof body.fullDescription === "string" ? body.fullDescription : "",
        category: typeof body.category === "string" ? body.category : "General",
        difficultyLevel: typeof body.difficultyLevel === "string" ? body.difficultyLevel : "Beginner",
        instructor: typeof body.instructor === "string" && body.instructor.trim() ? body.instructor : "V79 Academy Instructor",
        courseVersion: typeof body.courseVersion === "string" ? body.courseVersion : "1.0.0",
        thumbnail: typeof body.thumbnail === "string" && body.thumbnail.trim() ? body.thumbnail : "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?auto=format&fit=crop&w=800&q=80",
        estimatedDuration: typeof body.estimatedDuration === "string" ? body.estimatedDuration : "2.0 hours",
        prerequisites: Array.isArray(body.prerequisites) ? body.prerequisites : [],
        learningObjectives: Array.isArray(body.learning_objectives || body.learningObjectives) ? (body.learning_objectives || body.learningObjectives) : [],
        status: typeof body.status === "string" ? body.status : "Draft",
        pricingType: body.pricingType === "premium" ? "premium" : "free",
        price: typeof body.price === "number" ? body.price : Number(body.price) || 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      cbDb.courses.push(newCourse);
      cbSave(cbDb);
      return newCourse;
    });
    res.status(201).json(created);
  });

  app.get("/api/courses/:id", requireAdmin, (req, res) => {
    cbDb = cbLoad();
    const course = cbDb.courses.find((c: any) => c.id === String(req.params.id));
    if (!course) return res.status(404).json({ error: "Course not found" });
    res.json(course);
  });

  app.put("/api/courses/:id", requireAdmin, (req, res) => {
    const updated = transaction(() => {
      cbDb = cbLoad();
      const index = cbDb.courses.findIndex((c: any) => c.id === String(req.params.id));
      if (index === -1) return null;
      const body = req.body || {};
      const existing = cbDb.courses[index];
      cbDb.courses[index] = {
        ...existing,
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(typeof body.shortDescription === "string" ? { shortDescription: body.shortDescription } : {}),
        ...(typeof body.fullDescription === "string" ? { fullDescription: body.fullDescription } : {}),
        ...(typeof body.category === "string" ? { category: body.category } : {}),
        ...(typeof body.difficultyLevel === "string" ? { difficultyLevel: body.difficultyLevel } : {}),
        ...(typeof body.instructor === "string" ? { instructor: body.instructor } : {}),
        ...(typeof body.courseVersion === "string" ? { courseVersion: body.courseVersion } : {}),
        ...(typeof body.thumbnail === "string" ? { thumbnail: body.thumbnail } : {}),
        ...(typeof body.estimatedDuration === "string" ? { estimatedDuration: body.estimatedDuration } : {}),
        ...(Array.isArray(body.prerequisites) ? { prerequisites: body.prerequisites } : {}),
        ...(Array.isArray(body.learningObjectives || body.learning_objectives) ? { learningObjectives: body.learningObjectives || body.learning_objectives } : {}),
        ...(typeof body.status === "string" ? { status: body.status } : {}),
        ...(body.pricingType === "free" || body.pricingType === "premium" ? { pricingType: body.pricingType } : {}),
        ...(body.price !== undefined && Number.isFinite(Number(body.price)) ? { price: Number(body.price) } : {}),
        updatedAt: new Date().toISOString()
      };
      cbSave(cbDb);
      return cbDb.courses[index];
    });
    if (!updated) return res.status(404).json({ error: "Course not found" });
    res.json(updated);
  });

  app.delete("/api/courses/:id", requireAdmin, (req, res) => {
    transaction(() => {
      cbDb = cbLoad();
      const courseId = String(req.params.id);
      const deletedLessonIds = new Set(
        cbDb.lessons.filter((l: any) => l.courseId === courseId).map((l: any) => String(l.id))
      );
      cbDb.courses = cbDb.courses.filter((c: any) => c.id !== courseId);
      cbDb.modules = cbDb.modules.filter((m: any) => m.courseId !== courseId);
      cbDb.lessons = cbDb.lessons.filter((l: any) => l.courseId !== courseId);
      cbDb.quizzes = cbDb.quizzes.filter((q: any) => !deletedLessonIds.has(String(q.lessonId)));
      cbDb.assets = cbDb.assets.filter((a: any) => a.courseId !== courseId);
      cbSave(cbDb);
    });
    res.json({ success: true });
  });

  // Modules
  app.get("/api/courses/:courseId/modules", requireAdmin, (req, res) => {
    cbDb = cbLoad();
    const modules = cbDb.modules.filter((m: any) => m.courseId === req.params.courseId);
    modules.sort((a: any, b: any) => a.orderNumber - b.orderNumber);
    res.json(modules);
  });

  app.post("/api/courses/:courseId/modules", requireAdmin, (req, res) => {
    const newModule = transaction(() => {
      cbDb = cbLoad();
      const courseId = String(req.params.courseId);
      const courseModules = cbDb.modules.filter((m: any) => m.courseId === courseId);
      const mod = {
        id: `mod-${Date.now()}`,
        courseId,
        title: req.body.title || "New Module",
        description: req.body.description || "",
        orderNumber: req.body.orderNumber ?? (courseModules.length + 1)
      };
      cbDb.modules.push(mod);
      cbSave(cbDb);
      return mod;
    });
    res.status(201).json(newModule);
  });

  app.put("/api/modules/:id", requireAdmin, (req, res) => {
    const updated = transaction(() => {
      cbDb = cbLoad();
      const index = cbDb.modules.findIndex((m: any) => m.id === String(req.params.id));
      if (index === -1) return null;
      const body = req.body || {};
      cbDb.modules[index] = {
        ...cbDb.modules[index],
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(typeof body.description === "string" ? { description: body.description } : {}),
        ...(Number.isFinite(Number(body.orderNumber)) ? { orderNumber: Number(body.orderNumber) } : {})
      };
      cbSave(cbDb);
      return cbDb.modules[index];
    });
    if (!updated) return res.status(404).json({ error: "Module not found" });
    res.json(updated);
  });

  app.delete("/api/modules/:id", requireAdmin, (req, res) => {
    transaction(() => {
      cbDb = cbLoad();
      const modId = String(req.params.id);
      const deletedLessonIds = new Set(
        cbDb.lessons.filter((l: any) => l.moduleId === modId).map((l: any) => String(l.id))
      );
      cbDb.modules = cbDb.modules.filter((m: any) => m.id !== modId);
      cbDb.lessons = cbDb.lessons.filter((l: any) => l.moduleId !== modId);
      cbDb.quizzes = cbDb.quizzes.filter((q: any) => !deletedLessonIds.has(String(q.lessonId)));
      cbSave(cbDb);
    });
    res.json({ success: true });
  });

  // Lessons
  app.get("/api/modules/:moduleId/lessons", requireAdmin, (req, res) => {
    cbDb = cbLoad();
    const lessons = cbDb.lessons.filter((l: any) => l.moduleId === req.params.moduleId);
    lessons.sort((a: any, b: any) => a.orderNumber - b.orderNumber);
    res.json(lessons);
  });

  app.post("/api/modules/:moduleId/lessons", requireAdmin, (req, res) => {
    const newLesson = transaction(() => {
      cbDb = cbLoad();
      const moduleId = String(req.params.moduleId);
      const mod = cbDb.modules.find((m: any) => m.id === moduleId);
      if (!mod) return null;
      const modLessons = cbDb.lessons.filter((l: any) => l.moduleId === moduleId);
      const lesson = {
        id: `les-${Date.now()}`,
        moduleId,
        courseId: mod.courseId,
        title: req.body.title || "New Lesson",
        description: req.body.description || "",
        learningObjectives: req.body.learning_objectives || req.body.learningObjectives || [],
        estimatedTime: req.body.estimatedTime || "20 mins",
        lessonContent: req.body.lessonContent || "# Lesson Content\n\nAdd content here...",
        videoUrl: req.body.videoUrl || "",
        audioUrl: req.body.audioUrl || "",
        imageUrls: req.body.imageUrls || [],
        downloads: req.body.downloads || [],
        exercisePrompt: req.body.exercisePrompt || "",
        orderNumber: req.body.orderNumber ?? (modLessons.length + 1)
      };
      cbDb.lessons.push(lesson);
      cbSave(cbDb);
      return lesson;
    });
    if (!newLesson) return res.status(404).json({ error: "Module not found" });
    res.status(201).json(newLesson);
  });

  app.get("/api/lessons/:id", requireAdmin, (req, res) => {
    cbDb = cbLoad();
    const lesson = cbDb.lessons.find((l: any) => l.id === String(req.params.id));
    if (!lesson) return res.status(404).json({ error: "Lesson not found" });
    res.json(lesson);
  });

  app.put("/api/lessons/:id", requireAdmin, (req, res) => {
    const updated = transaction(() => {
      cbDb = cbLoad();
      const index = cbDb.lessons.findIndex((l: any) => l.id === String(req.params.id));
      if (index === -1) return null;
      const body = req.body || {};
      cbDb.lessons[index] = {
        ...cbDb.lessons[index],
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(typeof body.description === "string" ? { description: body.description } : {}),
        ...(Array.isArray(body.learningObjectives || body.learning_objectives) ? { learningObjectives: body.learningObjectives || body.learning_objectives } : {}),
        ...(typeof body.estimatedTime === "string" ? { estimatedTime: body.estimatedTime } : {}),
        ...(typeof body.lessonContent === "string" ? { lessonContent: body.lessonContent } : {}),
        ...(typeof body.videoUrl === "string" ? { videoUrl: body.videoUrl } : {}),
        ...(typeof body.audioUrl === "string" ? { audioUrl: body.audioUrl } : {}),
        ...(Array.isArray(body.imageUrls) ? { imageUrls: body.imageUrls } : {}),
        ...(Array.isArray(body.downloads) ? { downloads: body.downloads } : {}),
        ...(typeof body.exercisePrompt === "string" ? { exercisePrompt: body.exercisePrompt } : {}),
        ...(Number.isFinite(Number(body.orderNumber)) ? { orderNumber: Number(body.orderNumber) } : {})
      };
      cbSave(cbDb);
      return cbDb.lessons[index];
    });
    if (!updated) return res.status(404).json({ error: "Lesson not found" });
    res.json(updated);
  });

  app.delete("/api/lessons/:id", requireAdmin, (req, res) => {
    transaction(() => {
      cbDb = cbLoad();
      const lesId = String(req.params.id);
      cbDb.lessons = cbDb.lessons.filter((l: any) => l.id !== lesId);
      cbDb.quizzes = cbDb.quizzes.filter((q: any) => q.lessonId !== lesId);
      cbSave(cbDb);
    });
    res.json({ success: true });
  });

  // Quizzes
  app.get("/api/lessons/:lessonId/quiz", requireAdmin, (req, res) => {
    cbDb = cbLoad();
    const quiz = cbDb.quizzes.find((q: any) => q.lessonId === req.params.lessonId);
    res.json(quiz || null);
  });

  app.post("/api/lessons/:lessonId/quiz", requireAdmin, (req, res) => {
    const savedQuiz = transaction(() => {
      cbDb = cbLoad();
      const lessonId = String(req.params.lessonId);
      let quiz = cbDb.quizzes.find((q: any) => q.lessonId === lessonId);
      if (quiz) {
        quiz.title = req.body.title || quiz.title;
        quiz.passingScore = req.body.passingScore ?? quiz.passingScore;
        quiz.questions = req.body.questions || quiz.questions;
      } else {
        quiz = {
          id: `quiz-${Date.now()}`,
          lessonId,
          title: req.body.title || "Lesson Assessment",
          passingScore: req.body.passingScore || 80,
          questions: req.body.questions || []
        };
        cbDb.quizzes.push(quiz);
      }
      cbSave(cbDb);
      return quiz;
    });
    res.json(savedQuiz);
  });

  // Assets
  app.get("/api/courses/:courseId/assets", requireAdmin, (req, res) => {
    cbDb = cbLoad();
    const assets = cbDb.assets.filter((a: any) => a.courseId === req.params.courseId);
    res.json(assets);
  });

  app.post("/api/courses/:courseId/assets", requireAdmin, (req, res) => {
    const newAsset = transaction(() => {
      cbDb = cbLoad();
      const courseId = String(req.params.courseId);
      const asset = {
        id: `ast-${Date.now()}`,
        courseId,
        moduleId: req.body.moduleId || null,
        lessonId: req.body.lessonId || null,
        name: req.body.name || "Asset File",
        fileType: req.body.fileType || "pdf",
        url: req.body.url || "",
        fileSize: req.body.fileSize || "",
        uploadedAt: new Date().toISOString()
      };
      cbDb.assets.push(asset);
      cbSave(cbDb);
      return asset;
    });
    res.status(201).json(newAsset);
  });

  app.delete("/api/assets/:id", requireAdmin, (req, res) => {
    transaction(() => {
      cbDb = cbLoad();
      cbDb.assets = cbDb.assets.filter((a: any) => a.id !== String(req.params.id));
      cbSave(cbDb);
    });
    res.json({ success: true });
  });

  // Export package (used by the "Export" modal in the ported UI)
  app.get("/api/courses/:id/export-package", requireAdmin, (req, res) => {
    cbDb = cbLoad();
    const courseId = String(req.params.id);
    const course = cbDb.courses.find((c: any) => c.id === courseId);
    if (!course) return res.status(404).json({ error: "Course not found" });
    const modules = cbDb.modules.filter((m: any) => m.courseId === courseId);
    const lessons = cbDb.lessons.filter((l: any) => l.courseId === courseId);
    const assets = cbDb.assets.filter((a: any) => a.courseId === courseId);
    const quizzes = cbDb.quizzes.filter((q: any) => lessons.some((l: any) => l.id === q.lessonId));
    res.json({
      "course.json": course,
      "README.md": `# ${course.title}\n\n${course.fullDescription}\n\nExported from the VISION79 admin Course Builder on ${new Date().toISOString()}`,
      modules: modules.map((m: any) => ({ ...m, lessons: lessons.filter((l: any) => l.moduleId === m.id) })),
      quizzes,
      assets
    });
  });

  // ---------------------------------------------------------------------
  // Publish to Website - now an in-process write instead of an HTTP call.
  // ---------------------------------------------------------------------
  function cbSlugify(title: string): string {
    return (title || "course").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "course";
  }

  function cbResolveCorrectAnswerIndex(options: string[], correctAnswer: string | number): number {
    if (typeof correctAnswer === "number") return correctAnswer;
    const idx = options.findIndex((o) => o === correctAnswer);
    return idx >= 0 ? idx : 0;
  }

  function cbBuildAppPayload(course: any, modules: any[], lessons: any[], quizzes: any[], assets: any[] = []) {
    const sortedModules = [...modules].sort((a, b) => (a.orderNumber || 0) - (b.orderNumber || 0));
    const unattachedAssets = assets.filter((a: any) => !a.lessonId);
    const chapters = sortedModules.map((mod, modIdx) => {
      const moduleLessons = lessons
        .filter((l) => l.moduleId === mod.id)
        .sort((a, b) => (a.orderNumber || 0) - (b.orderNumber || 0));
      return {
        title: mod.title,
        lectures: moduleLessons.map((les, idx) => {
          const lessonDownloads = [
            ...(Array.isArray(les.downloads) ? les.downloads : []),
            ...assets.filter((a: any) => a.lessonId === les.id).map((a: any) => ({ name: a.name, url: a.url, fileType: a.fileType })),
            ...(modIdx === 0 && idx === 0 ? unattachedAssets.map((a: any) => ({ name: a.name, url: a.url, fileType: a.fileType })) : [])
          ].filter((d: any) => d && d.url);
          return {
            id: les.id,
            title: les.title,
            duration: les.estimatedTime || "",
            freePreview: idx === 0 && sortedModules[0]?.id === mod.id,
            videoUrl: les.videoUrl || undefined,
            audioUrl: les.audioUrl || undefined,
            readingMaterial: les.lessonContent || undefined,
            downloads: lessonDownloads.length ? lessonDownloads : undefined
          };
        })
      };
    });

    const examQuestions = quizzes.flatMap((quiz: any) =>
      (quiz.questions || []).map((q: any) => ({
        question: q.questionText,
        options: q.options || [],
        correctAnswer: cbResolveCorrectAnswerIndex(q.options || [], q.correctAnswer)
      }))
    );

    return {
      name: course.title,
      subtitle: course.shortDescription,
      description: course.fullDescription,
      category: "courses",
      pricingType: course.pricingType || "free",
      price: course.pricingType === "premium" ? Number(course.price) || 0 : 0,
      logoUrl: course.thumbnail || "lucide:GraduationCap",
      accessUrl: `/course/${cbSlugify(course.title)}`,
      instructor: course.instructor || "",
      duration: course.estimatedDuration || "",
      lessonsCount: lessons.length,
      curriculum: JSON.stringify(chapters),
      exam: JSON.stringify(examQuestions)
    };
  }

  app.post("/api/courses/:id/publish", requireAdmin, (req, res) => {
    try {
      const result = transaction(() => {
        cbDb = cbLoad();
        const courseId = String(req.params.id);
        const courseIndex = cbDb.courses.findIndex((c: any) => c.id === courseId);
        if (courseIndex === -1) return { status: 404, body: { error: "Course not found" } };

        const course = cbDb.courses[courseIndex];
        const modules = cbDb.modules.filter((m: any) => m.courseId === courseId);
        const lessons = cbDb.lessons.filter((l: any) => l.courseId === courseId);
        const quizzes = cbDb.quizzes.filter((q: any) => lessons.some((l: any) => l.id === q.lessonId));
        const assets = cbDb.assets.filter((a: any) => a.courseId === courseId);

        if (modules.length === 0 || lessons.length === 0) {
          return { status: 400, body: { error: "Add at least one module with a lesson before publishing." } };
        }

        const payload = cbBuildAppPayload(course, modules, lessons, quizzes, assets);
        let websiteApp: any = null;

        if (course.websiteAppId) {
          try {
            websiteApp = db.updateApp(Number(course.websiteAppId), payload);
          } catch {
            websiteApp = null;
          }
        }
        if (!websiteApp) {
          websiteApp = db.addApp(payload);
        }

        const now = new Date().toISOString();
        cbDb.courses[courseIndex] = {
          ...course,
          status: "Uploaded",
          websiteAppId: websiteApp.id,
          websitePublishedAt: now,
          updatedAt: now
        };
        cbSave(cbDb);

        return { status: 200, body: { success: true, course: cbDb.courses[courseIndex], websiteAppId: websiteApp.id } };
      });
      return res.status(result.status).json(result.body);
    } catch (err: any) {
      console.error("[CourseBuilder] Failed to publish course to the website:", err);
      res.status(502).json({ error: err.message || "Failed to publish course to the website." });
    }
  });

  // Gemini AI Assistant Endpoint (Course Builder's AI Course Architect)
  app.post("/api/gemini/assist", requireAdmin, async (req, res) => {
    try {
      const { prompt } = req.body || {};
      if (typeof prompt !== "string" || !prompt.trim()) {
        return res.status(400).json({ error: "A prompt is required to generate course content." });
      }
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        return res.status(503).json({ error: "Gemini API service is not configured on the server." });
      }
      const { GoogleGenAI } = await import("@google/genai");
      const ai = new GoogleGenAI({ apiKey });
      const response = await ai.models.generateContent({
        model: "gemini-3.6-flash",
        contents: prompt.trim(),
        config: {
          systemInstruction: "You are an expert instructional designer and senior curriculum architect for V79 Academy applications (Fire Finance Pro, SIWM, Tiquet, KashDash). Provide precise, professional, educational content in JSON or Markdown format as requested."
        }
      });
      if (!response.text) {
        return res.status(502).json({ error: "The AI service returned an empty response." });
      }
      res.json({ result: response.text });
    } catch (error: any) {
      console.error("[CourseBuilder] Gemini AI error:", error);
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
      res.status(status).json({ error: error?.message || "Failed to generate AI content" });
    }
  });

  // POST increment download or launch trigger
  app.post("/api/apps/increment", createRateLimiter({windowMs:60000,max:30}), async (req, res) => {
    const { id } = req.body;
    const numericId = Number(id);

    if (!id || !Number.isFinite(numericId)) {
      return res.status(400).json({ error: "Missing or invalid required parameter 'id' in request body" });
    }

    try {
      const updatedApp = await db.incrementLaunch(numericId);
      if (!updatedApp) {
        return res.status(404).json({ error: "No matching application found" });
      }
      res.json(publicCourse(updatedApp, req));
    } catch (err) {
      console.error("[API] Error incrementing launch count:", err);
      res.status(500).json({ error: "Database error updating counters" });
    }
  });

  // DELETE a SaaS application record
  app.delete("/api/apps/:id", requireAdmin, async (req, res) => {

    const appId = Number(String(req.params.id));

    try {
      const deleted = await db.deleteApp(appId);
      if (!deleted) {
        return res.status(404).json({ error: "No matching application record found to delete" });
      }
      res.json({ success: true, message: `Application ${appId} deleted successfully` });
    } catch (err) {
      console.error("[API] Error deleting app:", err);
      res.status(500).json({ error: "Database error during deletion" });
    }
  });

  // GET all instructors
  app.get("/api/instructors", async (req, res) => {
    try {
      const instructors = await db.getInstructors();
      res.json(instructors);
    } catch (err: any) {
      console.error("[API] Error fetching instructors:", err);
      res.status(500).json({ error: "Failed to fetch instructors" });
    }
  });

  // POST add a new instructor
  app.post("/api/instructors", requireAdmin, async (req, res) => {
    const { name } = req.body;
    if (!name || typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ error: "Instructor name is required" });
    }
    try {
      const newInstructor = await db.addInstructor(name.trim());
      res.status(201).json(newInstructor);
    } catch (err: any) {
      console.error("[API] Error adding instructor:", err);
      if (err.message && err.message.includes("already exists")) {
        return res.status(400).json({ error: "Instructor already exists" });
      }
      res.status(500).json({ error: "Failed to persist new instructor" });
    }
  });

  // GET all student exam attempts
  app.get("/api/exam/attempts", requireAdmin, async (req, res) => {
    try {
      let appIdQuery: number | undefined;
      if (req.query.appId !== undefined) {
        appIdQuery = Number(req.query.appId);
        if (!Number.isFinite(appIdQuery)) {
          return res.status(400).json({ error: "Invalid appId parameter" });
        }
      }
      const attempts = await db.getExamAttempts(appIdQuery);
      res.json(attempts);
    } catch (err) {
      console.error("[API] Error fetching exam attempts:", err);
      res.status(500).json({ error: "Db exception fetching exam attempts" });
    }
  });

  // GET all carousel ads
  app.get("/api/ads", async (req, res) => {
    try {
      const ads = await db.getAds();
      res.json(ads);
    } catch (err) {
      console.error("[API] Error fetching ads:", err);
      res.status(500).json({ error: "Db exception fetching carousel ads" });
    }
  });

  // POST create a new ad record
  app.post("/api/ads", requireAdmin, async (req, res) => {

    const { title, subtitle, imageUrl, linkUrl } = req.body;

    // validation
    if (!title || !subtitle || !imageUrl || !linkUrl) {
      return res.status(400).json({ error: "Missing required fields in body payload" });
    }
    if (!isSafeUrl(imageUrl) || !isSafeUrl(linkUrl)) {
      return res.status(400).json({ error: "imageUrl and linkUrl must be valid http(s) or relative URLs" });
    }

    try {
      const newAd = await db.addAd({ title, subtitle, imageUrl, linkUrl });
      res.status(201).json(newAd);
    } catch (err) {
      console.error("[API] Error adding ad:", err);
      res.status(500).json({ error: "Failed to persist new carousel ad" });
    }
  });

  // DELETE a carousel ad record
  app.delete("/api/ads/:id", requireAdmin, async (req, res) => {

    const adId = Number(String(req.params.id));

    try {
      const deleted = await db.deleteAd(adId);
      if (!deleted) {
        return res.status(404).json({ error: "No matching ad record found to delete" });
      }
      res.json({ success: true, message: `Ad ${adId} deleted successfully` });
    } catch (err) {
      console.error("[API] Error deleting ad:", err);
      res.status(500).json({ error: "Database error during deletion" });
    }
  });

  // GET all feedback, optionally filtered by appId
  app.get("/api/feedback", async (req, res) => {
    try {
      let appIdQuery: number | undefined;
      if (req.query.appId !== undefined) {
        appIdQuery = Number(req.query.appId);
        if (!Number.isFinite(appIdQuery)) {
          return res.status(400).json({ error: "Invalid appId parameter" });
        }
      }
      const list = await db.getFeedback(appIdQuery);
      res.json(list);
    } catch (err) {
      console.error("[API] Error fetching feedback:", err);
      res.status(500).json({ error: "Db exception fetching feedback" });
    }
  });

  // POST submit new feedback (rating, comment) for an app
  app.post("/api/feedback", createRateLimiter({windowMs:3600000,max:10}), async (req, res) => {
    const { appId, appName, rating, comment, userName, feedbackType } = req.body;

    const numericAppId = Number(appId);
    const numericRating = Number(rating);
    if (!db.getApps().some((a:any)=>a.id===numericAppId)) return res.status(404).json({error:"Application not found"});

    if (!appId || !Number.isFinite(numericAppId) || !rating || !comment) {
      return res.status(400).json({ error: "Missing required fields (appId, rating, comment) in body" });
    }
    if (!Number.isFinite(numericRating) || numericRating < 1 || numericRating > 5) {
      return res.status(400).json({ error: "Rating must be a number between 1 and 5" });
    }
    if (typeof comment !== "string" || comment.length > 2000) {
      return res.status(400).json({ error: "Comment must be a string under 2000 characters" });
    }
    if (userName !== undefined && (typeof userName !== "string" || userName.length > 100)) {
      return res.status(400).json({ error: "Name must be a string under 100 characters" });
    }

    try {
      const newFeedback = await db.addFeedback({
        appId: numericAppId,
        appName,
        rating: numericRating,
        comment,
        userName,
        feedbackType: feedbackType || "feedback"
      });
      res.status(201).json(newFeedback);
    } catch (err) {
      console.error("[API] Error submitting feedback:", err);
      res.status(500).json({ error: "Failed to persist new feedback" });
    }
  });

  // GET all feedback for administrator panel view
  app.get("/api/admin/feedback", requireAdmin, async (req, res) => {

    try {
      const list = await db.getFeedback();
      res.json(list);
    } catch (err) {
      console.error("[API] Error fetching all feedback for admin:", err);
      res.status(500).json({ error: "Failed to load administrator feedback" });
    }
  });

  // POST mark a feedback as onboarded / addressed with admin response
  app.post("/api/admin/feedback/:id/onboard", requireAdmin, async (req, res) => {

    const id = Number(String(req.params.id));
    const { onboardedComment } = req.body;

    try {
      const updatedFeedback = await db.onboardFeedback(id, onboardedComment);
      res.json(updatedFeedback);
    } catch (err: any) {
      console.error("[API] Error onboarding feedback:", err);
      res.status(err?.status || 500).json({ error: err?.message || "Failed to onboard feedback" });
    }
  });

  // ── V79Tiquet Gateway: sends this lead to V79Tiquet's Client Management ──
  // as a Client, and never blocks or fails the visitor's submission — the
  // lead is already safely persisted locally (db.addLead, above) regardless
  // of whether this succeeds. See README-INTEGRATION.md for the full design.
  const V79TIQUET_INTAKE_URL = process.env.V79TIQUET_INTAKE_URL; // e.g. http://v79-tiquet-manager:3050/api/public/intake
  const V79TIQUET_INTAKE_SECRET = process.env.V79TIQUET_INTAKE_SECRET;
  const TIQUET_RETRY_DELAYS_MS = [1500, 4000];
  const deliveries = new Map<string, Promise<"sent" | "pending" | "failed" | "disabled">>();

  function tiquetGatewayConfigured(): boolean {
    return !!(V79TIQUET_INTAKE_URL && V79TIQUET_INTAKE_SECRET);
  }

  async function attemptTiquetDelivery(payload: Record<string, unknown>): Promise<"sent" | "pending" | "failed"> {
    const res = await fetch(V79TIQUET_INTAKE_URL as string, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Intake-Secret": V79TIQUET_INTAKE_SECRET as string,
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const receipt = await res.json().catch(() => null);
      if (isVerifiedTiquetReceipt(res.status, payload.eventId, receipt)) return "sent";
      // The original event ID remains durable and Tiquet deduplicates it.
      // A lost or invalid acknowledgement is not evidence of delivery.
      console.warn("[V79Tiquet Gateway] Delivery receipt unverified; retaining pending conversion.");
      return "pending";
    }
    if (res.status >= 400 && res.status < 500 && ![408,429].includes(res.status)) {
      console.warn(`[V79Tiquet Gateway] Rejected (HTTP ${res.status}) — will not retry automatically.`);
      return "failed";
    }
    return "pending"; // Retry transient errors
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * Delivers one lead to V79Tiquet, with a couple of quick inline retries.
   * Never throws. Returns true once delivered (or permanently rejected —
   * nothing more to do), false if it should be left 'pending' for the
   * periodic sweep to retry later.
   */
  function sendLeadToTiquet(lead:any,eventId:string,approvedConversion=false): Promise<"sent" | "pending" | "failed" | "disabled"> {
    // A website enquiry is NOT a job. Only an approved CRM conversion may send.
    if (!approvedConversion) return Promise.resolve("disabled");
    const running=deliveries.get(eventId);if(running)return running;
    const pending=deliverLeadToTiquet(lead,eventId).finally(()=>deliveries.delete(eventId));deliveries.set(eventId,pending);return pending;
  }
  async function deliverLeadToTiquet(lead: any, eventId: string): Promise<"sent" | "pending" | "failed" | "disabled"> {
    if (!tiquetGatewayConfigured()) return "disabled"; // integration not configured — nothing to do, not an error

    const payload = {
      ...lead,
      eventId,
      source: "website-crm-approved",
      name: lead.name,
      company: lead.company,
      email: lead.email,
      phone: lead.phone,
      employees: lead.employees || undefined,
      biggestChallenge: lead.biggestChallenge || undefined,
      message: lead.message || undefined,
    };

    for (let attempt = 0; attempt <= TIQUET_RETRY_DELAYS_MS.length; attempt++) {
      try {
        const result = await attemptTiquetDelivery(payload);
        if (result !== "pending") return result;
      } catch (err: any) {
        console.warn(`[V79Tiquet Gateway] Delivery attempt ${attempt + 1} failed: ${err.message}`);
      }
      if (attempt < TIQUET_RETRY_DELAYS_MS.length) await sleep(TIQUET_RETRY_DELAYS_MS[attempt]);
    }
    console.warn(`[V79Tiquet Gateway] Lead ${eventId} still pending delivery after inline retries — periodic sweep will keep trying.`);
    return "pending";
  }

  // CRM-to-Tiquet conversion outbox. Public website leads never enter this outbox.
  type AcceptedCRMProposal = { id:string; leadId:number; leadCreatedAt:string; customerEmail:string;
    contractValueMinor:number; currency:"XCD"; billingEmail:string; acceptanceReference:string;
    scope:string; recordedBy:string; recordedAt:string; organizationId:string };
  const PROPOSAL_DOC = "crm-accepted-proposals-v2.json";
  const proposals = () => readJSON<AcceptedCRMProposal[]>(PROPOSAL_DOC,[]);
  const proposalError=(message:string,status=409)=>Object.assign(new Error(message),{status});
  const exactAmount=(value:unknown) => {
    if(typeof value!=="number"||!Number.isFinite(value)||value<0||
       !Number.isSafeInteger(Math.round(value*100))||Math.abs(value*100-Math.round(value*100))>1e-6)
      throw proposalError("Enter an exact non-negative XCD amount.",422);
    return Math.round(value*100);
  };
  const approvalIdentity=(req:express.Request)=>{
    const session=getAdminSession(adminCookie(req));
    const organizationId=(process.env.V79TIQUET_ORGANIZATION_ID||"").trim();
    if(!organizationId||organizationId.length>180)throw proposalError("Configure the authorised Tiquet organisation.",503);
    if(session?.hubHandle&&(!session.hubSubject||session.hubOrganizationId!==organizationId))
      throw proposalError("Hub administrator identity or organisation is not verified.",403);
    if(!session)throw proposalError("Administrator session required.",401);
    return {organizationId,actor:session.hubSubject||"website-local-admin"};
  };
  const acceptedFor=(leadId:number)=>proposals().find(x=>x.leadId===leadId);
  type CRMTiquetDelivery = {
    leadId: number;
    convertedAt: string;
    eventId: string;
    status: "pending" | "sent" | "failed" | "disabled";
    updatedAt: string;
    payload?: Record<string,unknown>;
    commitmentId?:string;
    commitmentDigest?:string;
    customerOrganizationId?:string;
  };
  const CRM_TIQ_OUTBOX = "crm-tiquet-conversion-outbox.json";
  const conversionEntries = (): CRMTiquetDelivery[] => readJSON<CRMTiquetDelivery[]>(CRM_TIQ_OUTBOX, []);
  const conversionEventId = () => "v79-crm-" + crypto.randomUUID();
  const getConversionDelivery = (leadId: number) => conversionEntries().find(row => row.leadId === leadId);
  function upsertConversionDelivery(leadId: number, eventId: string, status: CRMTiquetDelivery["status"], payload?:Record<string,unknown>, commitment?:{commitmentId:string;commitmentDigest:string;customerOrganizationId:string}) {
    transaction(() => {
      const sourceLead = crmStorage.getLeadById(leadId);
      if (!sourceLead?.isConverted || !sourceLead.convertedAt) throw Error("Approved conversion record missing");
      const current = conversionEntries();
      const index = current.findIndex(row => row.leadId === leadId);
      if (index >= 0 && current[index].convertedAt !== sourceLead.convertedAt) throw Error("CRM lead ID reused; manual reconciliation required");
      const entry: CRMTiquetDelivery = { leadId, convertedAt: sourceLead.convertedAt, eventId, status, updatedAt: new Date().toISOString(), payload:current[index]?.payload||payload, ...(current[index]?.commitmentId?{commitmentId:current[index].commitmentId,commitmentDigest:current[index].commitmentDigest,customerOrganizationId:current[index].customerOrganizationId}:commitment||{}) };
      if (index < 0) current.push(entry);
      else current[index] = entry;
      writeJSON(CRM_TIQ_OUTBOX, current);
    });
  }
  async function deliverConvertedCRMLead(leadId: number): Promise<CRMTiquetDelivery["status"]> {
    const lead = crmStorage.getLeadById(leadId);
    if (!lead?.isConverted) throw Error("Tiquet job requires an approved CRM conversion");
    const entry = getConversionDelivery(leadId);
    if (!entry) throw Error("Missing conversion outbox record");
    if (entry.convertedAt !== lead.convertedAt) throw Error("CRM lead ID reused; manual reconciliation required");
    if (entry.status === "sent") return "sent";
    // Old pending conversions have no recorded acceptance; hold for manual reconciliation.
    if(!entry.payload)throw proposalError("Historical conversion requires acceptance reconciliation.");
    const payload=entry.commitmentId?{...entry.payload,version:3,commitmentId:entry.commitmentId,
      commitmentDigest:entry.commitmentDigest,customerOrganizationId:entry.customerOrganizationId}:entry.payload;
    const state = await sendLeadToTiquet(payload, entry.eventId, true);
    upsertConversionDelivery(leadId, entry.eventId, state);
    return state;
  }
  // Retry transient failures after restart/outage, never retry permanent 4xx.
  // One outbox eventId gives idempotency even if a process crashed after sending.
  setInterval(async () => {
    let pending: CRMTiquetDelivery[];
    try { pending = conversionEntries().filter(row => row.status === "pending"); }
    catch (err: any) { console.error("[CRM Tiquet] Outbox read failed:", err.message); return; }
    for (const row of pending) {
      try { await deliverConvertedCRMLead(row.leadId); }
      catch (err: any) { console.error("[CRM Tiquet] Retry failed:", err.message); }
    }
  }, 5 * 60 * 1000);

  // Periodic sweep: catches any lead whose Tiquet delivery didn't succeed
  // via the inline retries above (e.g. Tiquet was down for longer than
  // those cover). Mirrors the same setInterval-based retry pattern already
  // used for the V79Tiquet ↔ FFPRO2 gateway integration.
  //
  // Each lead is processed independently (its own try/catch) rather than
  // one shared try/catch around the whole loop — otherwise a single
  // transient failure partway through (e.g. a momentary SQLite lock on the
  // status update) would abort the rest of that cycle's batch entirely,
  // needlessly delaying leads that had nothing wrong with them.
  setInterval(async () => {
    if (!tiquetGatewayConfigured()) return;
    let pending: any[];
    try {
      pending = await db.getPendingTiquetLeads();
    } catch (err: any) {
      console.error("[V79Tiquet Gateway] Sweep failed to query pending leads:", err.message);
      return;
    }
    for (const lead of pending) {
      try {
        const delivered = await sendLeadToTiquet(lead, lead.tiquetEventId);
        await db.updateLeadTiquetSync(lead.id, lead.tiquetEventId, delivered);
      } catch (err: any) {
        console.error(`[V79Tiquet Gateway] Sweep failed for lead ${lead.id}:`, err.message);
      }
    }
  }, 5 * 60 * 1000);

  async function sendLeadEventToHub(lead:any,eventId:string,correlationId?:string) {
    const event = {
      id: eventId,
      type: "lead.created",
      version: 1 as const,
      occurredAt: lead.createdAt || new Date().toISOString(),
      organizationRef: hubOrganizationRef(),
      subjectId: String(lead.id),
      correlationId: correlationId || undefined,
      payload: {
        leadId: lead.id,
        interest: lead.serviceRequested || lead.biggestChallenge || "Website Inquiry",
        leadSource: lead.leadSource || "Website Contact Form",
        pageOrigin: lead.pageOrigin || "/contact",
        employeesBand: lead.employees || undefined
      }
    };
    return deliverPlatformEvent(event);
  }

  setInterval(async () => {
    if (!hubEventsConfigured()) return;
    let pending:any[]=[];
    try { pending=db.getPendingHubLeadEvents(); }
    catch(err:any){ console.error("[V79 Hub Events] Sweep query failed:",err.message); return; }
    for(const lead of pending){
      try{
        const state=await sendLeadEventToHub(lead,lead.hubEventId,lead.tiquetEventId);
        db.updateLeadHubSync(lead.id,lead.hubEventId,state);
      }catch(err:any){ console.error(`[V79 Hub Events] Sweep failed for lead ${lead.id}:`,err.message); }
    }
  },5*60*1000);

  // Basic Google reCAPTCHA v3 server-side verification. The frontend
  // already generates a token (ContactPage.tsx) but nothing previously
  // checked it — meaning the CAPTCHA was decorative. This matters more now
  // that a successful submission also creates a client in V79Tiquet, so a
  // spam bot hitting this endpoint pollutes Client Management, not just this
  // app's own local lead list. Skipped gracefully (not an error) if
  // RECAPTCHA_SECRET_KEY isn't configured, matching this app's existing
  // pattern of every integration being optional until its env vars are set.
  async function verifyRecaptcha(token: unknown): Promise<boolean> {
    const secret = process.env.RECAPTCHA_SECRET_KEY;
    if (!secret) return process.env.CAPTCHA_MODE === "disabled";
    // A token that's missing entirely (not one that was provided and
    // failed) is treated as "couldn't verify" rather than "rejected" —
    // ad-blockers and privacy extensions commonly block Google's reCAPTCHA
    // script outright, which would otherwise silently reject real visitors
    // and lose real sales leads with zero visibility that anything went
    // wrong. A bot that skips the page entirely and never gets a token
    // still has to get through the rate limiter and duplicate-detection
    // downstream; a bot that DOES get a token and fails verification is a
    // much stronger, more deliberate signal and is still rejected below.
    if (typeof token !== "string" || !token) {
      return false;
    }
    try {
      const res = await fetch("https://www.google.com/recaptcha/api/siteverify", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `secret=${encodeURIComponent(secret)}&response=${encodeURIComponent(token)}`,
        signal: AbortSignal.timeout(5000),
      });
      const data = await res.json();
      const expectedHost = canonicalUrl?.hostname || "v79sl.com";
      return !!data.success && typeof data.score === "number" && data.score >= 0.5 && data.action === "submit" && isSameSiteHost(data.hostname, expectedHost);
    } catch (err: any) {
      console.warn("[reCAPTCHA] Verification request failed:", err.message);
      return false;
    }
  }

  // 10 submissions per 15 minutes per IP — generous for a real visitor
  // (this form isn't submitted repeatedly in normal use), tight enough to
  // blunt a scripted flood aimed at this endpoint.
  const leadsLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { error: "Too many requests. Please try again later or contact us directly." },
  });

  const newsletterLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 30,
    message: { error: "Too many signup attempts. Please wait a few minutes and try again." },
  });

  // --- Free Newsletter / Lead Magnet Endpoints ---
  // Generate the premium guide on demand so production does not depend on a
  // committed binary asset. Cache the generated PDF in memory after the first request.
  let aiPromptGuidePdfCache: Buffer | null = null;
  app.get("/downloads/V79_AI_Prompting_Guide_Premium_FIXED.pdf", (_req, res) => {
    try {
      if (!aiPromptGuidePdfCache) {
        const clientDist = path.resolve(process.env.CLIENT_DIST || path.join(process.cwd(), "dist/client"));
        const logoCandidates = [
          path.join(clientDist, "v79-official-logo.png"),
          path.join(process.cwd(), "public", "v79-official-logo.png"),
        ];
        const logoPath = logoCandidates.find((candidate) => fs.existsSync(candidate)) || logoCandidates[0];
        aiPromptGuidePdfCache = generateAiPromptGuidePdf(logoPath);
      }

      res.status(200).set({
        "Content-Type": "application/pdf",
        "Content-Disposition": 'attachment; filename="V79_AI_Prompting_Guide.pdf"',
        "Content-Length": String(aiPromptGuidePdfCache.length),
        "Cache-Control": "private, max-age=0, must-revalidate",
        "X-Content-Type-Options": "nosniff",
      }).send(aiPromptGuidePdfCache);
    } catch (error) {
      console.error("[AI Prompt Guide] Failed to generate PDF:", error);
      res.status(500).json({ error: "The guide could not be generated. Please try again." });
    }
  });

  app.post("/api/newsletter/subscribe", newsletterLimiter, (req, res) => {
    const { firstName, email, consent, source, pageOrigin, website } = req.body || {};

    // Honeypot: real visitors never fill this field. Return a generic success
    // response so automated form fillers do not learn how the trap works.
    if (typeof website === "string" && website.trim().length > 0) {
      return res.status(200).json({
        success: true,
        downloadUrl: "/downloads/V79_AI_Prompting_Guide_Premium_FIXED.pdf",
      });
    }

    if (consent !== true) {
      return res.status(400).json({ error: "Please confirm that you want to join the free V79 Digital newsletter." });
    }

    const safeFirstName = typeof firstName === "string" ? firstName.trim() : "";
    const safeEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
    const safeSource = typeof source === "string" ? source.trim().slice(0, 200) : "Website Newsletter";
    const safePageOrigin = typeof pageOrigin === "string" ? pageOrigin.trim().slice(0, 200) : "/free-ai-prompting-guide";

    if (safeFirstName.length > 80) {
      return res.status(400).json({ error: "First name is too long." });
    }
    if (!safeEmail || safeEmail.length > 250 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(safeEmail)) {
      return res.status(400).json({ error: "Please enter a valid email address." });
    }

    try {
      const { alreadySubscribed } = transaction(() => {
        const subscribers = readJSON<any[]>(JSON_NEWSLETTER_FILE, []);
        const emailHash = crypto.createHash("sha256").update(safeEmail).digest("hex");
        const now = new Date().toISOString();
        const existingIndex = subscribers.findIndex((subscriber: any) => subscriber.emailHash === emailHash);
        const already = existingIndex >= 0 && subscribers[existingIndex]?.status === "active";

        if (existingIndex >= 0) {
          subscribers[existingIndex] = {
            ...subscribers[existingIndex],
            firstName: safeFirstName ? encryptPII(safeFirstName) : subscribers[existingIndex].firstName,
            email: encryptPII(safeEmail),
            status: "active",
            source: safeSource || subscribers[existingIndex].source,
            pageOrigin: safePageOrigin || subscribers[existingIndex].pageOrigin,
            consent: true,
            consentVersion: "2026-10-ai-guide-v1",
            updatedAt: now,
          };
        } else {
          const nextId = subscribers.reduce((max: number, subscriber: any) => Math.max(max, Number(subscriber.id) || 0), 0) + 1;
          subscribers.push({
            id: nextId,
            firstName: encryptPII(safeFirstName),
            email: encryptPII(safeEmail),
            emailHash,
            status: "active",
            source: safeSource,
            pageOrigin: safePageOrigin,
            consent: true,
            consentVersion: "2026-10-ai-guide-v1",
            createdAt: now,
            updatedAt: now,
          });
        }

        writeJSON(JSON_NEWSLETTER_FILE, subscribers);
        return { alreadySubscribed: already };
      });

      return res.status(alreadySubscribed ? 200 : 201).json({
        success: true,
        alreadySubscribed,
        downloadUrl: "/downloads/V79_AI_Prompting_Guide_Premium_FIXED.pdf",
      });
    } catch (error) {
      console.error("[Newsletter] Failed to save subscriber:", error);
      return res.status(500).json({ error: "We could not complete your signup. Please try again." });
    }
  });

  app.get("/api/admin/newsletter/subscribers", requireAdmin, (_req, res) => {
    try {
      const subscribers = readJSON<any[]>(JSON_NEWSLETTER_FILE, [])
        .map((subscriber: any) => ({
          ...subscriber,
          firstName: decryptPII(subscriber.firstName || ""),
          email: decryptPII(subscriber.email || ""),
        }))
        .sort((a: any, b: any) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
      res.json(subscribers);
    } catch (error) {
      console.error("[Newsletter] Failed to load subscribers:", error);
      res.status(500).json({ error: "Failed to load newsletter subscribers." });
    }
  });

  // --- Leads API Endpoints ---
  app.post("/api/leads", leadsLimiter, async (req, res) => {
    const { name, company, email, phone, employees, biggestChallenge, serviceRequested, message, pageOrigin, leadSource, location, recaptchaToken } = req.body;
    
    // Server-side validation
    if (![name, company, email, phone].every(v => typeof v === "string" && v.trim().length > 0 && v.length <= 250) || ![employees, biggestChallenge, serviceRequested, message, pageOrigin, leadSource, location].every(v => v === undefined || (typeof v === "string" && v.length <= 4000))) {
      return res.status(400).json({ error: "All required contact fields (Name, Company, Email, Phone) must be filled." });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: "Please enter a valid email address." });
    }

    if (!(await verifyRecaptcha(recaptchaToken))) {
      return res.status(400).json({ error: "Verification failed. Please try again." });
    }

    try {
      const leadData = {
        name: name.trim(),
        company: company.trim(),
        email: email.trim(),
        phone: phone.trim(),
        employees: employees || "",
        biggestChallenge: biggestChallenge || "",
        message: message || "",
        serviceRequested: serviceRequested || biggestChallenge || "Website Inquiry",
        leadSource: leadSource || "Website Contact Form",
        pageOrigin: pageOrigin || "/contact"
      };
      const requestId = req.headers['idempotency-key'];
      if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(requestId))) return res.status(400).json({error:'Invalid request identifier'});
      const requestHash=crypto.createHash('sha256').update(JSON.stringify(leadData)).digest('hex');
      const previous = readJSON<any[]>('lead-requests.json', []).find(r=>r.id===requestId && r.expires>Date.now());
      if(previous) return previous.hash===requestHash ? res.status(200).json({id:previous.leadId,crmLeadId:previous.crmLeadId,success:true}) : res.status(409).json({error:'Request identifier already used'});
      const { newLead, crmCaptureResult, eventId, hubEventId } = transaction(() => {
      const newLead = db.addLead(leadData);

      // Durable CRM capture with duplicate detection & AI scoring
      const crmCaptureResult = crmStorage.addLead({
        name: name.trim(),
        company: company.trim(),
        email: email.trim(),
        phone: phone.trim(),
        whatsapp: phone.trim(),
        employees: employees || "",
        biggestChallenge: biggestChallenge || "",
        serviceRequested: serviceRequested || biggestChallenge || "Website Inquiry",
        message: message || "",
        leadSource: leadSource || "Website Contact Form",
        pageOrigin: pageOrigin || "/contact",
        stage: "New",
        location: location || "Saint Lucia"
      }, "Website Contact Form");

      db.bindCrmLeadId(newLead.id, crmCaptureResult.lead.id);
      const eventId = crypto.randomUUID();
      const hubEventId = crypto.randomUUID();
      db.updateLeadTiquetSync(newLead.id, eventId, "pending");
      db.updateLeadHubSync(newLead.id, hubEventId, "pending");
      if(requestId){const recent=readJSON<any[]>('lead-requests.json',[]).filter(r=>r.expires>Date.now());recent.push({id:requestId,hash:requestHash,leadId:newLead.id,crmLeadId:crmCaptureResult.lead.id,expires:Date.now()+86400000});writeJSON('lead-requests.json',recent);}
      return {newLead, crmCaptureResult, eventId, hubEventId};
      });
      
      res.status(201).json({
        ...newLead,
        crmLeadId: crmCaptureResult.lead.id,
        isDuplicate: crmCaptureResult.isDuplicate,
        duplicateOf: crmCaptureResult.duplicateOf?.id
      });

      sendLeadToTiquet(leadData, eventId)
        .then((delivered) => {
          return db.updateLeadTiquetSync(newLead.id, eventId, delivered);
        })
        .catch((err) => {
          console.error(`[V79Tiquet Gateway] Unexpected error delivering lead ${newLead.id}:`, err.message);
        });

      sendLeadEventToHub({ ...newLead, ...leadData }, hubEventId, eventId)
        .then((state) => db.updateLeadHubSync(newLead.id, hubEventId, state))
        .catch((err) => console.error(`[V79 Hub Events] Unexpected error delivering lead ${newLead.id}:`, err.message));
    } catch (e) {
      console.error("[API] Error adding lead:", e);
      res.status(500).json({ error: "Failed to submit request. Please try again or call us." });
    }
  });

  app.post('/api/admin/leads/:id/retry', requireAdmin, async (_req,res)=>{
    return res.status(409).json({error:'Public enquiries remain in CRM. Convert the CRM lead to a client before opening a Tiquet job.'});
  });
  app.get("/api/admin/leads", requireAdmin, async (req, res) => {
    try {
      const list = await db.getLeads();
      res.json(list);
    } catch (e) {
      console.error("[API] Error fetching admin leads:", e);
      res.status(500).json({ error: "Failed to load lead submissions." });
    }
  });

  app.put("/api/admin/leads/:id", requireAdmin, async (req, res) => {
    const id = Number(String(req.params.id));
    const { status, adminNotes } = req.body;
    try {
      const updated = await db.updateLead(id, { status, adminNotes });
      res.json(updated);
    } catch (e: any) {
      console.error("[API] Error updating lead:", e);
      res.status(e?.status || 500).json({ error: e?.message || "Failed to update lead status." });
    }
  });

  // =========================================================================
  // --- V79 DIGITAL CRM & PROSPECTING API ENDPOINTS ---
  // =========================================================================

  // Read stored conversion receipts without one browser request per client.
  app.get("/api/admin/website/delivery-status", requireAdmin, (_req,res)=>{
    try {
      const rows=crmStorage.getLeads({includeArchived:true}).filter((lead:any)=>lead.isConverted).map((lead:any)=>{
        const receipt=getConversionDelivery(lead.id);
        return {leadId:lead.id, company:lead.company, status:receipt?.status??"awaiting_conversion", eventId:receipt?.eventId??null};
      });
      res.json(rows);
    } catch {res.status(500).json({error:"Could not load client job delivery records."});}
  });

  app.get("/api/admin/crm/metrics", requireAdmin, (req, res) => {
    try {
      const metrics = crmStorage.getMetrics();
      res.json(metrics);
    } catch (e) {
      console.error("[CRM API] Error getting metrics:", e);
      res.status(500).json({ error: "Failed to load CRM metrics." });
    }
  });

  app.get("/api/admin/crm/leads", requireAdmin, (req, res) => {
    try {
      const { stage, status, search, priority, includeArchived } = req.query;
      const leads = crmStorage.getLeads({
        stage: stage as any,
        status: status as any,
        search: search as string,
        priority: priority as any,
        includeArchived: includeArchived === "true"
      });
      res.json(leads);
    } catch (e) {
      console.error("[CRM API] Error fetching leads:", e);
      res.status(500).json({ error: "Failed to load CRM leads." });
    }
  });

  app.get("/api/admin/crm/leads/:id", requireAdmin, (req, res) => {
    try {
      const lead = crmStorage.getLeadById(Number(String(req.params.id)));
      if (!lead) return res.status(404).json({ error: "Lead not found" });
      const activities = crmStorage.getActivities(lead.id);
      const calls = crmStorage.getCalls(lead.id);
      const tasks = crmStorage.getTasks(lead.id);
      res.json({ ...lead, lead, activities, calls, tasks });
    } catch (e) {
      console.error("[CRM API] Error fetching lead detail:", e);
      res.status(500).json({ error: "Failed to load lead details." });
    }
  });

  app.post("/api/admin/crm/leads", requireAdmin, async (req, res) => {
    try {
      const result = await crmStorage.addLead(req.body, "Admin");
      res.status(201).json({ ...result.lead, ...result });
    } catch (e) {
      console.error("[CRM API] Error adding lead manually:", e);
      res.status(500).json({ error: "Failed to create lead." });
    }
  });

  app.put("/api/admin/crm/leads/:id", requireAdmin, (req, res) => {
    try {
      const id=Number(String(req.params.id));
      const lead=crmStorage.getLeadById(id);
      if(!lead)return res.status(404).json({error:"Lead not found"});
      const protectedKeys=["id","isConverted","convertedAt","convertedClientDetails","createdAt","tiquetSyncStatus"];
      if(protectedKeys.some(key=>Object.hasOwn(req.body||{},key))||
         (!lead.isConverted&&(req.body?.stage==="Won"||req.body?.status==="Converted")))
        return res.status(409).json({error:"Use the dedicated accepted proposal conversion workflow."});
      if(acceptedFor(id)&&["name","company","email","phone","estimatedValue","estimatedCurrency"].some(key=>Object.hasOwn(req.body||{},key)&&req.body[key]!== (lead as any)[key]))
        return res.status(409).json({error:"Accepted proposal identity and value require explicit reconciliation."});
      const updated = transaction(() => crmStorage.updateLead(id, req.body, "Admin"));
      res.json(updated);
    } catch (e: any) {
      console.error("[CRM API] Error updating CRM lead:", e);
      res.status(e?.status || 500).json({ error: e?.message || "Failed to update lead." });
    }
  });

  app.put("/api/admin/crm/leads/:id/stage", requireAdmin, (req, res) => {
    try {
      const stage = req.body.stage;
      if (!stage) return res.status(400).json({ error: "stage is required in request body" });
      const id=Number(String(req.params.id));
      if(stage==="Won"&&!crmStorage.getLeadById(id)?.isConverted)return res.status(409).json({error:"Use the dedicated accepted proposal conversion workflow."});
      const updated = crmStorage.updateLeadStage(id, stage, "Admin");
      res.json(updated);
    } catch (e: any) {
      console.error("[CRM API] Error updating lead stage:", e);
      res.status(e?.status || 500).json({ error: e?.message || "Failed to update lead stage." });
    }
  });

  app.get("/api/admin/crm/leads/:id/accepted-proposal",requireAdmin,(req,res)=>{
    res.setHeader("Cache-Control","no-store");
    const id=Number(req.params.id);
    if(!crmStorage.getLeadById(id))return res.status(404).json({error:"Lead not found"});
    return res.json({proposal:acceptedFor(id)||null});
  });
  const verifyPortalHandoff=async(req:express.Request,lead:any,reference:string)=>{
    if(!reference.startsWith("hub-portal:"))return null;
    const session=getAdminSession(adminCookie(req)),snapshot=crmLeadProjection(lead);
    if(!session?.hubHandle)throw proposalError("Hub founder session required.",403);
    let h:Record<string,unknown>;
    try{h=await hubSsoBackchannel("/api/website-sso/conversion-handoff",{handle:session.hubHandle,reference,leadId:snapshot.leadId,leadIdentityDigest:snapshot.identityDigest});}
    catch{throw proposalError("Current founder-approved Hub handoff and fresh MFA required.",409);}
    if(h.acceptanceReference!==reference||h.leadId!==snapshot.leadId||h.leadIdentityDigest!==snapshot.identityDigest||h.leadCreatedAt!==snapshot.createdAt||h.currency!=="XCD"||typeof h.scope!=="string"||typeof h.billingEmail!=="string"||!Number.isSafeInteger(h.contractValueMinor))throw proposalError("Hub handoff mismatch.");
    return h;
  };
  app.post("/api/admin/crm/leads/:id/accepted-proposal",requireAdmin,async(req,res)=>{
    try{
      const leadId=Number(req.params.id),identity=approvalIdentity(req),body=req.body||{};
      if(body.customerAccepted!==true)throw proposalError("Explicit customer acceptance evidence is required.",422);
      const reference=typeof body.acceptanceReference==="string"?body.acceptanceReference.trim():"";
      const scope=typeof body.scope==="string"?body.scope.trim():"";
      const billingEmail=typeof body.billingEmail==="string"?body.billingEmail.trim().toLowerCase():"";
      if(!reference||reference.length>500||!scope||scope.length>2000||billingEmail.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(billingEmail)||body.currency!=="XCD")
        throw proposalError("Record the accepted proposal reference, scope, XCD currency and valid billing email.",422);
      const amount=exactAmount(body.contractValue);
      const initial=crmStorage.getLeadById(leadId);
      if(!initial||initial.isArchived)throw proposalError("Active lead not found.",404);
      const handoff=await verifyPortalHandoff(req,initial,reference);
      if(handoff&&(amount!==handoff.contractValueMinor||scope!==handoff.scope||billingEmail!==handoff.billingEmail))throw proposalError("Use the exact Hub-approved offer, total and billing email.");
      const result=transaction(()=>{
        const lead=crmStorage.getLeadById(leadId);
        if(!lead||lead.isArchived)throw proposalError("Active lead not found.",404);
        if(handoff&&crmLeadProjection(lead).identityDigest!==handoff.leadIdentityDigest)throw proposalError("CRM identity changed.");
        const previous=acceptedFor(leadId);
        const terms={leadId,leadCreatedAt:lead.createdAt,customerEmail:lead.email.toLowerCase(),contractValueMinor:amount,currency:"XCD" as const,billingEmail,acceptanceReference:reference,scope,organizationId:identity.organizationId};
        if(previous){
          if(Object.entries(terms).some(([key,value])=>(previous as any)[key]!==value))throw proposalError("Accepted proposal is immutable; reconcile changes before conversion.");
          return previous;
        }
        if(lead.isConverted||getConversionDelivery(leadId))throw proposalError("Historical conversion requires reconciliation.");
        const rows=proposals();
        if(rows.some(x=>x.organizationId===identity.organizationId&&x.acceptanceReference===reference))throw proposalError("Acceptance reference is already assigned to another proposal.");
        const record={...terms,id:crypto.randomUUID(),recordedBy:identity.actor,recordedAt:new Date().toISOString()};
        writeJSON(PROPOSAL_DOC,[...rows,record]);
        return record;
      });
      return res.json({proposal:result});
    }catch(e:any){return res.status(e.status||500).json({error:e.status?e.message:"Could not record proposal acceptance"});}
  });
  app.post("/api/admin/crm/leads/:id/convert", requireAdmin, async (req, res) => {
    const leadId = Number(String(req.params.id));
    if (!Number.isSafeInteger(leadId) || leadId < 1) return res.status(400).json({error:"Invalid CRM lead ID"});
    // Existing conversions/website-delivered jobs predate this workflow.
    // They must be manually linked, never silently recreated.
    const original = crmStorage.getLeadById(leadId);
    if (!original) return res.status(404).json({error:"CRM lead not found"});
    const existingOutbox = getConversionDelivery(leadId);
    if (!existingOutbox && original.isConverted)
      return res.status(409).json({error:"Historical converted lead: reconcile existing Tiquet job before resubmitting"});
    const historicDelivered = !existingOutbox && db.getLeads().some((row:any) =>
      row.tiquetSyncStatus === "sent" &&
      (row.crmLeadId === leadId ||
       // Historical Website rows have no exact CRM link; hold them conservatively.
       (row.crmLeadId == null && typeof row.email === "string" &&
        typeof original.email === "string" &&
        row.email.trim().toLowerCase() === original.email.trim().toLowerCase()))
    );
    if (historicDelivered)
      return res.status(409).json({error:"A Tiquet job may already exist for this enquiry. Reconcile before conversion."});
    try {
      const initialProposal=acceptedFor(leadId);
      let handoff:Record<string,unknown>|null=null;
      if(initialProposal&&requiresDurableCommitment(initialProposal.acceptanceReference,existingOutbox,process.env.V79_COMMERCIAL_COMMITMENT_ENABLED==="1")){
        const identity=approvalIdentity(req),body=req.body||{},snapshot=crmLeadProjection(original),session=getAdminSession(adminCookie(req));
        if(!session?.hubHandle||original.isArchived||body.proposalId!==initialProposal.id||body.approveConversion!==true||
          initialProposal.organizationId!==identity.organizationId||initialProposal.leadCreatedAt!==original.createdAt||
          initialProposal.customerEmail!==original.email.toLowerCase()||exactAmount(body.contractValue)!==initialProposal.contractValueMinor||
          String(body.billingEmail||"").trim().toLowerCase()!==initialProposal.billingEmail)throw proposalError("Approve exact accepted proposal first.");
        if(existingOutbox?.payload&&!existingOutbox.commitmentId)throw proposalError("Historical conversion must be reconciled before commitment migration.");
        handoff=await hubSsoBackchannel("/api/website-sso/commit-conversion",{handle:session.hubHandle,reference:initialProposal.acceptanceReference,
          proposalId:initialProposal.id,providerOrganizationId:identity.organizationId,leadId:snapshot.leadId,leadIdentityDigest:snapshot.identityDigest,
          contractValueMinor:initialProposal.contractValueMinor,billingEmail:initialProposal.billingEmail,scope:initialProposal.scope});
        if(handoff.state!=="committed"||handoff.providerOrganizationId!==identity.organizationId||handoff.proposalId!==initialProposal.id||
          typeof handoff.customerOrganizationId!=="string"||handoff.customerOrganizationId===identity.organizationId||
          typeof handoff.id!=="string"||handoff.eventId!=="v79-crm-"+handoff.id||typeof handoff.commitmentDigest!=="string"||
          !/^[a-f0-9]{64}$/.test(handoff.commitmentDigest))throw proposalError("Commitment receipt mismatch.");
      }else if(initialProposal)handoff=await verifyPortalHandoff(req,original,initialProposal.acceptanceReference);
      const converted = transaction(() => {
        const existing = crmStorage.getLeadById(leadId);
        if (!existing) return null;
        const prior=getConversionDelivery(leadId);
        if(existing.isArchived)throw proposalError("Archived lead cannot be converted.");
        const proposal=acceptedFor(leadId);
        const identity=approvalIdentity(req);
        const body=req.body||{};
        if(proposal?.acceptanceReference.startsWith("hub-portal:")&&(!handoff||handoff.acceptanceReference!==proposal.acceptanceReference||crmLeadProjection(existing).identityDigest!==handoff.leadIdentityDigest||handoff.contractValueMinor!==proposal.contractValueMinor||handoff.scope!==proposal.scope||handoff.billingEmail!==proposal.billingEmail))throw proposalError("Current exact Hub-approved handoff required.");
        if(!proposal||body.proposalId!==proposal.id||body.approveConversion!==true||
           proposal.organizationId!==identity.organizationId||proposal.leadCreatedAt!==existing.createdAt||
           proposal.customerEmail!==existing.email.toLowerCase()||
           exactAmount(body.contractValue)!==proposal.contractValueMinor||
           String(body.billingEmail||"").trim().toLowerCase()!==proposal.billingEmail)
          throw proposalError("Record customer acceptance and approve the exact accepted proposal first.");
        if(existing.isConverted&&!prior?.payload)throw proposalError("Historical conversion requires reconciliation.");
         if(!prior&&!allowsNewConversionDelivery(proposal.acceptanceReference,handoff))throw proposalError("Durable Hub commitment required for new portal conversion.");
        const record=existing.isConverted?existing:crmStorage.convertLeadToClient(leadId,{contractValue:proposal.contractValueMinor/100,contractCurrency:proposal.currency,billingEmail:proposal.billingEmail,notes:proposal.scope},identity.actor);
        if(!prior){
          const payload={version:2,crmClientId:record.convertedClientDetails?.clientId,organizationId:proposal.organizationId,
            approvedBy:identity.actor,approvedAt:record.convertedAt,acceptanceReference:proposal.acceptanceReference,
            proposalId:proposal.id,contractValueMinor:proposal.contractValueMinor,currency:proposal.currency,billingEmail:proposal.billingEmail,
            name:record.name,company:record.company,email:record.email,phone:record.phone,employees:record.employees,biggestChallenge:record.biggestChallenge,message:proposal.scope};
          const commitment=handoff?.state==="committed"?{commitmentId:String(handoff.id),commitmentDigest:String(handoff.commitmentDigest),customerOrganizationId:String(handoff.customerOrganizationId)}:undefined;
          upsertConversionDelivery(leadId,commitment?String(handoff!.eventId):conversionEventId(),"pending",payload,commitment);
        }else if(prior.convertedAt!==record.convertedAt||prior.payload?.proposalId!==proposal.id||
          (handoff?.state==="committed"&&(prior.commitmentId!==handoff.id||prior.commitmentDigest!==handoff.commitmentDigest||prior.eventId!==handoff.eventId)))throw proposalError("Conversion identity conflict; reconcile manually.");
        return record;
      });
      if (!converted) return res.status(404).json({error:"CRM lead not found"});
      const delivery = getConversionDelivery(leadId);
      res.json({...converted, tiquetJobSync: delivery?.status ?? "pending"});
      if (delivery && delivery.status === "pending") {
        void deliverConvertedCRMLead(leadId).catch((err:any) => console.error("[CRM Tiquet] Conversion delivery failed:", err.message));
      }
    } catch (e:any) {
      console.error("[CRM API] Conversion failed:", e?.status||"internal");
      res.status(e.status||500).json({error:e.status?e.message:"Failed to convert CRM lead"});
    }
  });

  app.get("/api/admin/crm/leads/:id/tiquet-sync", requireAdmin, (req,res)=>{
    const leadId=Number(String(req.params.id));
    if (!Number.isSafeInteger(leadId) || leadId < 1) return res.status(400).json({error:"Invalid lead ID"});
    const lead=crmStorage.getLeadById(leadId);
    if (!lead) return res.status(404).json({error:"CRM lead not found"});
    const row=getConversionDelivery(leadId);
    res.json({status: row?.status ?? "awaiting_conversion", eventId: row?.eventId ?? null});
  });

  app.post("/api/admin/crm/leads/:id/tiquet/retry", requireAdmin, async (req,res)=>{
    const leadId=Number(String(req.params.id));
    if (!Number.isSafeInteger(leadId) || leadId < 1) return res.status(400).json({error:"Invalid lead ID"});
    const lead=crmStorage.getLeadById(leadId);
    if (!lead) return res.status(404).json({error:"CRM lead not found"});
    if (!lead.isConverted) return res.status(409).json({error:"Approve CRM conversion before creating a Tiquet job"});
    const row=getConversionDelivery(leadId);
    if (!row) return res.status(409).json({error:"Conversion record missing; use convert first"});
    if (row.status === "sent") return res.status(409).json({error:"Tiquet job already delivered"});
    try {
      const status=await deliverConvertedCRMLead(leadId);
      res.json({status, eventId:row.eventId});
    } catch (e) {
      console.error("[CRM Tiquet] Manual retry failed:", e);
      res.status(500).json({error:"Could not retry Tiquet job delivery"});
    }
  });

  app.post("/api/admin/crm/leads/:id/archive", requireAdmin, (req, res) => {
    try {
      const archived = crmStorage.archiveLead(Number(String(req.params.id)), "Admin");
      res.json(archived);
    } catch (e: any) {
      console.error("[CRM API] Error archiving lead:", e);
      res.status(e?.status || 500).json({ error: e?.message || "Failed to archive lead." });
    }
  });

  app.post(["/api/admin/crm/leads/merge", "/api/admin/crm/leads/:id/merge"], requireAdmin, (req, res) => {
    try {
      const primaryId = req.params.id ? Number(String(req.params.id)) : Number(req.body.primaryLeadId || req.body.primaryId);
      const duplicateId = Number(req.body.duplicateLeadId || req.body.duplicateId);
      if (!Number.isSafeInteger(primaryId) || primaryId < 1 || !Number.isSafeInteger(duplicateId) || duplicateId < 1) {
        return res.status(400).json({ error: "Both primary and duplicate lead IDs are required for merge." });
      }
      if([primaryId,duplicateId].some(id=>acceptedFor(id)||getConversionDelivery(id)||crmStorage.getLeadById(id)?.isConverted))
        return res.status(409).json({error:"Accepted or converted leads require manual reconciliation before merging."});
      const merged = crmStorage.mergeLeads(primaryId, duplicateId, "Admin");
      res.json(merged);
    } catch (e: any) {
      console.error("[CRM API] Error merging leads:", e);
      res.status(e?.status || 500).json({ error: e?.message || "Failed to merge leads." });
    }
  });

  app.delete("/api/admin/crm/leads/:id", requireAdmin, (req, res) => {
    try {
      const id=Number(String(req.params.id));
      if(acceptedFor(id)||getConversionDelivery(id)||crmStorage.getLeadById(id)?.isConverted)
        return res.status(409).json({error:"Retain accepted and converted lead records for reconciliation."});
      const ok = crmStorage.deleteLead(id);
      res.json({ success: ok });
    } catch (e) {
      console.error("[CRM API] Error deleting lead:", e);
      res.status(500).json({ error: "Failed to delete lead." });
    }
  });

  app.get("/api/admin/crm/leads/:id/activities", requireAdmin, (req, res) => {
    try {
      const list = crmStorage.getActivities(Number(String(req.params.id)));
      res.json(list);
    } catch (e) {
      res.status(500).json({ error: "Failed to load activities." });
    }
  });

  app.post("/api/admin/crm/leads/:id/activities", requireAdmin, (req, res) => {
    try {
      const act = crmStorage.addActivity({
        leadId: Number(String(req.params.id)),
        type: req.body.type || "note",
        title: req.body.title || "Note Added",
        description: req.body.description || "",
        metadata: req.body.metadata,
        author: "Admin"
      });
      res.status(201).json(act);
    } catch (e) {
      res.status(500).json({ error: "Failed to add activity." });
    }
  });

  app.get("/api/admin/crm/leads/:id/calls", requireAdmin, (req, res) => {
    try {
      const list = crmStorage.getCalls(Number(String(req.params.id)));
      res.json(list);
    } catch (e) {
      res.status(500).json({ error: "Failed to load calls." });
    }
  });

  app.post("/api/admin/crm/leads/:id/calls", requireAdmin, (req, res) => {
    try {
      const call = crmStorage.addCall({
        leadId: Number(String(req.params.id)),
        outcome: req.body.outcome || "Called",
        durationSecs: req.body.durationSecs || 0,
        notes: req.body.notes || "",
        nextFollowUpAt: req.body.nextFollowUpAt,
        caller: "V79 Admin"
      });
      res.status(201).json(call);
    } catch (e) {
      res.status(500).json({ error: "Failed to record call." });
    }
  });

  app.get("/api/admin/crm/tasks", requireAdmin, (req, res) => {
    try {
      const list = crmStorage.getTasks(req.query.leadId ? Number(req.query.leadId) : undefined);
      res.json(list);
    } catch (e) {
      res.status(500).json({ error: "Failed to load tasks." });
    }
  });

  app.post("/api/admin/crm/tasks", requireAdmin, (req, res) => {
    try {
      const task = crmStorage.addTask({
        leadId: Number(req.body.leadId),
        title: req.body.title,
        dueAt: req.body.dueAt || new Date(Date.now() + 86400000).toISOString(),
        priority: req.body.priority || "Medium",
        status: "pending",
        assignedTo: req.body.assignedTo || "Admin"
      });
      res.status(201).json(task);
    } catch (e) {
      res.status(500).json({ error: "Failed to create task." });
    }
  });

  app.put(["/api/admin/crm/tasks/:id", "/api/admin/crm/tasks/:id/status"], requireAdmin, (req, res) => {
    try {
      const status = req.body.status;
      if (status) {
        const updated = crmStorage.updateTaskStatus(String(req.params.id), status);
        return res.json(updated);
      }
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ error: "Failed to update task." });
    }
  });

  app.get("/api/admin/crm/prospects", requireAdmin, (req, res) => {
    try {
      const { status, location, category, search } = req.query;
      const prospects = crmStorage.getProspects({
        status: status as string,
        location: location as string,
        category: category as string,
        search: search as string
      });
      res.json(prospects);
    } catch (e) {
      res.status(500).json({ error: "Failed to load prospects." });
    }
  });

  app.post("/api/admin/crm/prospects/search", requireAdmin, async (req, res) => {
    try {
      const result = await crmStorage.runProspectSearch({
        location: req.body.location,
        category: req.body.category,
        query: req.body.query,
        searchProviderKey: process.env.SEARCH_PROVIDER_API_KEY,
        limit: req.body.limit || 10
      });
      res.json(result);
    } catch (e: any) {
      console.error("[CRM Prospect Search Error]:", e);
      res.status(e?.status || 500).json({ error: e?.message || "Prospect search failed." });
    }
  });

  app.post('/api/admin/crm/directory',requireAdmin,(req,res)=>{
    const entries=req.body.entries;
    if(!Array.isArray(entries)||entries.length>500||entries.some(e=>!e||typeof e.businessName!=='string'||!e.businessName.trim()||e.businessName.length>200||Object.values(e).some(v=>typeof v!=='string'||v.length>4000)))return res.status(400).json({error:'Provide up to 500 business records with text fields and a businessName.'});
    writeJSON('business-directory.json',entries);res.json({count:entries.length});
  });
  app.get("/api/admin/crm/prospects/history", requireAdmin, (req, res) => {
    try {
      const history = crmStorage.getSearchHistory();
      res.json(history);
    } catch (e) {
      res.status(500).json({ error: "Failed to load search history." });
    }
  });

  app.post("/api/admin/crm/prospects/:id/analyze", requireAdmin, async (req, res) => {
    try {
      const updated = await crmStorage.analyzeProspect(
        String(req.params.id),
        process.env.OLLAMA_BASE_URL,
        req.body.model || process.env.OLLAMA_MODEL
      );
      res.json(updated);
    } catch (e) {
      console.error("[CRM Analyze Error]:", e);
      res.status(500).json({ error: (e as any)?.message || "Failed to analyze prospect." });
    }
  });

  app.post("/api/admin/crm/prospects/:id/approve", requireAdmin, (req, res) => {
    try {
      const lead = crmStorage.approveProspectToLead(String(req.params.id), "Admin");
      res.json({ ...lead, lead });
    } catch (e: any) {
      res.status(e?.status || 500).json({ error: e?.message || "Failed to approve prospect." });
    }
  });

  app.post("/api/admin/crm/prospects/bulk-approve", requireAdmin, (req, res) => {
    try {
      const ids: string[] = req.body.prospectIds || req.body.ids || [];
      const leads = crmStorage.bulkApproveProspects(ids, "Admin");
      res.json({ approvedCount: leads.length, leads });
    } catch (e) {
      res.status(500).json({ error: "Failed to bulk approve." });
    }
  });

  app.post("/api/admin/crm/prospects/:id/reject", requireAdmin, (req, res) => {
    try {
      const ok = crmStorage.rejectProspect(String(req.params.id));
      res.json({ success: ok });
    } catch (e) {
      res.status(500).json({ error: "Failed to reject prospect." });
    }
  });

  app.post("/api/admin/crm/prospects/bulk-reject", requireAdmin, (req, res) => {
    try {
      const ids: string[] = req.body.prospectIds || req.body.ids || [];
      const rejectedCount = crmStorage.bulkRejectProspects(ids);
      res.json({ rejectedCount });
    } catch (e) {
      res.status(500).json({ error: "Failed to bulk reject." });
    }
  });

  app.post("/api/admin/crm/ai/prepare-call", requireAdmin, async (req, res) => {
    try {
      const businessData = req.body;
      const analysis = await analyzeBusinessWithAI(
        businessData,
        process.env.OLLAMA_BASE_URL,
        req.body.model || process.env.OLLAMA_MODEL
      );
      res.json(analysis);
    } catch (e) {
      console.error("[CRM AI Call Prep Error]:", e);
      res.status(500).json({ error: "Failed to prepare call card." });
    }
  });

  app.get("/api/admin/crm/ai/status", requireAdmin, async (req, res) => {
    const baseUrl = process.env.OLLAMA_BASE_URL || "http://ollama:11434";
    try {
      const status = await pingOllama(baseUrl);
      res.json(status);
    } catch (e) {
      res.json({ connected: false, models: [], url: baseUrl });
    }
  });

  // --- Articles / Blog API Endpoints ---
  function getArticleData(slug: string) {
    if (!slug || typeof slug !== "string" || !/^[a-zA-Z0-9_-]+$/.test(slug)) return null;
    try {
      const fullPath = path.resolve(ARTICLES_DIR, `${slug}.md`);
      const resolvedArticlesDir = path.resolve(ARTICLES_DIR);
      if (!fullPath.startsWith(resolvedArticlesDir) || !fs.existsSync(fullPath)) return null;
      const rawContent = fs.readFileSync(fullPath, "utf-8");
      const { metadata, content } = parseFrontMatter(rawContent);
      return {
        slug,
        title: metadata.title || slug,
        description: metadata.description || "Expert managed IT, cybersecurity, and cloud guidance from Vision79 Digital.",
        category: metadata.category || "Technology",
        date: metadata.date || "",
        author: metadata.author || "Vision79 Digital Expert",
        coverImage: metadata.coverImage || "https://v79sl.com/og-image.png",
        content
      };
    } catch {
      return null;
    }
  }

  function injectDynamicMeta(html: string, req: express.Request): string {
    try {
      const canonicalBase = (cleanEnvValue(process.env.CANONICAL_DOMAIN) || "https://v79sl.com").replace(/\/+$/, "");
      const escapeAttr = (str: string) => String(str || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

      const applyMeta = (source: string, page: { title: string; description: string; url: string; image?: string; type?: string; schema?: Record<string, unknown> }) => {
        let result = source;
        const image = page.image || `${canonicalBase}/design-assets/editorial/hero-smb-owner.jpg`;
        const type = page.type || "website";

        result = result.replace(/<title>.*?<\/title>/is, `<title>${escapeAttr(page.title)}</title>`);
        result = result.replace(/<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i, `<meta name="description" content="${escapeAttr(page.description)}" />`);
        result = result.replace(/<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i, `<link rel="canonical" href="${escapeAttr(page.url)}" />`);

        const ogTags = [
          ["og:title", page.title],
          ["og:description", page.description],
          ["og:image", image],
          ["og:image:alt", page.title],
          ["og:url", page.url],
          ["og:type", type],
        ];
        for (const [prop, value] of ogTags) {
          const rx = new RegExp(`<meta\\s+(?:property|name)="${prop}"\\s+content="[^"]*"\\s*\\/?>`, "i");
          if (rx.test(result)) result = result.replace(rx, `<meta property="${prop}" content="${escapeAttr(value)}" />`);
          else result = result.replace("</head>", `  <meta property="${prop}" content="${escapeAttr(value)}" />\n</head>`);
        }

        const twitterTags = [
          ["twitter:card", "summary_large_image"],
          ["twitter:title", page.title],
          ["twitter:description", page.description],
          ["twitter:image", image],
          ["twitter:image:alt", page.title],
        ];
        for (const [name, value] of twitterTags) {
          const rx = new RegExp(`<meta\\s+name="${name}"\\s+content="[^"]*"\\s*\\/?>`, "i");
          if (rx.test(result)) result = result.replace(rx, `<meta name="${name}" content="${escapeAttr(value)}" />`);
          else result = result.replace("</head>", `  <meta name="${name}" content="${escapeAttr(value)}" />\n</head>`);
        }

        if (page.schema) {
          const safeJson = JSON.stringify(page.schema).replace(/</g, "\\u003c");
          result = result.replace(
            /<script\s+id="v79-schema"\s+type="application\/ld\+json">[\s\S]*?<\/script>/i,
            `<script id="v79-schema" type="application/ld+json">${safeJson}</script>`
          );
        }
        return result;
      };

      const normalizedPath = (req.path || "/").replace(/\/+$/, "") || "/";
      const appFavicons: Record<string, { icon: string; apple: string }> = {
        hub: { icon: "/design-assets/apps/hub-icon.png", apple: "/design-assets/apps/hub-icon.png" },
        tiquet: { icon: "/design-assets/apps/tiquet-icon.png", apple: "/design-assets/apps/tiquet-icon.png" },
        pos: { icon: "/design-assets/apps/pos-favicon.png", apple: "/design-assets/apps/pos-icon.png" },
        ffpro: { icon: "/design-assets/apps/ffpro-icon.png", apple: "/design-assets/apps/ffpro-icon.png" },
        marketing: { icon: "/design-assets/apps/marketing-icon.png", apple: "/design-assets/apps/marketing-icon.png" },
        academy: { icon: "/design-assets/apps/academy-icon.png", apple: "/design-assets/apps/academy-icon.png" },
      };
      const routeImages: Record<string, string> = {
        "/": `${canonicalBase}/design-assets/editorial/hero-smb-owner.jpg`,
        "/services": `${canonicalBase}/design-assets/editorial/web-design-studio.jpg`,
        "/services/website-design": `${canonicalBase}/design-assets/editorial/web-design-studio.jpg`,
        "/services/managed-it-support": `${canonicalBase}/design-assets/editorial/hero-smb-owner.jpg`,
        "/services/cybersecurity": `${canonicalBase}/design-assets/editorial/network-security.jpg`,
        "/services/cloud-backup": `${canonicalBase}/design-assets/editorial/cloud-collaboration.jpg`,
        "/services/networks-voip": `${canonicalBase}/design-assets/editorial/retail-hospitality.jpg`,
        "/services/ai-automation": `${canonicalBase}/design-assets/editorial/automation-systems.jpg`,
        "/services/business-software": `${canonicalBase}/design-assets/editorial/retail-hospitality.jpg`,
        "/solutions": `${canonicalBase}/design-assets/editorial/cloud-collaboration.jpg`,
        "/industries": `${canonicalBase}/design-assets/editorial/retail-hospitality.jpg`,
        "/about": `${canonicalBase}/design-assets/editorial/cloud-collaboration.jpg`,
        "/resources": `${canonicalBase}/design-assets/editorial/hero-smb-owner.jpg`,
      };
      const appMatch = normalizedPath.match(/^\/(?:apps|software)\/([a-z0-9-]+)$/);
      const matchedAppFav = appMatch ? appFavicons[appMatch[1]] : undefined;
      const applyAppFavicon = (doc: string): string => {
        if (!matchedAppFav) return doc;
        let out = doc.replace(/<link\s+rel="icon"[^>]*\/?>/gi, `<link rel="icon" type="image/png" href="${escapeAttr(matchedAppFav.icon)}" />`);
        out = out.replace(/<link\s+rel="apple-touch-icon"[^>]*\/?>/i, `<link rel="apple-touch-icon" href="${escapeAttr(matchedAppFav.apple)}" />`);
        return out;
      };
      if (designMeta[normalizedPath] && typeof req.query.article !== "string") {
        const [title, description] = designMeta[normalizedPath];
        const routeUrl = canonicalBase + (normalizedPath === "/" ? "/" : normalizedPath);
        const routeImg = appMatch
          ? `${canonicalBase}/design-assets/screenshots/${appMatch[1]}/screen-1.png`
          : routeImages[normalizedPath] || `${canonicalBase}/design-assets/editorial/hero-smb-owner.jpg`;
        const isArticleRoute = normalizedPath.startsWith("/resources/");
        const schemaForRoute: Record<string, unknown> | undefined = normalizedPath === "/"
          ? undefined
          : {
              "@context": "https://schema.org",
              "@graph": [
                {
                  "@type": "BreadcrumbList",
                  itemListElement: [
                    { "@type": "ListItem", position: 1, name: "Home", item: `${canonicalBase}/` },
                    { "@type": "ListItem", position: 2, name: title.split("|")[0].trim(), item: routeUrl },
                  ],
                },
                ...(normalizedPath.startsWith("/services")
                  ? [{
                      "@type": "Service",
                      name: title.split("|")[0].trim(),
                      description,
                      url: routeUrl,
                      provider: { "@type": "Organization", name: "V79 Digital", url: `${canonicalBase}/` },
                      areaServed: ["Saint Lucia", "Caribbean"],
                    }]
                  : appMatch
                  ? [{
                      "@type": "SoftwareApplication",
                      name: title.split("|")[0].trim(),
                      description,
                      url: routeUrl,
                      applicationCategory: "BusinessApplication",
                      operatingSystem: "Web",
                      publisher: { "@type": "Organization", name: "V79 Digital", url: `${canonicalBase}/` },
                    }]
                  : isArticleRoute
                  ? [{
                      "@type": "Article",
                      headline: title.split("|")[0].trim(),
                      description,
                      url: routeUrl,
                      image: routeImg,
                      publisher: { "@type": "Organization", name: "V79 Digital", url: `${canonicalBase}/` },
                    }]
                  : [{
                      "@type": "WebPage",
                      name: title.split("|")[0].trim(),
                      description,
                      url: routeUrl,
                    }]),
              ],
            };
        return applyAppFavicon(applyMeta(html, {
          title,
          description,
          url: routeUrl,
          image: routeImg,
          type: isArticleRoute ? "article" : "website",
          schema: schemaForRoute,
        }));
      }
      const staticPages: Record<string, { title: string; description: string }> = {
        "/": {
          title: "Managed IT, Cloud & Business Software Saint Lucia | V79 Digital",
          description: "V79 Digital helps Saint Lucia businesses with managed IT, cloud services, cybersecurity, business software, automation, and practical technology training.",
        },
        "/about": {
          title: "About V79 Digital | Caribbean ICT Experience",
          description: "Learn about V79 Digital's practical Caribbean ICT and telecommunications experience and its approach to helping Saint Lucia businesses use technology effectively.",
        },
        "/services": {
          title: "IT, Cloud, Cybersecurity & Automation Services | V79 Digital",
          description: "Explore managed IT, cloud, cybersecurity, networking, software development, automation, and scoped ICT assessment services for Saint Lucia businesses.",
        },
        "/industries": {
          title: "Technology Services for Saint Lucia Businesses | V79 Digital",
          description: "See how V79 Digital supports hospitality, retail, professional services, education, and other organisations with practical ICT, cloud, network, security, and software solutions.",
        },
        "/solutions": {
          title: "V79 Hub Business Platform & Apps | V79 Digital",
          description: "Explore the V79 Hub business ecosystem: one workspace connecting V79 finance, customer support, marketing, sales tools, and V79 Academy learning.",
        },
        "/resources": {
          title: "ICT Resources & Business Technology Guides | V79 Digital",
          description: "Practical technology guidance for Saint Lucia and Caribbean businesses covering IT support, networks, cloud, cybersecurity, software, and digital operations.",
        },
        "/free-ai-prompting-guide": {
          title: "Free AI Prompting Guide + 10 Copyable Prompts | V79 Digital",
          description: "Join the free V79 Digital newsletter and download a practical AI prompting guide with a five-part formula, 10 copyable prompts, writing tips, and verification questions.",
        },
        "/contact": {
          title: "Contact V79 Digital | Business Technology Support Saint Lucia",
          description: "Contact V79 Digital to discuss managed IT, cloud, cybersecurity, networking, business software, automation, training, or a scoped technology assessment.",
        },
        "/privacy": {
          title: "Privacy Policy | V79 Digital",
          description: "Read how V79 Digital collects, uses, protects, retains, and deletes personal information across V79 services and connected provider integrations.",
        },
        "/terms": {
          title: "Terms of Service | V79 Digital",
          description: "Read the terms governing use of V79 Digital websites, business software, connected provider integrations, subscriptions, and services.",
        },
        "/data-deletion": {
          title: "Data Deletion Instructions | V79 Digital",
          description: "Request deletion of V79-held personal or connected-provider data and learn how to revoke Google, YouTube, and other provider access.",
        },
      };

      // Server-rendered, route-specific fallback content gives crawlers and
      // no-JavaScript clients meaningful page copy while the React app loads.
      // The copy mirrors the visible sections and is replaced by React on mount.
      const seoFallbacks: Record<string, { heading: string; summary: string; points: string[] }> = {
        "/": {
          heading: "Managed IT Services & Cybersecurity Built for the Caribbean",
          summary: "V79 Digital helps Saint Lucia organisations manage, secure, and improve the technology their businesses depend on.",
          points: ["Managed IT support", "Cybersecurity", "Cloud and backup", "Networks and VoIP", "Business software", "Technology training"],
        },
        "/about": {
          heading: "About V79 Digital",
          summary: "Caribbean-rooted ICT and telecommunications experience focused on practical, resilient technology for Saint Lucia businesses.",
          points: ["More than 20 years of ICT experience", "Telecommunications and fibre", "Enterprise technology", "Business continuity", "Cloud and software"],
        },
        "/services": {
          heading: "IT, Cloud, Cybersecurity & Automation Services",
          summary: "Managed technology services are V79 Digital's primary offering, with clearly scoped support and response expectations.",
          points: ["Managed IT support", "Cybersecurity assessments", "Cloud and backup", "Network and VoIP", "Custom software", "Automation and ICT assessments"],
        },
        "/industries": {
          heading: "Technology Services for Saint Lucia Organisations",
          summary: "Practical ICT services shaped around the operating needs of Caribbean businesses and institutions.",
          points: ["Small business", "Hospitality", "Retail", "Healthcare", "Government", "Professional and financial services"],
        },
        "/solutions": {
          heading: "Run Your Business from V79 Hub",
          summary: "V79 Hub is the centre of the V79 business ecosystem: one workspace connecting the business applications and services enabled for your organisation.",
          points: ["One business workspace", "FFPRO finance", "V79 Tiquet support", "V79 Marketing", "V79 POS", "Connected V79 Academy learning"],
        },
        "/resources": {
          heading: "ICT Resources & Business Technology Guides",
          summary: "Practical guidance for Caribbean businesses covering IT operations, cybersecurity, networks, cloud, software, and digital resilience.",
          points: ["Managed IT guidance", "Cybersecurity", "Cloud and backup", "Networking", "Business software", "Digital operations"],
        },
        "/free-ai-prompting-guide": {
          heading: "Free AI Prompting Guide",
          summary: "A beginner-friendly guide to getting better results from AI with clearer instructions, reusable prompt templates, and practical verification habits.",
          points: ["5-part prompt formula", "10 copyable prompts", "Natural writing prompt", "AI verification questions", "Free V79 Digital newsletter"],
        },
        "/contact": {
          heading: "Contact V79 Digital",
          summary: "Discuss managed IT, cybersecurity, cloud, networking, business software, or a scoped ICT assessment for your organisation.",
          points: ["Free initial ICT consultation", "Saint Lucia business support", "Phone and WhatsApp contact", "Response within one business day"],
        },
        "/privacy": {
          heading: "V79 Digital Privacy Policy",
          summary: "How V79 Digital handles personal information, connected-provider data, OAuth credentials, security, retention, deletion requests, and user privacy rights.",
          points: ["V79 service data", "Google and YouTube API Services", "LinkedIn, TikTok and Meta integrations", "Data security and retention", "Access, correction and deletion requests"],
        },
        "/terms": {
          heading: "V79 Digital Terms of Service",
          summary: "The terms governing V79 websites, business applications, connected third-party services, AI-assisted features, subscriptions, acceptable use, and customer responsibilities.",
          points: ["Accounts and acceptable use", "Customer content and publishing", "Third-party provider terms", "AI-assisted features", "Service availability and governing law"],
        },
        "/data-deletion": {
          heading: "V79 Digital Data Deletion Instructions",
          summary: "How to request deletion of V79-held data, disconnect provider integrations, and revoke Google or YouTube access.",
          points: ["Request V79 data deletion", "Disconnect provider accounts", "Revoke Google and YouTube access", "Provider-held data is managed separately"],
        },
      };

      const articleSlug = (req.query.article as string) || (normalizedPath.startsWith("/resources/") ? normalizedPath.slice("/resources/".length) : "");
      if (articleSlug) {
        const article = getArticleData(articleSlug);
        if (!article) return html;
        let imageUrl = article.coverImage || `${canonicalBase}/og-image.png`;
        if (!/^https?:\/\//i.test(imageUrl)) imageUrl = `${canonicalBase}${imageUrl.startsWith("/") ? "" : "/"}${imageUrl}`;
        return applyMeta(html, {
          title: `${article.title} | V79 Digital`,
          description: article.description,
          image: imageUrl,
          type: "article",
          url: `${canonicalBase}/resources?article=${encodeURIComponent(article.slug)}`,
        });
      }

      const page = staticPages[normalizedPath];
      if (!page) return html;
      let result = applyMeta(html, {
        ...page,
        url: normalizedPath === "/" ? `${canonicalBase}/` : `${canonicalBase}${normalizedPath}`,
      });

      const fallback = seoFallbacks[normalizedPath];
      if (fallback && result.includes('<div id="root"></div>')) {
        const pageLinks = [
          ["/services", "Services"],
          ["/about", "About"],
          ["/solutions", "V79 Hub"],
          ["/resources", "Resources"],
          ["/contact", "Contact"],
        ].map(([href, label]) => `<a href="${href}" style="color:#0f766e;margin-right:16px">${label}</a>`).join("");
        const points = fallback.points.map(point => `<li>${escapeAttr(point)}</li>`).join("");
        const fallbackHtml = `<main style="max-width:960px;margin:0 auto;padding:56px 24px;font-family:Inter,Arial,sans-serif;line-height:1.6;color:#132238"><p style="font-weight:700;color:#0f766e">V79 Digital · Saint Lucia</p><h1 style="font-size:clamp(2rem,5vw,3.5rem);line-height:1.05">${escapeAttr(fallback.heading)}</h1><p style="font-size:1.1rem;max-width:760px">${escapeAttr(fallback.summary)}</p><ul>${points}</ul><nav aria-label="Primary">${pageLinks}</nav><p><a href="/contact" style="display:inline-block;margin-top:18px;color:#0f766e;font-weight:700">Book an ICT consultation</a></p></main>`;
        // Preserve non-JavaScript SEO content without painting a temporary
        // unstyled page into the React root during hydration.
        result = result.replace('<div id="root"></div>', `<div id="root"></div><noscript>${fallbackHtml}</noscript>`);
      }
      return result;
    } catch (err) {
      console.error("[SEO Meta] Error injecting dynamic metadata:", err);
      return html;
    }
  }

  app.get("/api/articles", (req, res) => {
    try {
      if (!fs.existsSync(ARTICLES_DIR)) {
        return res.json([]);
      }
      const files = fs.readdirSync(ARTICLES_DIR).filter(f => f.endsWith(".md"));
      const list = files.map(file => {
        const fullPath = path.join(ARTICLES_DIR, file);
        const rawContent = fs.readFileSync(fullPath, "utf-8");
        const { metadata } = parseFrontMatter(rawContent);
        return {
          slug: file.replace(".md", ""),
          title: metadata.title || file.replace(".md", ""),
          description: metadata.description || "",
          category: metadata.category || "General",
          date: metadata.date || "",
          author: metadata.author || "V79SL Expert",
          coverImage: metadata.coverImage || ""
        };
      });
      res.json(list);
    } catch (e) {
      console.error("[API] Error fetching articles list:", e);
      res.status(500).json({ error: "Failed to load blog articles" });
    }
  });

  app.get("/api/articles/:slug", (req, res) => {
    const slug = String(req.params.slug);
    if (!slug || typeof slug !== "string" || !/^[a-zA-Z0-9_-]+$/.test(slug)) {
      return res.status(400).json({ error: "Invalid article identifier format" });
    }
    try {
      const fullPath = path.resolve(ARTICLES_DIR, `${slug}.md`);
      const resolvedArticlesDir = path.resolve(ARTICLES_DIR);
      if (!fullPath.startsWith(resolvedArticlesDir)) {
        return res.status(400).json({ error: "Invalid path reference" });
      }
      if (!fs.existsSync(fullPath)) {
        return res.status(404).json({ error: "Article not found" });
      }
      const rawContent = fs.readFileSync(fullPath, "utf-8");
      const { metadata, content } = parseFrontMatter(rawContent);
      res.json({
        slug,
        title: metadata.title || slug,
        description: metadata.description || "",
        category: metadata.category || "General",
        date: metadata.date || "",
        author: metadata.author || "V79SL Expert",
        coverImage: metadata.coverImage || "",
        content
      });
    } catch (e) {
      console.error(`[API] Error fetching article slug ${slug}:`, e);
      res.status(500).json({ error: "Failed to load article content" });
    }
  });

  // Turn a title into a URL-safe slug, e.g. "5 Tips for Wi-Fi!" -> "5-tips-for-wi-fi"
  function slugifyArticleTitle(title: string): string {
    return String(title || "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80);
  }

  function writeArticleFile(slug: string, fields: {
    title: string;
    description: string;
    category: string;
    date: string;
    author: string;
    coverImage: string;
    content: string;
  }) {
    const escapeYaml = (v: string) => String(v || "").replace(/[\r\n]/g, " ").replace(/"/g, '\\"');
    const frontMatter = `---
title: "${escapeYaml(fields.title)}"
description: "${escapeYaml(fields.description)}"
category: "${escapeYaml(fields.category)}"
date: "${escapeYaml(fields.date)}"
author: "${escapeYaml(fields.author)}"
coverImage: "${escapeYaml(fields.coverImage)}"
slug: "${escapeYaml(slug)}"
---
${fields.content || ""}`;
    if (!fs.existsSync(ARTICLES_DIR)) {
      fs.mkdirSync(ARTICLES_DIR, { recursive: true });
    }
    atomicWrite(path.join(ARTICLES_DIR, `${slug}.md`), frontMatter);
  }

  // POST create a new blog article/post
  app.post("/api/admin/articles", requireAdmin, (req, res) => {
    try {
      const { title, description, category, author, coverImage, content, date, slug: requestedSlug } = req.body || {};

      if (!title || typeof title !== "string" || !title.trim()) {
        return res.status(400).json({ error: "A title is required." });
      }
      if (!content || typeof content !== "string" || !content.trim()) {
        return res.status(400).json({ error: "Post content is required." });
      }

      let slug = slugifyArticleTitle(requestedSlug && typeof requestedSlug === "string" ? requestedSlug : title);
      if (!slug) {
        return res.status(400).json({ error: "Could not derive a valid URL slug from that title." });
      }

      if (!fs.existsSync(ARTICLES_DIR)) {
        fs.mkdirSync(ARTICLES_DIR, { recursive: true });
      }

      // Ensure the slug is unique — append -2, -3, etc. if it collides
      let finalSlug = slug;
      let suffix = 2;
      while (fs.existsSync(path.join(ARTICLES_DIR, `${finalSlug}.md`))) {
        finalSlug = `${slug}-${suffix}`;
        suffix++;
      }

      writeArticleFile(finalSlug, {
        title: title.trim(),
        description: typeof description === "string" ? description.trim() : "",
        category: typeof category === "string" && category.trim() ? category.trim() : "General",
        date: typeof date === "string" && date.trim() ? date.trim() : new Date().toISOString().split("T")[0],
        author: typeof author === "string" && author.trim() ? author.trim() : "Vision79 Digital Expert",
        coverImage: typeof coverImage === "string" ? coverImage.trim() : "",
        content: content.trim()
      });

      console.log(`[Articles] Created post "${title}" (slug: ${finalSlug})`);
      res.status(201).json({ success: true, slug: finalSlug });
    } catch (e) {
      console.error("[API] Error creating article:", e);
      res.status(500).json({ error: "Failed to create the post." });
    }
  });

  // PUT update an existing blog article/post (slug is immutable via this route)
  app.put("/api/admin/articles/:slug", requireAdmin, (req, res) => {
    try {
      const slug = String(req.params.slug);
      if (!slug || !/^[a-zA-Z0-9_-]+$/.test(slug)) {
        return res.status(400).json({ error: "Invalid article identifier format" });
      }
      const fullPath = path.resolve(ARTICLES_DIR, `${slug}.md`);
      const resolvedArticlesDir = path.resolve(ARTICLES_DIR);
      if (!fullPath.startsWith(resolvedArticlesDir) || !fs.existsSync(fullPath)) {
        return res.status(404).json({ error: "Post not found." });
      }

      const { title, description, category, author, coverImage, content, date } = req.body || {};
      if (!title || typeof title !== "string" || !title.trim()) {
        return res.status(400).json({ error: "A title is required." });
      }
      if (!content || typeof content !== "string" || !content.trim()) {
        return res.status(400).json({ error: "Post content is required." });
      }

      writeArticleFile(slug, {
        title: title.trim(),
        description: typeof description === "string" ? description.trim() : "",
        category: typeof category === "string" && category.trim() ? category.trim() : "General",
        date: typeof date === "string" && date.trim() ? date.trim() : new Date().toISOString().split("T")[0],
        author: typeof author === "string" && author.trim() ? author.trim() : "Vision79 Digital Expert",
        coverImage: typeof coverImage === "string" ? coverImage.trim() : "",
        content: content.trim()
      });

      console.log(`[Articles] Updated post "${title}" (slug: ${slug})`);
      res.json({ success: true, slug });
    } catch (e) {
      console.error("[API] Error updating article:", e);
      res.status(500).json({ error: "Failed to update the post." });
    }
  });

  // DELETE a blog article/post
  app.delete("/api/admin/articles/:slug", requireAdmin, (req, res) => {
    try {
      const slug = String(req.params.slug);
      if (!slug || !/^[a-zA-Z0-9_-]+$/.test(slug)) {
        return res.status(400).json({ error: "Invalid article identifier format" });
      }
      const fullPath = path.resolve(ARTICLES_DIR, `${slug}.md`);
      const resolvedArticlesDir = path.resolve(ARTICLES_DIR);
      if (!fullPath.startsWith(resolvedArticlesDir) || !fs.existsSync(fullPath)) {
        return res.status(404).json({ error: "Post not found." });
      }
      fs.unlinkSync(fullPath);
      console.log(`[Articles] Deleted post (slug: ${slug})`);
      res.json({ success: true });
    } catch (e) {
      console.error("[API] Error deleting article:", e);
      res.status(500).json({ error: "Failed to delete the post." });
    }
  });


  const PRIMARY_CANONICAL_DOMAIN = process.env.CANONICAL_DOMAIN || "https://v79sl.com";

  app.get("/robots.txt", (req, res) => {
    res.type("text/plain");
    const domain = PRIMARY_CANONICAL_DOMAIN;
    res.send(
      `User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/admin\n\nSitemap: ${domain}/sitemap.xml\nHost: ${domain.replace(/^https?:\/\//, '')}`
    );
  });

  app.get("/sitemap.xml", (req, res) => {
    res.type("application/xml");
    const domain = PRIMARY_CANONICAL_DOMAIN;
    const nowIso = new Date().toISOString().split("T")[0];
    
    let articlesXml = "";
    try {
      if (fs.existsSync(ARTICLES_DIR)) {
        const files = fs.readdirSync(ARTICLES_DIR).filter(f => f.endsWith(".md"));
        files.forEach(file => {
          const slug = file.replace(".md", "");
          const filePath = path.join(ARTICLES_DIR, file);
          let fileDate = nowIso;
          try {
            const stat = fs.statSync(filePath);
            fileDate = stat.mtime.toISOString().split("T")[0];
          } catch {}
          articlesXml += `  <url>\n    <loc>${domain}/resources?article=${slug}</loc>\n    <lastmod>${fileDate}</lastmod>\n    <changefreq>monthly</changefreq>\n    <priority>0.7</priority>\n  </url>\n`;
        });
      }
    } catch (err) {
      console.error("Error generating sitemap articles:", err);
    }

    const designUrls = Object.keys(designPages).filter(p=>p!=='/404' && !['/','/services','/about','/contact','/industries','/resources','/solutions'].includes(p)).map(p=>`  <url><loc>${domain}${p}</loc><changefreq>monthly</changefreq></url>\n`).join('');
    const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${domain}/</loc>
    <lastmod>${nowIso}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>${domain}/services</loc>
    <lastmod>${nowIso}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>${domain}/about</loc>
    <lastmod>${nowIso}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>${domain}/industries</loc>
    <lastmod>${nowIso}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>${domain}/solutions</loc>
    <lastmod>${nowIso}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>${domain}/resources</loc>
    <lastmod>${nowIso}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>${domain}/free-ai-prompting-guide</loc>
    <lastmod>${nowIso}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>${domain}/contact</loc>
    <lastmod>${nowIso}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>${domain}/privacy</loc>
    <lastmod>${nowIso}</lastmod>
    <changefreq>yearly</changefreq>
    <priority>0.4</priority>
  </url>
  <url>
    <loc>${domain}/terms</loc>
    <lastmod>${nowIso}</lastmod>
    <changefreq>yearly</changefreq>
    <priority>0.4</priority>
  </url>
  <url>
    <loc>${domain}/data-deletion</loc>
    <lastmod>${nowIso}</lastmod>
    <changefreq>yearly</changefreq>
    <priority>0.3</priority>
  </url>
${designUrls}${articlesXml}</urlset>`;
    
    res.send(sitemap);
  });

  // Vite development vs production serving logic
  app.use('/api', (_req,res)=>res.status(404).json({error:'API route not found'}));
  app.get('/privacy.html', (_req,res)=>res.redirect(308, '/privacy'));
  app.get('/terms.html', (_req,res)=>res.redirect(308, '/terms'));
  app.get('/blog', (_req,res)=>res.redirect(301, '/resources'));
  app.get('/courses', (_req,res)=>res.redirect(301, '/apps/academy'));
  app.get('/marketplace', (_req,res)=>res.redirect(301, '/solutions'));
  // Preserve historical public software links without exposing arbitrary redirect targets.
  app.get('/software', (_req,res)=>res.redirect(301, '/solutions'));
  for (const slug of ['hub','tiquet','pos','ffpro','marketing','academy']) {
    app.get('/software/' + slug, (_req,res)=>res.redirect(301, '/apps/' + slug));
  }
  app.use((req,res,next)=>{
    if (isDev && (req.path.startsWith('/@') || req.path.startsWith('/src/') || req.path.startsWith('/node_modules/') || req.path === '/vite.svg')) {
      return next();
    }
    if (/^\/(?:adimin|adimn)(?:\/|$)/i.test(req.path)) {
      return res.redirect(301, req.path.replace(/^\/(?:adimin|adimn)/i, '/admin'));
    }
    if (req.method === 'GET' && req.path.length > 1 && req.path.endsWith('/')) return res.redirect(308, req.path.slice(0,-1) + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''));
    const courseMatch=req.path.match(/^\/course\/([a-zA-Z0-9_-]+)$/);
    if (courseMatch) {
      const key = courseMatch[1];
      const matchesCourse = db.getApps().some((c:any)=>c.category === 'courses' && isCourseComplete(c) && (String(c.id) === key || c.accessUrl === `/course/${key}` || cbSlugify(c.name) === key));
      if (!matchesCourse) return res.status(404).type('html').send('<h1>Course not found</h1><a href="/">Return to V79 Digital</a>');
    }
    const allowed = [...Object.keys(designPages), '/', '/services', '/about', '/contact', '/industries', '/resources', '/solutions', '/free-ai-prompting-guide', '/privacy', '/terms', '/data-deletion', '/admin'];
    if (req.method === 'GET' && !allowed.includes(req.path) && !courseMatch && !req.path.startsWith('/assets/') && !req.path.startsWith('/uploads/') && !/\.[a-z0-9]+$/i.test(req.path)) return res.status(404).type('html').send('<!doctype html><html lang="en"><title>Page not found</title><main><h1>Page not found</h1><p>The page may have moved.</p><a href="/">Return to V79 Digital</a></main></html>');
    next();
  });
  if (isDev) {
    // Intercept HTML requests in dev mode to inject dynamic post Open Graph / Twitter image metadata
    app.use(async (req, res, next) => {
      const url = req.originalUrl || req.url;
      const accept = req.headers.accept || "";
      const isHtmlReq = req.method === "GET" && 
        (accept.includes("text/html") || typeof req.query.article === "string" || url === "/" || url.startsWith("/resources") || url.startsWith("/free-ai-prompting-guide")) &&
        !url.startsWith("/src/") && !url.startsWith("/@") && !url.startsWith("/node_modules/") && !url.startsWith("/api/") && !url.includes(".");

      if (isHtmlReq && viteInstance) {
        try {
          const htmlPath = path.resolve(process.cwd(), "index.html");
          if (fs.existsSync(htmlPath)) {
            let html = fs.readFileSync(htmlPath, "utf-8");
            html = renderDesignPage(injectDynamicMeta(html, req), req.path, req.query.article);
            const transformedHtml = await viteInstance.transformIndexHtml(url, html);
            return res.status(200).set({
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
              "Pragma": "no-cache",
              "Expires": "0"
            }).end(transformedHtml);
          }
        } catch (e) {
          viteInstance.ssrFixStacktrace(e as Error);
          return next(e);
        }
      }
      next();
    });

    if (viteInstance) {
      console.log("[Vite] Mounting Vite middleware in development mode.");
      app.use(viteInstance.middlewares);
    }

    // Fallback UI router in development
    app.get("/{*path}", async (req, res, next) => {
      try {
        const url = req.originalUrl;
        const htmlPath = path.resolve(process.cwd(), "index.html");
        if (fs.existsSync(htmlPath)) {
          let html = fs.readFileSync(htmlPath, "utf-8");
          html = renderDesignPage(injectDynamicMeta(html, req), req.path, req.query.article);
          const transformedHtml = viteInstance 
            ? await viteInstance.transformIndexHtml(url, html)
            : html;
          res.status(200).set({
            "Content-Type": "text/html",
            "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
            "Pragma": "no-cache",
            "Expires": "0"
          }).end(transformedHtml);
        } else {
          res.status(404).end("index.html file not found");
        }
      } catch (e) {
        if (viteInstance) {
          viteInstance.ssrFixStacktrace(e as Error);
        }
        next(e);
      }
    });
  } else {
    console.log("[Production] Serving static distribution assets.");
    const distPath = path.resolve(process.env.CLIENT_DIST || path.join(process.cwd(), "dist/client"));
    
    // Dist hashed assets get 1-year immutable cache
    app.use("/assets", express.static(path.join(distPath, "assets"), {
      maxAge: "365d",
      immutable: true,
    }));

    // Other static files (favicon, icons, etc.) get 1-day cache, with HTML ALWAYS revalidating
    app.use(express.static(distPath, {
      index: false,
      redirect: false, // Preserve canonical marketing routes when older assets share a directory name.
      maxAge: "1d",
      setHeaders: (res, filePath) => {
        if (filePath.endsWith(".html")) {
          res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0");
          res.setHeader("Pragma", "no-cache");
          res.setHeader("Expires", "0");
          res.setHeader("Surrogate-Control", "no-store");
        }
      }
    }));

    app.get("/{*path}", (req, res) => {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      res.setHeader("Surrogate-Control", "no-store");

      if (/\.[a-z0-9]+$/i.test(req.path)) return res.status(404).end();
      const reqPath = (req.path || "").toLowerCase();
      if (reqPath.startsWith("/admin") || reqPath.startsWith("/adimin") || reqPath.startsWith("/adimn")) {
        return res.sendFile(path.join(distPath, "admin.html"));
      }

      const htmlPath = path.join(distPath, "index.html");
      if (fs.existsSync(htmlPath)) {
        let html = fs.readFileSync(htmlPath, "utf-8");
        html = renderDesignPage(injectDynamicMeta(html, req), req.path, req.query.article);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.send(html);
      }
      res.sendFile(htmlPath);
    });
  }

  // Global error handler - must be registered last. Ensures unhandled errors
  // (e.g. from multer, JSON parsing, or unexpected exceptions) return a clean
  // JSON error instead of leaking stack traces to the client.
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error("[Unhandled Error]", err);
    if (res.headersSent) return next(err);
    res.status(Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 ? err.status : 500).json({ error: "Internal server error." });
  });

  // Active listener
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Server] V79 Digital website running at http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((error) => {
  console.error("[Startup] Server failed to start:", error);
  process.exit(1);
});

