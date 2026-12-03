import { scrypt as nodeScrypt } from "node:crypto";
import { protocolRules, publicValidation, validatePacket } from "./rozum-v22/validator.js";

const MAX_AUTH_BODY_BYTES = 16 * 1024;
const MAX_PACKET_BYTES = 64 * 1024;
const SCRYPT_N = 2 ** 14;
const SCRYPT_R = 8;
const SCRYPT_P = 5;
const SCRYPT_MAX_MEMORY = 64 * 1024 * 1024;
const SESSION_TTL_HOURS_DEFAULT = 12;
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 128;
const AUTH_ROUTES = new Set([
  "/v1/auth/register",
  "/v1/auth/login",
  "/v1/auth/logout",
  "/v1/auth/me"
]);

class PortalError extends Error {
  constructor(code, status, message, headers = {}) {
    super(message);
    this.name = "PortalError";
    this.code = code;
    this.status = status;
    this.headers = headers;
  }
}

function utf8Size(value) {
  return new TextEncoder().encode(value).byteLength;
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeBase64Url(value) {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function bytesToHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

async function sha256(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

async function hmacSha256(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, value));
}

function constantTimeEqual(left, right) {
  const maxLength = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < maxLength; index += 1) {
    difference |= (left[index] || 0) ^ (right[index] || 0);
  }
  return difference === 0;
}

async function constantTimeSecretEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  return constantTimeEqual(await sha256(left), await sha256(right));
}

function scrypt(password, salt) {
  return new Promise((resolve, reject) => {
    nodeScrypt(password, salt, 32, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAX_MEMORY
    }, (error, derived) => error ? reject(error) : resolve(new Uint8Array(derived)));
  });
}

async function derivePasswordHash(password, salt, pepper) {
  const derived = await scrypt(password, salt);
  return hmacSha256(pepper, derived);
}

async function createPasswordRecord(password, pepper) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = await derivePasswordHash(password, salt, pepper);
  return {
    password_hash: encodeBase64Url(hash),
    password_salt: encodeBase64Url(salt),
    password_iterations: SCRYPT_N,
    password_algorithm: "scrypt-n16384-r8-p5+hmac-sha256"
  };
}

async function verifyPassword(password, user, pepper) {
  if (user.password_algorithm !== "scrypt-n16384-r8-p5+hmac-sha256" || Number(user.password_iterations) !== SCRYPT_N) {
    return false;
  }
  let salt;
  let expected;
  try {
    salt = decodeBase64Url(user.password_salt);
    expected = decodeBase64Url(user.password_hash);
  } catch {
    return false;
  }
  const actual = await derivePasswordHash(password, salt, pepper);
  return constantTimeEqual(actual, expected);
}

async function performDummyPasswordCheck(password, pepper) {
  const salt = decodeBase64Url("cm96dW0tcG9ydGFsLWR1bW15");
  await derivePasswordHash(password, salt, pepper);
}

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function cleanName(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/gu, " ") : "";
}

function validateDisplayName(value) {
  const displayName = cleanName(value);
  if (displayName.length < 2 || displayName.length > 80 || /[\u0000-\u001f\u007f]/u.test(displayName)) {
    throw new PortalError("DISPLAY_NAME_INVALID", 422, "Display name must contain 2 to 80 safe characters.");
  }
  return displayName;
}

function validateNewPassword(value) {
  const password = typeof value === "string" ? value : "";
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw new PortalError("PASSWORD_INVALID", 422, `Password must contain ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.`);
  }
  return password;
}

function validateRegistration(payload) {
  const email = normalizeEmail(payload.email);
  const displayName = validateDisplayName(payload.display_name);
  const password = validateNewPassword(payload.password);
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
    throw new PortalError("EMAIL_INVALID", 422, "A valid email address is required.");
  }
  return { email, displayName, password };
}

function sanitizeUser(user) {
  return {
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    role: user.role,
    status: user.status,
    created_at: user.created_at,
    last_login_at: user.last_login_at || null
  };
}

function sessionTtlHours(env) {
  const parsed = Number.parseInt(env.PORTAL_SESSION_TTL_HOURS || "", 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 168 ? parsed : SESSION_TTL_HOURS_DEFAULT;
}

async function parseJsonBody(request, maxBytes = MAX_AUTH_BODY_BYTES) {
  const mediaType = (request.headers.get("Content-Type") || "").split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    throw new PortalError("UNSUPPORTED_MEDIA_TYPE", 415, "Content-Type must be application/json.");
  }
  const declaredLength = Number(request.headers.get("Content-Length") || 0);
  if (declaredLength > maxBytes) throw new PortalError("PAYLOAD_TOO_LARGE", 413, "Request body is too large.");
  const raw = await request.text();
  if (utf8Size(raw) > maxBytes) throw new PortalError("PAYLOAD_TOO_LARGE", 413, "Request body is too large.");
  try {
    const payload = JSON.parse(raw);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("object required");
    return payload;
  } catch {
    throw new PortalError("MALFORMED_JSON", 400, "Request body must be a JSON object.");
  }
}

function bearerToken(request) {
  const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/u.exec(request.headers.get("Authorization") || "");
  return match?.[1] || null;
}

async function sessionHash(token) {
  return bytesToHex(await sha256(token));
}

async function rateLimitKey(env, request, action) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const digest = await hmacSha256(env.PORTAL_RATE_LIMIT_SECRET, new TextEncoder().encode(`${action}\n${ip}`));
  return bytesToHex(digest);
}

async function enforceRateLimit(repo, env, request, action) {
  const policies = {
    register: { limit: 5, windowMs: 60 * 60 * 1000 },
    login: { limit: 12, windowMs: 15 * 60 * 1000 },
    account_sensitive: { limit: 8, windowMs: 15 * 60 * 1000 }
  };
  const policy = policies[action];
  const result = await repo.consumeRateLimit(
    await rateLimitKey(env, request, action),
    action,
    policy.windowMs,
    policy.limit,
    Date.now()
  );
  if (!result.allowed) {
    throw new PortalError("RATE_LIMITED", 429, "Too many authentication attempts.", {
      "Retry-After": String(result.retryAfterSeconds)
    });
  }
}

async function createSession(repo, userId, env) {
  const token = randomToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + sessionTtlHours(env) * 60 * 60 * 1000);
  await repo.createSession({
    token_hash: await sessionHash(token),
    user_id: userId,
    created_at: now.toISOString(),
    expires_at: expiresAt.toISOString(),
    last_seen_at: now.toISOString()
  });
  return { token, expires_at: expiresAt.toISOString() };
}

async function requireUser(request, repo) {
  const token = bearerToken(request);
  if (!token) throw new PortalError("AUTH_REQUIRED", 401, "A valid portal session is required.", { "WWW-Authenticate": "Bearer" });
  const tokenHash = await sessionHash(token);
  const user = await repo.findUserBySession(tokenHash, new Date().toISOString());
  if (!user || user.status !== "active") {
    throw new PortalError("AUTH_REQUIRED", 401, "A valid portal session is required.", { "WWW-Authenticate": "Bearer" });
  }
  return { user, tokenHash };
}

function requireAdmin(user) {
  if (user.role !== "admin") throw new PortalError("ADMIN_REQUIRED", 403, "Administrator access is required.");
}

function configuredRuntimeUrl(env) {
  if (!env.ROZUM_RUNTIME_URL) return null;
  try {
    const url = new URL(env.ROZUM_RUNTIME_URL);
    const local = url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
    if (url.protocol !== "https:" && !local) return null;
    return url.href.replace(/\/$/u, "");
  } catch {
    return null;
  }
}

function runtimeHeaders(env) {
  const headers = { Accept: "application/json" };
  if (env.ROZUM_RUNTIME_API_TOKEN) headers.Authorization = `Bearer ${env.ROZUM_RUNTIME_API_TOKEN}`;
  return headers;
}

async function runtimeFetch(env, path, options = {}) {
  const baseUrl = configuredRuntimeUrl(env);
  if (!baseUrl) throw new PortalError("ROZUM_RUNTIME_NOT_CONNECTED", 503, "The normative ROZUM runtime is not connected.");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    return await fetch(`${baseUrl}${path}`, {
      ...options,
      headers: { ...runtimeHeaders(env), ...(options.headers || {}) },
      signal: controller.signal
    });
  } catch {
    throw new PortalError("ROZUM_RUNTIME_UNAVAILABLE", 503, "The normative ROZUM runtime is unavailable.");
  } finally {
    clearTimeout(timeout);
  }
}

async function rozumStatus(env) {
  if (!configuredRuntimeUrl(env)) {
    return {
      state: "integrated_beta",
      runtime_state: "not_connected",
      protocol: "ROZUM_AI_v2",
      protocol_version: "2.2",
      mode: "PORTAL_BETA",
      production_security: false,
      signature_verification: false,
      authoritative_replay_protection: false,
      rules: protocolRules,
      note: "The portal v2.2 validator is active. A public normative receiver has not been configured."
    };
  }
  try {
    const response = await runtimeFetch(env, "/api/health");
    const body = await response.json();
    if (!response.ok) throw new Error("runtime not ready");
    return {
      state: "connected",
      protocol: body.protocol || "ROZUM_AI_v2",
      protocol_version: body.protocol_version || "2.2",
      mode: body.mode || null,
      production_security: body.production_security === true,
      signature_verification: body.signature_verification === true,
      audit_chain: body.store?.audit_chain_valid === true
    };
  } catch {
    return {
      state: "integrated_beta",
      runtime_state: "unavailable",
      protocol: "ROZUM_AI_v2",
      protocol_version: "2.2",
      mode: "PORTAL_BETA",
      production_security: false,
      signature_verification: false,
      authoritative_replay_protection: false,
      rules: protocolRules,
      note: "The configured normative receiver is unavailable. The portal beta validator remains active."
    };
  }
}

export function portalCapability(env) {
  return env.PORTAL_DB && env.PORTAL_PASSWORD_PEPPER && env.PORTAL_RATE_LIMIT_SECRET
    ? "configured"
    : "not_configured";
}

export function isPortalPath(pathname) {
  return AUTH_ROUTES.has(pathname)
    || pathname === "/v1/account"
    || pathname.startsWith("/v1/account/")
    || pathname.startsWith("/v1/portal/")
    || pathname.startsWith("/v1/admin/");
}

export class D1PortalRepository {
  constructor(db) {
    this.db = db;
  }

  async findUserByEmail(email) {
    return this.db.prepare("SELECT * FROM portal_users WHERE email = ?1 COLLATE NOCASE LIMIT 1").bind(email).first();
  }

  async findUserById(id) {
    return this.db.prepare("SELECT * FROM portal_users WHERE id = ?1 LIMIT 1").bind(id).first();
  }

  async countAdmins() {
    const row = await this.db.prepare("SELECT COUNT(*) AS total FROM portal_users WHERE role = 'admin'").first();
    return Number(row?.total || 0);
  }

  async countActiveAdmins() {
    const row = await this.db.prepare("SELECT COUNT(*) AS total FROM portal_users WHERE role = 'admin' AND status = 'active'").first();
    return Number(row?.total || 0);
  }

  async createUser(user) {
    await this.db.prepare(`
      INSERT INTO portal_users (
        id, email, display_name, password_hash, password_salt, password_iterations,
        password_algorithm, role, status, created_at, updated_at, last_login_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, NULL)
    `).bind(
      user.id, user.email, user.display_name, user.password_hash, user.password_salt,
      user.password_iterations, user.password_algorithm, user.role, user.status, user.created_at
    ).run();
  }

  async createSession(session) {
    await this.db.prepare("DELETE FROM portal_sessions WHERE expires_at <= ?1").bind(session.created_at).run();
    await this.db.prepare(`
      INSERT INTO portal_sessions (token_hash, user_id, created_at, expires_at, last_seen_at)
      VALUES (?1, ?2, ?3, ?4, ?5)
    `).bind(
      session.token_hash, session.user_id, session.created_at, session.expires_at, session.last_seen_at
    ).run();
  }

  async findUserBySession(tokenHash, now) {
    return this.db.prepare(`
      SELECT u.* FROM portal_sessions s
      JOIN portal_users u ON u.id = s.user_id
      WHERE s.token_hash = ?1 AND s.expires_at > ?2
      LIMIT 1
    `).bind(tokenHash, now).first();
  }

  async deleteSession(tokenHash) {
    await this.db.prepare("DELETE FROM portal_sessions WHERE token_hash = ?1").bind(tokenHash).run();
  }

  async revokeUserSessions(userId) {
    await this.db.prepare("DELETE FROM portal_sessions WHERE user_id = ?1").bind(userId).run();
  }

  async listSessions(userId, currentTokenHash, now) {
    await this.db.prepare("DELETE FROM portal_sessions WHERE expires_at <= ?1").bind(now).run();
    const result = await this.db.prepare(`
      SELECT created_at, expires_at, last_seen_at,
             CASE WHEN token_hash = ?2 THEN 1 ELSE 0 END AS is_current
      FROM portal_sessions
      WHERE user_id = ?1 AND expires_at > ?3
      ORDER BY created_at DESC
    `).bind(userId, currentTokenHash, now).all();
    return (result.results || []).map((session) => ({
      created_at: session.created_at,
      expires_at: session.expires_at,
      last_seen_at: session.last_seen_at,
      is_current: Number(session.is_current) === 1
    }));
  }

  async revokeOtherSessions(userId, currentTokenHash) {
    const result = await this.db.prepare(
      "DELETE FROM portal_sessions WHERE user_id = ?1 AND token_hash <> ?2"
    ).bind(userId, currentTokenHash).run();
    return Number(result.meta?.changes || 0);
  }

  async updateProfile(userId, displayName, timestamp) {
    await this.db.prepare("UPDATE portal_users SET display_name = ?1, updated_at = ?2 WHERE id = ?3")
      .bind(displayName, timestamp, userId).run();
    return this.findUserById(userId);
  }

  async updatePassword(userId, passwordRecord, timestamp) {
    await this.db.prepare(`
      UPDATE portal_users
      SET password_hash = ?1, password_salt = ?2, password_iterations = ?3,
          password_algorithm = ?4, updated_at = ?5
      WHERE id = ?6
    `).bind(
      passwordRecord.password_hash,
      passwordRecord.password_salt,
      passwordRecord.password_iterations,
      passwordRecord.password_algorithm,
      timestamp,
      userId
    ).run();
  }

  async deleteUser(userId) {
    await this.db.prepare("DELETE FROM portal_users WHERE id = ?1").bind(userId).run();
  }

  async recordLogin(userId, timestamp) {
    await this.db.prepare("UPDATE portal_users SET last_login_at = ?1, updated_at = ?1 WHERE id = ?2")
      .bind(timestamp, userId).run();
  }

  async listUsers(limit = 100) {
    const result = await this.db.prepare(`
      SELECT id, email, display_name, role, status, created_at, updated_at, last_login_at
      FROM portal_users ORDER BY created_at DESC LIMIT ?1
    `).bind(limit).all();
    return result.results || [];
  }

  async updateUser(id, role, status, timestamp) {
    await this.db.prepare("UPDATE portal_users SET role = ?1, status = ?2, updated_at = ?3 WHERE id = ?4")
      .bind(role, status, timestamp, id).run();
    return this.findUserById(id);
  }

  async stats() {
    return this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) AS suspended,
        SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admins
      FROM portal_users
    `).first();
  }

  async recordAudit(event) {
    await this.db.prepare(`
      INSERT INTO portal_audit_events (id, actor_user_id, action, target_type, target_id, details_json, created_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
    `).bind(
      event.id, event.actor_user_id, event.action, event.target_type,
      event.target_id, JSON.stringify(event.details || {}), event.created_at
    ).run();
  }

  async listAudit(limit = 100) {
    const result = await this.db.prepare(`
      SELECT a.id, a.actor_user_id, a.action, a.target_type, a.target_id, a.details_json, a.created_at,
             u.display_name AS actor_name
      FROM portal_audit_events a
      LEFT JOIN portal_users u ON u.id = a.actor_user_id
      ORDER BY a.created_at DESC LIMIT ?1
    `).bind(limit).all();
    return (result.results || []).map((event) => {
      let details = {};
      try { details = JSON.parse(event.details_json || "{}"); } catch { details = {}; }
      return { ...event, details, details_json: undefined };
    });
  }

  async consumeRateLimit(key, action, windowMs, limit, now) {
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const row = await this.db.prepare(`
      INSERT INTO portal_rate_limits (key_hash, action, window_start, count)
      VALUES (?1, ?2, ?3, 1)
      ON CONFLICT(key_hash) DO UPDATE SET
        action = excluded.action,
        count = CASE WHEN portal_rate_limits.window_start = excluded.window_start
          THEN portal_rate_limits.count + 1 ELSE 1 END,
        window_start = excluded.window_start
      RETURNING count, window_start
    `).bind(key, action, windowStart).first();
    const count = Number(row?.count || 1);
    return {
      allowed: count <= limit,
      retryAfterSeconds: Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000))
    };
  }
}

async function recordAudit(repo, actorUserId, action, targetType, targetId, details = {}) {
  await repo.recordAudit({
    id: crypto.randomUUID(),
    actor_user_id: actorUserId || null,
    action,
    target_type: targetType,
    target_id: targetId || null,
    details,
    created_at: new Date().toISOString()
  });
}

async function handleRegister(request, env, repo) {
  await enforceRateLimit(repo, env, request, "register");
  if ((env.PORTAL_REGISTRATION_MODE || "pending") === "closed") {
    throw new PortalError("REGISTRATION_CLOSED", 403, "Registration is temporarily closed.");
  }
  const payload = await parseJsonBody(request);
  const { email, displayName, password } = validateRegistration(payload);
  if (await repo.findUserByEmail(email)) {
    throw new PortalError("ACCOUNT_EXISTS", 409, "An account with this email already exists.");
  }

  let role = "member";
  let status = "pending";
  const bootstrapCode = typeof payload.admin_code === "string" ? payload.admin_code : "";
  if (bootstrapCode) {
    if (!env.PORTAL_ADMIN_BOOTSTRAP_TOKEN || !await constantTimeSecretEqual(bootstrapCode, env.PORTAL_ADMIN_BOOTSTRAP_TOKEN)) {
      throw new PortalError("ADMIN_CODE_INVALID", 403, "The administrator bootstrap code is invalid.");
    }
    if (await repo.countAdmins() > 0) {
      throw new PortalError("ADMIN_ALREADY_INITIALIZED", 409, "The first administrator has already been created.");
    }
    role = "admin";
    status = "active";
  }

  const createdAt = new Date().toISOString();
  const user = {
    id: crypto.randomUUID(),
    email,
    display_name: displayName,
    ...(await createPasswordRecord(password, env.PORTAL_PASSWORD_PEPPER)),
    role,
    status,
    created_at: createdAt,
    last_login_at: null
  };
  try {
    await repo.createUser(user);
  } catch (error) {
    if (/unique|constraint/i.test(String(error?.message || error))) {
      throw new PortalError("ACCOUNT_EXISTS", 409, "An account with this email already exists.");
    }
    throw error;
  }
  await recordAudit(repo, user.id, "account.registered", "user", user.id, { role, status });

  if (status !== "active") {
    return {
      status: 201,
      body: {
        account: sanitizeUser(user),
        approval_required: true,
        message: "Registration received. An administrator must approve the account before sign-in."
      }
    };
  }
  const session = await createSession(repo, user.id, env);
  return {
    status: 201,
    body: { account: sanitizeUser(user), session, approval_required: false }
  };
}

async function handleLogin(request, env, repo) {
  await enforceRateLimit(repo, env, request, "login");
  const payload = await parseJsonBody(request);
  const email = normalizeEmail(payload.email);
  const password = typeof payload.password === "string" ? payload.password : "";
  if (!email || !password || password.length > MAX_PASSWORD_LENGTH) {
    throw new PortalError("INVALID_CREDENTIALS", 401, "Invalid email or password.", { "WWW-Authenticate": "Bearer" });
  }
  const user = await repo.findUserByEmail(email);
  const valid = user
    ? await verifyPassword(password, user, env.PORTAL_PASSWORD_PEPPER)
    : (await performDummyPasswordCheck(password, env.PORTAL_PASSWORD_PEPPER), false);
  if (!valid) throw new PortalError("INVALID_CREDENTIALS", 401, "Invalid email or password.", { "WWW-Authenticate": "Bearer" });
  if (user.status !== "active") {
    throw new PortalError("ACCOUNT_UNAVAILABLE", 403, "The account is awaiting approval or has been suspended.");
  }
  const now = new Date().toISOString();
  const session = await createSession(repo, user.id, env);
  await repo.recordLogin(user.id, now);
  await recordAudit(repo, user.id, "account.login", "session", null);
  return { status: 200, body: { account: sanitizeUser({ ...user, last_login_at: now }), session } };
}

async function handleProfileUpdate(request, repo, user) {
  const payload = await parseJsonBody(request);
  const displayName = validateDisplayName(payload.display_name);
  const updated = await repo.updateProfile(user.id, displayName, new Date().toISOString());
  await recordAudit(repo, user.id, "account.profile_updated", "user", user.id);
  return { status: 200, body: { account: sanitizeUser(updated) } };
}

async function handlePasswordUpdate(request, env, repo, user) {
  await enforceRateLimit(repo, env, request, "account_sensitive");
  const payload = await parseJsonBody(request);
  const currentPassword = typeof payload.current_password === "string" ? payload.current_password : "";
  const newPassword = validateNewPassword(payload.new_password);
  if (!currentPassword || currentPassword.length > MAX_PASSWORD_LENGTH
      || !await verifyPassword(currentPassword, user, env.PORTAL_PASSWORD_PEPPER)) {
    throw new PortalError("CURRENT_PASSWORD_INVALID", 403, "The current password is incorrect.");
  }
  if (await verifyPassword(newPassword, user, env.PORTAL_PASSWORD_PEPPER)) {
    throw new PortalError("PASSWORD_UNCHANGED", 422, "The new password must be different from the current password.");
  }

  const passwordRecord = await createPasswordRecord(newPassword, env.PORTAL_PASSWORD_PEPPER);
  await repo.updatePassword(user.id, passwordRecord, new Date().toISOString());
  await repo.revokeUserSessions(user.id);
  const session = await createSession(repo, user.id, env);
  await recordAudit(repo, user.id, "account.password_changed", "user", user.id);
  return { status: 200, body: { account: sanitizeUser(user), session } };
}

async function handleRevokeOtherSessions(repo, user, tokenHash) {
  const revoked = await repo.revokeOtherSessions(user.id, tokenHash);
  await recordAudit(repo, user.id, "account.sessions_revoked", "session", null, { revoked });
  return { status: 200, body: { revoked } };
}

async function handleAccountDelete(request, env, repo, user) {
  await enforceRateLimit(repo, env, request, "account_sensitive");
  const payload = await parseJsonBody(request);
  if (payload.confirmation !== "DELETE") {
    throw new PortalError("ACCOUNT_DELETE_CONFIRMATION_INVALID", 422, "Type DELETE to confirm account deletion.");
  }
  const password = typeof payload.password === "string" ? payload.password : "";
  if (!password || password.length > MAX_PASSWORD_LENGTH
      || !await verifyPassword(password, user, env.PORTAL_PASSWORD_PEPPER)) {
    throw new PortalError("CURRENT_PASSWORD_INVALID", 403, "The current password is incorrect.");
  }
  if (user.role === "admin" && user.status === "active" && await repo.countActiveAdmins() <= 1) {
    throw new PortalError("LAST_ADMIN_DELETE_BLOCKED", 409, "The last active administrator cannot delete their account.");
  }

  await recordAudit(repo, user.id, "account.deleted", "user", user.id, { role: user.role });
  await repo.deleteUser(user.id);
  return { status: 200, body: { status: "account_deleted" } };
}

async function handleAdminUpdate(request, repo, actor, targetId) {
  const target = await repo.findUserById(targetId);
  if (!target) throw new PortalError("USER_NOT_FOUND", 404, "User not found.");
  const payload = await parseJsonBody(request);
  const role = payload.role ?? target.role;
  const status = payload.status ?? target.status;
  if (!new Set(["member", "admin"]).has(role) || !new Set(["pending", "active", "suspended"]).has(status)) {
    throw new PortalError("USER_UPDATE_INVALID", 422, "Unsupported role or account status.");
  }
  if (actor.id === target.id && status !== "active") {
    throw new PortalError("SELF_LOCKOUT_BLOCKED", 409, "An administrator cannot suspend their own account.");
  }
  const removesActiveAdmin = target.role === "admin" && target.status === "active"
    && (role !== "admin" || status !== "active");
  if (removesActiveAdmin && await repo.countActiveAdmins() <= 1) {
    throw new PortalError("LAST_ADMIN_PROTECTED", 409, "The last active administrator cannot be demoted or suspended.");
  }
  const updated = await repo.updateUser(target.id, role, status, new Date().toISOString());
  if (status !== "active") await repo.revokeUserSessions(target.id);
  await recordAudit(repo, actor.id, "admin.user_updated", "user", target.id, {
    from_role: target.role,
    to_role: role,
    from_status: target.status,
    to_status: status
  });
  return { status: 200, body: { account: sanitizeUser(updated) } };
}

async function handleRozumValidation(request, env, repo, user) {
  const payload = await parseJsonBody(request, MAX_PACKET_BYTES + 1024);
  const packetJson = typeof payload.packet_json === "string" ? payload.packet_json.trim() : "";
  if (!packetJson || utf8Size(packetJson) > MAX_PACKET_BYTES) {
    throw new PortalError("PACKET_INVALID", 422, "A JSON packet up to 64 KiB is required.");
  }
  try { JSON.parse(packetJson); } catch {
    throw new PortalError("PACKET_MALFORMED_JSON", 422, "The ROZUM packet is not valid JSON.");
  }
  if (!configuredRuntimeUrl(env)) {
    const validation = publicValidation(validatePacket(packetJson));
    await recordAudit(repo, user.id, "rozum.packet_validated", "protocol_packet", null, {
      engine: "portal-v22-beta",
      structural_valid: validation.structural_valid,
      status: validation.status
    });
    return {
      status: 200,
      body: {
        validation_scope: "STRUCTURAL_AND_SEMANTIC_BETA",
        engine: "portal-v22-beta",
        validation,
        security: {
          authenticated: false,
          signature_verified: false,
          replay_protected: false,
          vault_persisted: false
        }
      }
    };
  }

  try {
    const response = await runtimeFetch(env, "/api/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: packetJson
    });
    let result;
    try { result = await response.json(); } catch {
      throw new PortalError("ROZUM_RUNTIME_INVALID_RESPONSE", 502, "The ROZUM runtime returned an unreadable response.");
    }
    await recordAudit(repo, user.id, "rozum.packet_validated", "protocol_packet", null, {
      engine: "normative-runtime",
      runtime_status: response.status,
      structural_valid: result?.validation?.structural_valid ?? result?.structural_valid ?? null
    });
    return { status: 200, body: { runtime_status: response.status, engine: "normative-runtime", runtime: result } };
  } catch (error) {
    if (!(error instanceof PortalError) || error.code !== "ROZUM_RUNTIME_UNAVAILABLE") throw error;
    const validation = publicValidation(validatePacket(packetJson));
    await recordAudit(repo, user.id, "rozum.packet_validated", "protocol_packet", null, {
      engine: "portal-v22-beta-fallback",
      structural_valid: validation.structural_valid,
      status: validation.status
    });
    return {
      status: 200,
      body: {
        validation_scope: "STRUCTURAL_AND_SEMANTIC_BETA",
        engine: "portal-v22-beta-fallback",
        normative_runtime: "unavailable",
        validation,
        security: {
          authenticated: false,
          signature_verified: false,
          replay_protected: false,
          vault_persisted: false
        }
      }
    };
  }
}

export async function handlePortalRequest(request, env, context, repositoryOverride = null) {
  const { respond } = context;
  try {
    if (portalCapability(env) !== "configured" && !repositoryOverride) {
      throw new PortalError("PORTAL_NOT_CONFIGURED", 503, "Portal storage and security secrets are not configured.");
    }
    const repo = repositoryOverride || new D1PortalRepository(env.PORTAL_DB);
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/v1/auth/register") {
      if (request.method !== "POST") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      const result = await handleRegister(request, env, repo);
      return respond(result.body, result.status);
    }
    if (path === "/v1/auth/login") {
      if (request.method !== "POST") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      const result = await handleLogin(request, env, repo);
      return respond(result.body, result.status);
    }
    if (path === "/v1/auth/logout") {
      if (request.method !== "POST") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      const { user, tokenHash } = await requireUser(request, repo);
      await repo.deleteSession(tokenHash);
      await recordAudit(repo, user.id, "account.logout", "session", null);
      return respond({ status: "signed_out" }, 200);
    }
    if (path === "/v1/auth/me") {
      if (request.method !== "GET") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      const { user } = await requireUser(request, repo);
      return respond({ account: sanitizeUser(user) }, 200);
    }

    const { user, tokenHash } = await requireUser(request, repo);
    if (path === "/v1/account/profile") {
      if (request.method !== "PATCH") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      const result = await handleProfileUpdate(request, repo, user);
      return respond(result.body, result.status);
    }
    if (path === "/v1/account/password") {
      if (request.method !== "POST") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      const result = await handlePasswordUpdate(request, env, repo, user);
      return respond(result.body, result.status);
    }
    if (path === "/v1/account/sessions") {
      if (request.method !== "GET") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      return respond({ sessions: await repo.listSessions(user.id, tokenHash, new Date().toISOString()) }, 200);
    }
    if (path === "/v1/account/sessions/revoke-others") {
      if (request.method !== "POST") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      const result = await handleRevokeOtherSessions(repo, user, tokenHash);
      return respond(result.body, result.status);
    }
    if (path === "/v1/account") {
      if (request.method !== "DELETE") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      const result = await handleAccountDelete(request, env, repo, user);
      return respond(result.body, result.status);
    }
    if (path === "/v1/portal/status") {
      if (request.method !== "GET") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      return respond({
        account: sanitizeUser(user),
        portal: { state: "connected", account_approval: true, audit: true },
        reeves: { state: "connected", validation_state: "PROPOSED" },
        rozum: await rozumStatus(env)
      }, 200);
    }
    if (path === "/v1/portal/rozum/validate") {
      if (request.method !== "POST") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      const result = await handleRozumValidation(request, env, repo, user);
      return respond(result.body, result.status);
    }

    if (path.startsWith("/v1/admin/")) requireAdmin(user);
    if (path === "/v1/admin/users") {
      if (request.method !== "GET") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      return respond({ users: await repo.listUsers(100), stats: await repo.stats() }, 200);
    }
    const userMatch = /^\/v1\/admin\/users\/([0-9a-f-]{36})$/u.exec(path);
    if (userMatch) {
      if (request.method !== "PATCH") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      const result = await handleAdminUpdate(request, repo, user, userMatch[1]);
      return respond(result.body, result.status);
    }
    if (path === "/v1/admin/audit") {
      if (request.method !== "GET") throw new PortalError("METHOD_NOT_ALLOWED", 405, "Method not allowed.");
      return respond({ events: await repo.listAudit(100) }, 200);
    }
    throw new PortalError("NOT_FOUND", 404, "Portal route not found.");
  } catch (error) {
    if (error instanceof PortalError) {
      return respond({ error: { code: error.code, message: error.message } }, error.status, error.headers);
    }
    console.error("Portal request failed", {
      name: typeof error?.name === "string" ? error.name : "Error",
      message: typeof error?.message === "string" ? error.message.slice(0, 300) : "Unknown portal error"
    });
    const diagnostic = env.PORTAL_DIAGNOSTICS === "true" && typeof error?.message === "string"
      ? { diagnostic: error.message.slice(0, 300) }
      : {};
    return respond({
      error: { code: "PORTAL_UNAVAILABLE", message: "The portal is temporarily unavailable.", ...diagnostic }
    }, 503);
  }
}
