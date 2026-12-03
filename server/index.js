import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import cookieParser from "cookie-parser";
import express from "express";
import rateLimit from "express-rate-limit";
import mysql from "mysql2/promise";
import { z } from "zod";
import { adminAuth } from "./firebaseAdmin.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT || process.env.API_PORT || 3001);
const SESSION_COOKIE = "pathway_session";
const SESSION_MS = 12 * 60 * 60 * 1000;
const EMAIL = z.string().trim().email().max(254);
const PASSWORD = z.string().min(8).max(128).regex(/[A-Za-z]/).regex(/\d/);

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required. See .env.example.");
if ((process.env.SESSION_SECRET || "").length < 32) throw new Error("Set SESSION_SECRET to a random value of at least 32 characters.");
if (process.env.NODE_ENV === "production" && process.env.DEV_SHOW_OTP === "true") {
  throw new Error("Production safety check failed: DEV_SHOW_OTP must be disabled (false) in production.");
}

const databaseUrl = new URL(process.env.DATABASE_URL);
const pool = mysql.createPool({
  host: databaseUrl.hostname,
  port: Number(databaseUrl.port || 3306),
  user: decodeURIComponent(databaseUrl.username),
  password: decodeURIComponent(databaseUrl.password),
  database: decodeURIComponent(databaseUrl.pathname.replace(/^\//, "")),
  connectionLimit: 10,
  timezone: "Z",
  charset: "utf8mb4",
  enableKeepAlive: true,
});
const app = express();
app.disable("x-powered-by");
app.use("/api", (req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  const origin = req.get("origin");
  if (!origin) return next();
  try {
    const originHost = new URL(origin).host;
    const reqHost = req.get("host");
    const isDev = process.env.NODE_ENV !== "production";
    const isLocalDev = isDev && (
      (originHost.startsWith("localhost:") || originHost.startsWith("127.0.0.1:")) &&
      (reqHost.startsWith("localhost:") || reqHost.startsWith("127.0.0.1:"))
    );
    if (!isLocalDev && originHost !== reqHost) return result(res, 403, { success: false, code: "BAD_ORIGIN" });
    return next();
  } catch { return result(res, 403, { success: false, code: "BAD_ORIGIN" }); }
});
app.use(express.json({ limit: "8mb" }));
app.use(cookieParser());

const rateLimitHandler = (_req, res) => result(res, 429, {
  success: false,
  code: "RATE_LIMITED",
  message: "Too many sign-in attempts. Please wait a few minutes, then try again.",
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.AUTH_IP_LIMIT || 8),
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});
const resolveEmailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.AUTH_RESOLVE_IP_LIMIT || 8),
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});

function result(res, status, body) { return res.status(status).json(body); }
function hashToken(value) { return crypto.createHash("sha256").update(value).digest("hex"); }
function normalizedEmail(value) { return String(value || "").trim().toLowerCase(); }
function withoutPasswords(input) {
  const state = structuredClone(input);
  if (state.principal) {
    delete state.principal.password;
    delete state.principal.profilePhoto;
  }
  for (const account of [...(state.coordinators || []), ...(state.teachers || [])]) {
    delete account.password;
    delete account.profilePhoto;
  }
  return state;
}
function publicUser(user) {
  return { id: user.entity_id, username: user.username, name: user.display_name, role: user.role, profilePhoto: user.profile_photo || null };
}
function setSessionCookie(res, token) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MS,
  });
}
function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/" });
}

async function stateRow(connection = pool, { forUpdate = false } = {}) {
  const [rows] = await connection.execute(`SELECT payload, version FROM app_state WHERE state_id=1${forUpdate ? " FOR UPDATE" : ""}`);
  if (!rows.length) return null;
  return { state: typeof rows[0].payload === "string" ? JSON.parse(rows[0].payload) : rows[0].payload, version: Number(rows[0].version) };
}

function parseIfMatchVersion(headerValue) {
  if (!headerValue) return null;
  const cleaned = String(headerValue).trim().replace(/^W\//, "").replace(/^"+|"+$/g, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const num = Number(cleaned);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

async function authenticate(req, res, next) {
  try {
    const token = req.cookies[SESSION_COOKIE];
    if (!token) return result(res, 401, { success: false, code: "UNAUTHENTICATED" });
    const [rows] = await pool.execute(
      `SELECT u.id, u.entity_id, u.username, u.display_name, u.role, u.is_active, u.profile_photo
       FROM web_sessions s JOIN users u ON u.id=s.user_id
       WHERE s.token_hash=? AND s.expires_at > UTC_TIMESTAMP(3) LIMIT 1`,
      [hashToken(token)],
    );
    if (!rows.length || !rows[0].is_active) {
      clearSessionCookie(res);
      return result(res, 401, { success: false, code: "UNAUTHENTICATED" });
    }
    req.user = rows[0];
    return next();
  } catch (error) { return next(error); }
}

function requireRole(...roles) {
  return (req, res, next) => roles.includes(req.user.role)
    ? next()
    : result(res, 403, { success: false, code: "FORBIDDEN", message: "This account does not have permission for that action." });
}

async function ensureUniqueAccounts(connection, state) {
  const accounts = [
    { role: "principal", entityId: "principal", account: state.principal },
    ...(state.coordinators || []).map(account => ({ role: "coordinator", entityId: account.id, account })),
    ...(state.teachers || []).map(account => ({ role: "teacher", entityId: account.id, account })),
  ];
  const usernames = new Set();
  const emails = new Set();
  for (const entry of accounts) {
    const account = entry.account || {};
    const username = String(account.username || "").trim().toLowerCase();
    const email = normalizedEmail(account.email);
    if (!username) continue;
    if (usernames.has(username)) throw Object.assign(new Error("Each account must have a unique username."), { status: 409, code: "USERNAME_TAKEN" });
    usernames.add(username);
    if (email && emails.has(email)) throw Object.assign(new Error("Each account must have a unique email address."), { status: 409, code: "EMAIL_TAKEN" });
    if (email) emails.add(email);
  }
  const teacherIds = (state.teachers || []).map(t => String(t.id));
  const coordinatorIds = (state.coordinators || []).map(c => String(c.id));
  // Clean up orphaned inactive user rows that are completely absent from app_state
  // (for example, from an earlier stale-tab overwrite), while preserving all
  // deactivated or archived accounts whose entity_id still exists in app_state.
  if (teacherIds.length) {
    await connection.query(
      `DELETE FROM users WHERE role='teacher' AND is_active=FALSE AND entity_id NOT IN (${teacherIds.map(() => "?").join(",")})`,
      teacherIds,
    );
  } else {
    await connection.execute("DELETE FROM users WHERE role='teacher' AND is_active=FALSE");
  }
  if (coordinatorIds.length) {
    await connection.query(
      `DELETE FROM users WHERE role='coordinator' AND is_active=FALSE AND entity_id NOT IN (${coordinatorIds.map(() => "?").join(",")})`,
      coordinatorIds,
    );
  } else {
    await connection.execute("DELETE FROM users WHERE role='coordinator' AND is_active=FALSE");
  }
  for (const { role, entityId, account } of accounts) {
    if (!account?.username || !account?.name) continue;
    const email = normalizedEmail(account.email) || null;
    const [existingRows] = await connection.execute("SELECT id, email, normalized_email, firebase_uid FROM users WHERE role=? AND entity_id=? LIMIT 1", [role, String(entityId)]);
    const existing = existingRows[0];
    if (!email && !existing) continue;
    const effectiveEmail = email || existing.email;
    const effectiveNormalizedEmail = email || existing.normalized_email;
    account.email = effectiveEmail || "";
    account.username = String(account.username).trim();
    if (effectiveNormalizedEmail) {
      const [taken] = await connection.execute(
        "SELECT role, entity_id FROM users WHERE normalized_email=? AND NOT (role=? AND entity_id=?) LIMIT 1",
        [effectiveNormalizedEmail, role, String(entityId)]
      );
      if (taken.length) {
        throw Object.assign(
          new Error(`The email address ${effectiveNormalizedEmail} is already registered to another account (${account.name || entityId}). Each person must have a unique email.`),
          { status: 409, code: "EMAIL_TAKEN" }
        );
      }
    }
    let firebaseUid = existing?.firebase_uid || null;
    const existingNormalizedEmail = normalizedEmail(existing?.normalized_email || existing?.email);
    const needsFirebaseLookup = !!effectiveNormalizedEmail && (
      !firebaseUid || existingNormalizedEmail !== effectiveNormalizedEmail
    );
    if (needsFirebaseLookup) {
      firebaseUid = null;
      try {
        const record = await adminAuth.getUserByEmail(effectiveNormalizedEmail);
        firebaseUid = record.uid;
      } catch (err) {
        if (err.code === "auth/user-not-found") {
          const randomPassword = crypto.randomBytes(32).toString("base64url") + "!A9";
          const newRecord = await adminAuth.createUser({
            email: effectiveNormalizedEmail,
            displayName: String(account.name).trim(),
            password: randomPassword,
          });
          firebaseUid = newRecord.uid;
        } else if (err.code === "auth/invalid-email") {
          throw Object.assign(new Error("Invalid email address format for " + account.name), { status: 400, code: "INVALID_EMAIL" });
        } else {
          console.error("Firebase error during ensureUniqueAccounts:", err.message);
          throw Object.assign(new Error(err.message || "Could not register user with authentication provider."), { status: 500, code: "AUTH_PROVISION_ERROR" });
        }
      }
    }
    const username = String(account.username).trim();
    if (existing) {
      await connection.execute(
        `UPDATE users SET username=?, email=?, normalized_email=?, firebase_uid=?, display_name=?, is_active=? WHERE id=?`,
        [username, effectiveEmail, effectiveNormalizedEmail, firebaseUid, String(account.name).trim(), Boolean(account.active !== false && !account.deleted), existing.id],
      );
    } else {
      const id = crypto.randomUUID();
      await connection.execute(
        `INSERT INTO users (id, entity_id, username, email, normalized_email, firebase_uid, display_name, role, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, String(entityId), username, effectiveEmail, effectiveNormalizedEmail, firebaseUid, String(account.name).trim(), role, Boolean(account.active !== false && !account.deleted)],
      );
    }
  }
  if (teacherIds.length) {
    await connection.query(`UPDATE users SET is_active=FALSE WHERE role='teacher' AND entity_id NOT IN (${teacherIds.map(() => "?").join(",")})`, teacherIds);
  } else {
    await connection.execute("UPDATE users SET is_active=FALSE WHERE role='teacher'");
  }
  if (coordinatorIds.length) {
    await connection.query(`UPDATE users SET is_active=FALSE WHERE role='coordinator' AND entity_id NOT IN (${coordinatorIds.map(() => "?").join(",")})`, coordinatorIds);
  } else {
    await connection.execute("UPDATE users SET is_active=FALSE WHERE role='coordinator'");
  }
  await connection.execute("DELETE s FROM web_sessions s JOIN users u ON u.id = s.user_id WHERE u.is_active = FALSE");
}

function isDateBlockedForTeacher(teacher, dateStr) {
  if (!teacher || !dateStr) return false;
  const inactiveFrom = teacher.inactiveFrom || (teacher.active === false ? "1970-01-01" : null);
  if (inactiveFrom && dateStr >= inactiveFrom) return true;
  if (Array.isArray(teacher.inactiveGaps)) {
    if (teacher.inactiveGaps.some(g => g?.from && g?.to && dateStr >= g.from && dateStr < g.to)) return true;
  }
  return false;
}

function validateDeactivatedTeacherRecordEdits(previousState, nextState) {
  const teachers = nextState?.teachers || [];
  const prevMonthly = previousState?.monthly || {};
  const nextMonthly = nextState?.monthly || {};
  const reject = (message) => Object.assign(new Error(message), { status: 400, code: "DEACTIVATED_TEACHER_RECORD_LOCKED" });

  for (const teacher of teachers) {
    const inactiveFrom = teacher.inactiveFrom || (teacher.active === false ? "1970-01-01" : null);
    const hasInactiveGaps = Array.isArray(teacher.inactiveGaps) && teacher.inactiveGaps.length > 0;
    if (!inactiveFrom && !hasInactiveGaps) continue;

    const prevTeacherMonths = prevMonthly[teacher.id] || {};
    const nextTeacherMonths = nextMonthly[teacher.id] || {};
    const monthKeys = new Set([...Object.keys(prevTeacherMonths), ...Object.keys(nextTeacherMonths)]);

    for (const mk of monthKeys) {
      const prevRec = prevTeacherMonths[mk] || {};
      const nextRec = nextTeacherMonths[mk] || {};
      if (JSON.stringify(prevRec) === JSON.stringify(nextRec)) continue;

      const prevAtt = prevRec.attendance || {};
      const nextAtt = nextRec.attendance || {};
      for (const dateStr of new Set([...Object.keys(prevAtt), ...Object.keys(nextAtt)])) {
        if ((prevAtt[dateStr] || null) !== (nextAtt[dateStr] || null) && isDateBlockedForTeacher(teacher, dateStr)) {
          throw reject("Cannot add or edit attendance dated on or after the teacher's deactivation date.");
        }
      }

      const prevObs = new Map((prevRec.discipline?.observations || []).map(o => [o.id, o]));
      for (const obs of (nextRec.discipline?.observations || [])) {
        const prior = prevObs.get(obs.id);
        if ((!prior || JSON.stringify(prior) !== JSON.stringify(obs)) && isDateBlockedForTeacher(teacher, obs.date)) {
          throw reject("Cannot add or edit classroom observations dated on or after the teacher's deactivation date.");
        }
      }

      const prevInit = new Map((prevRec.initiative?.entries || []).map(e => [e.id, e]));
      for (const entry of (nextRec.initiative?.entries || [])) {
        const prior = prevInit.get(entry.id);
        if ((!prior || JSON.stringify(prior) !== JSON.stringify(entry)) && isDateBlockedForTeacher(teacher, entry.date)) {
          throw reject("Cannot add or edit teacher initiatives dated on or after the teacher's deactivation date.");
        }
      }

      const prevSyl = new Map((prevRec.syllabus || []).map(r => [r.id, r]));
      for (const row of (nextRec.syllabus || [])) {
        const prior = prevSyl.get(row.id);
        if (!prior && !row.planned && !row.completed && !row.entryDate) continue;
        const changed = !prior || prior.planned !== row.planned || prior.completed !== row.completed || prior.entryDate !== row.entryDate;
        if (!changed) continue;
        if (row.entryDate) {
          if (isDateBlockedForTeacher(teacher, row.entryDate)) {
            throw reject("Cannot add or edit syllabus records dated on or after the teacher's deactivation date.");
          }
        } else if (inactiveFrom && mk >= inactiveFrom.slice(0, 7)) {
          throw reject("Syllabus entry date must be before the teacher's deactivation date.");
        }
      }

      const prevAsm = new Map((prevRec.assessment || []).map(r => [r.id, r]));
      for (const row of (nextRec.assessment || [])) {
        const prior = prevAsm.get(row.id);
        if (!prior && !row.touched && !row.entryDate) continue;
        const changed = !prior || Boolean(prior.touched) !== Boolean(row.touched) || prior.entryDate !== row.entryDate || JSON.stringify(prior.marks || {}) !== JSON.stringify(row.marks || {});
        if (!changed) continue;
        if (row.entryDate) {
          if (isDateBlockedForTeacher(teacher, row.entryDate)) {
            throw reject("Cannot add or edit assessment records dated on or after the teacher's deactivation date.");
          }
        } else if (inactiveFrom && mk >= inactiveFrom.slice(0, 7)) {
          throw reject("Assessment entry date must be before the teacher's deactivation date.");
        }
      }

      const prevGen = prevRec.assessmentGeneral;
      const nextGen = nextRec.assessmentGeneral;
      if (nextGen && (nextGen.touched || nextGen.entryDate)) {
        const changed = !prevGen || Boolean(prevGen.touched) !== Boolean(nextGen.touched) || prevGen.entryDate !== nextGen.entryDate || JSON.stringify(prevGen.marks || {}) !== JSON.stringify(nextGen.marks || {});
        if (changed) {
          if (nextGen.entryDate) {
            if (isDateBlockedForTeacher(teacher, nextGen.entryDate)) {
              throw reject("Cannot add or edit assessment records dated on or after the teacher's deactivation date.");
            }
          } else if (inactiveFrom && mk >= inactiveFrom.slice(0, 7)) {
            throw reject("Assessment entry date must be before the teacher's deactivation date.");
          }
        }
      }
    }
  }
}

app.get("/api/health", async (_req, res, next) => {
  try { await pool.query("SELECT 1"); return result(res, 200, { success: true, database: "connected" }); }
  catch (error) { return next(error); }
});

app.post("/api/auth/login", authLimiter, async (req, res, next) => {
  try {
    const parsed = z.object({ username: z.string().trim().min(1).max(100), password: z.string().min(1).max(128) }).safeParse(req.body);
    if (!parsed.success) return result(res, 400, { success: false, code: "INVALID_INPUT", message: "Enter your username and password." });
    const [rows] = await pool.execute("SELECT * FROM users WHERE username=? LIMIT 1", [parsed.data.username.trim()]);
    const user = rows[0];
    if (!user || !user.is_active) return result(res, 401, { success: false, code: "INVALID_CREDENTIALS", message: "Invalid username or password." });
    if (!user.password_hash) return result(res, 401, { success: false, code: "FIRST_PASSWORD_REQUIRED", message: "Use Forgot Password to verify your email and set your first password." });
    if (!(await bcrypt.compare(parsed.data.password, user.password_hash))) return result(res, 401, { success: false, code: "INVALID_CREDENTIALS", message: "Invalid username or password." });
    const token = crypto.randomBytes(32).toString("base64url");
    await pool.execute("INSERT INTO web_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)", [hashToken(token), user.id, new Date(Date.now() + SESSION_MS)]);
    setSessionCookie(res, token);
    return result(res, 200, { success: true, user: publicUser(user) });
  } catch (error) { return next(error); }
});

// Resolves a username or email to the user's registered email address.
// Allows staff to type either their username or their email into the login field.
app.post("/api/auth/resolve-email", resolveEmailLimiter, async (req, res, next) => {
  try {
    const parsed = z.object({ identifier: z.string().trim().min(1).max(254) }).safeParse(req.body);
    if (!parsed.success) return result(res, 400, { success: false, code: "INVALID_INPUT", message: "Enter your username or email." });
    const id = parsed.data.identifier.toLowerCase();
    if (id.includes("@")) {
      return result(res, 200, { success: true, email: id });
    }
    const [rows] = await pool.execute("SELECT normalized_email, is_active FROM users WHERE username=? LIMIT 1", [id]);
    if (rows.length && !rows[0].is_active) {
      return result(res, 403, { success: false, code: "ACCOUNT_INACTIVE", message: "This account has been deactivated. Contact the Principal." });
    }
    if (rows.length && rows[0].normalized_email) {
      return result(res, 200, { success: true, email: rows[0].normalized_email });
    }
    return result(res, 200, { success: true, email: null });
  } catch (error) { return next(error); }
});

// ── Firebase ID-token login ────────────────────────────────────────────────
// Called by the frontend after signInWithEmailAndPassword succeeds in Firebase.
// Flow:
//   1. Verify the Firebase ID token with Admin SDK (cryptographic, server-side).
//   2. Extract the email and look it up in our MySQL users table.
//      → Rejects any email that the Principal never added (can't self-register).
//   3. On first login: store firebase_uid so the account is permanently linked.
//      On repeat logins: confirm the uid still matches (guards against a
//      Firebase account being replaced under the same email).
//   4. Create the same HTTP-only cookie session that the existing login uses.
//      Everything downstream (authenticate middleware, role checks, /api/state)
//      is completely unchanged.
app.post("/api/auth/firebase-login", authLimiter, async (req, res, next) => {
  try {
    const parsed = z.object({ idToken: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) {
      return result(res, 400, { success: false, code: "INVALID_INPUT", message: "ID token is required." });
    }

    // 1. Verify the token with Firebase Admin — rejects expired / tampered tokens.
    let decoded;
    try {
      decoded = await adminAuth.verifyIdToken(parsed.data.idToken);
    } catch (firebaseError) {
      // Map Firebase error codes to safe, generic messages.
      const code = firebaseError.code || "";
      if (code.includes("expired") || code.includes("EXPIRED")) {
        return result(res, 401, { success: false, code: "TOKEN_EXPIRED", message: "Your session has expired. Please sign in again." });
      }
      return result(res, 401, { success: false, code: "INVALID_TOKEN", message: "Authentication failed. Please sign in again." });
    }

    const firebaseUid   = decoded.uid;
    const firebaseEmail = normalizedEmail(decoded.email || "");

    if (!firebaseEmail) {
      return result(res, 401, { success: false, code: "NO_EMAIL", message: "Your Firebase account has no email address." });
    }

    // 2. Find the MySQL user by normalised email.
    //    If the email isn't in our table the Principal never created this account
    //    — we must not let them in.
    const [rows] = await pool.execute(
      `SELECT id, entity_id, username, display_name, role, is_active, firebase_uid, profile_photo
         FROM users
        WHERE normalized_email = ? LIMIT 1`,
      [firebaseEmail],
    );

    if (!rows.length) {
      return result(res, 403, {
        success: false,
        code: "EMAIL_NOT_REGISTERED",
        message: "This email address is not registered in Pathway Excellence. Contact the Principal.",
      });
    }

    const user = rows[0];

    if (!user.is_active) {
      return result(res, 401, { success: false, code: "ACCOUNT_INACTIVE", message: "This account has been deactivated. Contact the Principal." });
    }

    // 3. Link or verify firebase_uid.
    if (!user.firebase_uid) {
      // First Firebase login for this MySQL user — store the uid.
      await pool.execute("UPDATE users SET firebase_uid = ? WHERE id = ?", [firebaseUid, user.id]);
    } else if (user.firebase_uid !== firebaseUid) {
      // The uid changed — this should never happen in normal use and indicates
      // something unusual (e.g. the Firebase account was deleted and recreated).
      // Refuse and ask an admin to investigate rather than silently re-linking.
      return result(res, 403, {
        success: false,
        code: "UID_MISMATCH",
        message: "Account link error. Please contact the Principal.",
      });
    }

    // 4. Create a session cookie — identical to the existing /api/auth/login flow.
    const token = crypto.randomBytes(32).toString("base64url");
    await pool.execute(
      "INSERT INTO web_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
      [hashToken(token), user.id, new Date(Date.now() + SESSION_MS)],
    );
    setSessionCookie(res, token);
    return result(res, 200, { success: true, user: publicUser(user) });
  } catch (error) { return next(error); }
});

app.get("/api/auth/session", async (req, res, next) => {
  try {
    const token = req.cookies[SESSION_COOKIE];
    if (!token) return result(res, 200, { success: true, authenticated: false, user: null });
    const [rows] = await pool.execute(
      `SELECT u.id, u.entity_id, u.username, u.display_name, u.role, u.is_active, u.profile_photo
       FROM web_sessions s JOIN users u ON u.id=s.user_id
       WHERE s.token_hash=? AND s.expires_at > UTC_TIMESTAMP(3) LIMIT 1`, [hashToken(token)],
    );
    if (!rows.length || !rows[0].is_active) {
      clearSessionCookie(res);
      return result(res, 200, { success: true, authenticated: false, user: null });
    }
    return result(res, 200, { success: true, authenticated: true, user: publicUser(rows[0]) });
  } catch (error) { return next(error); }
});

app.put("/api/profile/photo", authenticate, async (req, res, next) => {
  const parsed = z.object({ photo: z.string().max(500_000).nullable() }).safeParse(req.body);
  if (!parsed.success) return result(res, 400, { success: false, code: "INVALID_PROFILE_PHOTO", message: "The profile photo is invalid or too large." });
  const photo = parsed.data.photo;
  if (photo !== null) {
    const match = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(photo);
    const bytes = match ? Buffer.from(match[1], "base64") : null;
    if (!match || !bytes?.length || bytes.length > 375_000 || bytes.toString("base64") !== match[1]) {
      return result(res, 400, { success: false, code: "INVALID_PROFILE_PHOTO", message: "Use a JPEG, PNG, or WebP image smaller than 375 KB." });
    }
  }
  try {
    await pool.execute("UPDATE users SET profile_photo=? WHERE id=?", [photo, req.user.id]);
    return result(res, 200, { success: true, profilePhoto: photo });
  } catch (error) { return next(error); }
});

app.post("/api/auth/logout", authenticate, async (req, res, next) => {
  try {
    await pool.execute("DELETE FROM web_sessions WHERE token_hash=?", [hashToken(req.cookies[SESSION_COOKIE])]);
    clearSessionCookie(res);
    return result(res, 200, { success: true });
  } catch (error) { return next(error); }
});

app.post("/api/auth/password/change", authenticate, async (req, res, next) => {
  try {
    const parsed = z.object({ currentPassword: z.string().min(1).max(128), newPassword: PASSWORD }).safeParse(req.body);
    if (!parsed.success) return result(res, 400, { success: false, code: "WEAK_PASSWORD", message: "Use at least 8 characters with a letter and a number." });
    const [rows] = await pool.execute("SELECT password_hash FROM users WHERE id=? LIMIT 1", [req.user.id]);
    if (!rows[0]?.password_hash || !(await bcrypt.compare(parsed.data.currentPassword, rows[0].password_hash))) {
      return result(res, 400, { success: false, code: "INVALID_CURRENT_PASSWORD", message: "Current password is incorrect." });
    }
    const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
    await pool.execute("UPDATE users SET password_hash=? WHERE id=?", [passwordHash, req.user.id]);
    await pool.execute("DELETE FROM web_sessions WHERE user_id=? AND token_hash<>?", [req.user.id, hashToken(req.cookies[SESSION_COOKIE])]);
    return result(res, 200, { success: true, message: "Password updated." });
  } catch (error) { return next(error); }
});

// Custom OTP endpoints have been retired in favor of Firebase Authentication email resets.
app.use("/api/auth/password-reset", (_req, res) => {
  return result(res, 410, {
    success: false,
    code: "ENDPOINT_DEPRECATED",
    message: "Custom OTP password reset has been retired. Password resets are handled via Firebase Authentication.",
  });
});

app.get("/api/state", authenticate, async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const row = await stateRow();
    if (!row) return result(res, 503, { success: false, code: "STATE_NOT_INITIALIZED", message: "The school state has not been initialized. Run npm run db:init." });
    let state = withoutPasswords(row.state);
    if (req.user.role === "principal" || req.user.role === "coordinator") {
      const [teacherAccounts] = await pool.execute(
        "SELECT entity_id, profile_photo FROM users WHERE role='teacher' AND profile_photo IS NOT NULL",
      );
      const photosById = new Map(teacherAccounts.map(account => [String(account.entity_id), account.profile_photo]));
      state.teachers = (state.teachers || []).map(teacher => ({
        ...teacher,
        profilePhoto: photosById.get(String(teacher.id)) || null,
      }));
    } else if (req.user.role === "teacher") {
      const teacherId = req.user.entity_id;
      state.teachers = (state.teachers || []).map(teacher => teacher.id === teacherId ? {
        ...teacher,
        profilePhoto: req.user.profile_photo || null,
      } : {
        id: teacher.id, name: teacher.name, role: teacher.role, active: teacher.active, deleted: teacher.deleted,
        joinedDate: teacher.joinedDate, inactiveFrom: teacher.inactiveFrom, leftDate: teacher.leftDate,
        classes: [], subjects: [], assignments: [], clubActivitiesAssigned: [], email: "", username: "",
      });
      state.monthly = state.monthly?.[teacherId] ? { [teacherId]: state.monthly[teacherId] } : {};
      state.clubLog = (state.clubLog || []).filter(item => item.teacherId === teacherId);
      state.auditLog = [];
      state.coordinators = [];
      state.principal = { name: "Principal", username: "", email: "" };
    }
    res.set("ETag", `"${row.version}"`);
    return result(res, 200, state);
  } catch (error) { return next(error); }
});

app.put("/api/state", authenticate, requireRole("principal", "coordinator"), async (req, res, next) => {
  const parsed = z.object({
    state: z.record(z.string(), z.unknown()),
    expectedVersion: z.number().int().positive().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return result(res, 400, { success: false, code: "INVALID_STATE", message: "The submitted school data is not valid." });
  const headerVersion = parseIfMatchVersion(req.get("if-match"));
  const expectedVersion = parsed.data.expectedVersion ?? headerVersion;
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const previous = await stateRow(connection, { forUpdate: true });
    if (previous && expectedVersion === null) {
      await connection.rollback();
      return result(res, 428, {
        success: false,
        code: "STATE_VERSION_REQUIRED",
        message: "Reload the latest school data before saving.",
      });
    }
    if (previous && expectedVersion !== null && expectedVersion !== previous.version) {
      await connection.rollback();
      return result(res, 409, {
        success: false,
        code: "STATE_CONFLICT",
        currentVersion: previous.version,
        message: "School data was updated by another user or tab. Please reload the latest data before saving.",
      });
    }
    const state = withoutPasswords(parsed.data.state);
    if (req.user.role === "coordinator" && previous) {
      // Coordinators may save teacher changes, but principal-managed settings
      // must always come from the server's current state, not the client copy.
      for (const key of ["principal", "coordinators", "assessmentCriteria", "assessmentCriteriaByMonth", "disciplineCriteria"]) {
        state[key] = previous.state[key];
      }
    }
    if (!state.principal || !Array.isArray(state.coordinators) || !Array.isArray(state.teachers)) {
      await connection.rollback();
      return result(res, 400, { success: false, code: "INVALID_STATE", message: "The school data is missing account lists." });
    }
    validateDeactivatedTeacherRecordEdits(previous?.state, state);
    await ensureUniqueAccounts(connection, state);
    if (previous) {
      await connection.execute("UPDATE app_state SET payload=?, version=version+1 WHERE state_id=1", [JSON.stringify(state)]);
    } else {
      await connection.execute("INSERT INTO app_state (state_id, payload) VALUES (1, ?)", [JSON.stringify(state)]);
    }
    const nextVersion = previous ? previous.version + 1 : 1;
    await connection.commit();
    res.set("ETag", `"${nextVersion}"`);
    return result(res, 200, { success: true, version: nextVersion });
  } catch (error) {
    await connection.rollback();
    return next(error);
  } finally { connection.release(); }
});

if (process.env.NODE_ENV === "production") {
  app.use("/api", (_req, res) => result(res, 404, { success: false, code: "NOT_FOUND" }));
  app.use(express.static(path.join(root, "dist"), { index: false }));
  app.get("/{*path}", (req, res, next) => {
    if (!req.accepts("html")) return next();
    res.sendFile(path.join(root, "dist", "index.html"), error => {
      if (error) next(error);
    });
  });
}

app.use((error, _req, res, _next) => {
  console.error(error);
  const status = Number(error.status) || (error.code === "ER_DUP_ENTRY" ? 409 : 500);
  const code = error.code === "ER_DUP_ENTRY" ? "ACCOUNT_CONFLICT" : (error.code || "SERVER_ERROR");
  return result(res, status, { success: false, code, message: status < 500 ? error.message : "The server could not complete that request." });
});

async function start() {
  const schemaPath = path.join(root, "server", "schema.sql");
  if (process.env.AUTO_CREATE_TABLES === "true") {
    const sql = await fs.readFile(schemaPath, "utf8");
    for (const statement of sql.split(";").map(s => s.trim()).filter(Boolean)) await pool.query(statement);
  }
  const [userTables] = await pool.execute(
    "SELECT 1 FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='users' LIMIT 1",
  );
  if (userTables.length) {
    const [photoColumns] = await pool.execute(
      "SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='users' AND column_name='profile_photo' LIMIT 1",
    );
    if (!photoColumns.length) await pool.execute("ALTER TABLE users ADD COLUMN profile_photo MEDIUMTEXT NULL");
  }
  await pool.query("SELECT 1");
  app.listen(PORT, "0.0.0.0", () => console.info(`Pathway Excellence API ready on http://localhost:${PORT}`));
}

start().catch(error => { console.error("Backend startup failed:", error.message); process.exit(1); });
