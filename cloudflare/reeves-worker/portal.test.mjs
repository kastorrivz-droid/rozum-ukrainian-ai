import assert from "node:assert/strict";
import { test } from "node:test";
import { handlePortalRequest } from "./src/portal.js";

const origin = "https://kastorrivz-droid.github.io";

class MemoryPortalRepository {
  constructor() {
    this.users = new Map();
    this.sessions = new Map();
    this.audit = [];
    this.rates = new Map();
  }

  async findUserByEmail(email) {
    return [...this.users.values()].find((user) => user.email.toLowerCase() === email.toLowerCase()) || null;
  }

  async findUserById(id) { return this.users.get(id) || null; }
  async countAdmins() { return [...this.users.values()].filter((user) => user.role === "admin").length; }
  async countActiveAdmins() {
    return [...this.users.values()].filter((user) => user.role === "admin" && user.status === "active").length;
  }

  async createUser(user) {
    if (await this.findUserByEmail(user.email)) throw new Error("UNIQUE constraint failed");
    this.users.set(user.id, { ...user, updated_at: user.created_at });
  }

  async createSession(session) { this.sessions.set(session.token_hash, { ...session }); }

  async findUserBySession(tokenHash, now) {
    const session = this.sessions.get(tokenHash);
    if (!session || session.expires_at <= now) return null;
    return this.users.get(session.user_id) || null;
  }

  async deleteSession(tokenHash) { this.sessions.delete(tokenHash); }

  async revokeUserSessions(userId) {
    for (const [token, session] of this.sessions) {
      if (session.user_id === userId) this.sessions.delete(token);
    }
  }

  async recordLogin(userId, timestamp) {
    const user = this.users.get(userId);
    this.users.set(userId, { ...user, last_login_at: timestamp, updated_at: timestamp });
  }

  async listUsers(limit = 100) {
    return [...this.users.values()]
      .sort((left, right) => right.created_at.localeCompare(left.created_at))
      .slice(0, limit)
      .map(({ password_hash, password_salt, password_iterations, password_algorithm, ...safe }) => safe);
  }

  async updateUser(id, role, status, timestamp) {
    const user = this.users.get(id);
    const updated = { ...user, role, status, updated_at: timestamp };
    this.users.set(id, updated);
    return updated;
  }

  async stats() {
    const users = [...this.users.values()];
    return {
      total: users.length,
      active: users.filter((user) => user.status === "active").length,
      pending: users.filter((user) => user.status === "pending").length,
      suspended: users.filter((user) => user.status === "suspended").length,
      admins: users.filter((user) => user.role === "admin").length
    };
  }

  async recordAudit(event) { this.audit.unshift({ ...event, actor_name: this.users.get(event.actor_user_id)?.display_name }); }
  async listAudit(limit = 100) { return this.audit.slice(0, limit); }

  async consumeRateLimit(key, action, windowMs, limit, now) {
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const prior = this.rates.get(key);
    const count = prior?.windowStart === windowStart ? prior.count + 1 : 1;
    this.rates.set(key, { action, windowStart, count });
    return {
      allowed: count <= limit,
      retryAfterSeconds: Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000))
    };
  }
}

function environment() {
  return {
    PORTAL_PASSWORD_PEPPER: "test-only-password-pepper-with-enough-entropy",
    PORTAL_RATE_LIMIT_SECRET: "test-only-rate-limit-secret-with-enough-entropy",
    PORTAL_ADMIN_BOOTSTRAP_TOKEN: "owner-bootstrap-code",
    PORTAL_REGISTRATION_MODE: "pending",
    PORTAL_SESSION_TTL_HOURS: "12"
  };
}

function request(path, { method = "GET", token = "", body } = {}) {
  const headers = { Origin: origin, "CF-Connecting-IP": "198.51.100.42" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request(`https://worker.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function call(repo, env, req) {
  return handlePortalRequest(req, env, {
    origin,
    respond: (body, status, extraHeaders = {}) => Response.json(body, { status, headers: extraHeaders })
  }, repo);
}

test("portal supports bootstrap admin, pending registration, approval, login, and audit", async () => {
  const repo = new MemoryPortalRepository();
  const env = environment();

  const adminRegistration = await call(repo, env, request("/v1/auth/register", {
    method: "POST",
    body: {
      display_name: "Владислав",
      email: "owner@example.test",
      password: "correct horse battery staple",
      admin_code: "owner-bootstrap-code"
    }
  }));
  const adminBody = await adminRegistration.json();
  assert.equal(adminRegistration.status, 201);
  assert.equal(adminBody.account.role, "admin");
  assert.equal(adminBody.account.status, "active");
  assert.ok(adminBody.session.token);

  const memberRegistration = await call(repo, env, request("/v1/auth/register", {
    method: "POST",
    body: {
      display_name: "Учасник",
      email: "member@example.test",
      password: "another unique passphrase"
    }
  }));
  const memberBody = await memberRegistration.json();
  assert.equal(memberRegistration.status, 201);
  assert.equal(memberBody.account.status, "pending");
  assert.equal(memberBody.approval_required, true);
  assert.equal(memberBody.session, undefined);

  const pendingLogin = await call(repo, env, request("/v1/auth/login", {
    method: "POST",
    body: { email: "member@example.test", password: "another unique passphrase" }
  }));
  assert.equal(pendingLogin.status, 403);
  assert.equal((await pendingLogin.json()).error.code, "ACCOUNT_UNAVAILABLE");

  const usersResponse = await call(repo, env, request("/v1/admin/users", { token: adminBody.session.token }));
  const usersBody = await usersResponse.json();
  assert.equal(usersResponse.status, 200);
  assert.equal(usersBody.stats.total, 2);
  assert.equal(usersBody.stats.pending, 1);

  const activation = await call(repo, env, request(`/v1/admin/users/${memberBody.account.id}`, {
    method: "PATCH",
    token: adminBody.session.token,
    body: { status: "active" }
  }));
  assert.equal(activation.status, 200);
  assert.equal((await activation.json()).account.status, "active");

  const memberLogin = await call(repo, env, request("/v1/auth/login", {
    method: "POST",
    body: { email: "member@example.test", password: "another unique passphrase" }
  }));
  const memberLoginBody = await memberLogin.json();
  assert.equal(memberLogin.status, 200);
  assert.ok(memberLoginBody.session.token);

  const forbidden = await call(repo, env, request("/v1/admin/users", { token: memberLoginBody.session.token }));
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).error.code, "ADMIN_REQUIRED");

  const auditResponse = await call(repo, env, request("/v1/admin/audit", { token: adminBody.session.token }));
  const auditBody = await auditResponse.json();
  assert.equal(auditResponse.status, 200);
  assert.ok(auditBody.events.some((event) => event.action === "admin.user_updated"));
  assert.ok(auditBody.events.some((event) => event.action === "account.login"));
});

test("portal keeps account auth separate from normative ROZUM runtime connectivity", async () => {
  const repo = new MemoryPortalRepository();
  const env = environment();
  const registration = await call(repo, env, request("/v1/auth/register", {
    method: "POST",
    body: {
      display_name: "Владислав",
      email: "architect@example.test",
      password: "long unique architect password",
      admin_code: "owner-bootstrap-code"
    }
  }));
  const body = await registration.json();
  const token = body.session.token;

  const statusResponse = await call(repo, env, request("/v1/portal/status", { token }));
  const statusBody = await statusResponse.json();
  assert.equal(statusResponse.status, 200);
  assert.equal(statusBody.portal.state, "connected");
  assert.equal(statusBody.rozum.state, "integrated_beta");
  assert.equal(statusBody.rozum.runtime_state, "not_connected");
  assert.equal(statusBody.rozum.protocol_version, "2.2");

  const validateResponse = await call(repo, env, request("/v1/portal/rozum/validate", {
    method: "POST",
    token,
    body: { packet_json: JSON.stringify({ protocol: "ROZUM_AI_v2", protocol_version: "2.2" }) }
  }));
  const validationBody = await validateResponse.json();
  assert.equal(validateResponse.status, 200);
  assert.equal(validationBody.engine, "portal-v22-beta");
  assert.equal(validationBody.validation.status, "REQUIRES_REVIEW");
  assert.equal(validationBody.security.signature_verified, false);
});

test("portal prevents demoting the last administrator", async () => {
  const repo = new MemoryPortalRepository();
  const env = environment();
  const registration = await call(repo, env, request("/v1/auth/register", {
    method: "POST",
    body: {
      display_name: "Владислав",
      email: "last-admin@example.test",
      password: "one more strong passphrase",
      admin_code: "owner-bootstrap-code"
    }
  }));
  const body = await registration.json();
  const demotion = await call(repo, env, request(`/v1/admin/users/${body.account.id}`, {
    method: "PATCH",
    token: body.session.token,
    body: { role: "member" }
  }));
  assert.equal(demotion.status, 409);
  assert.equal((await demotion.json()).error.code, "LAST_ADMIN_PROTECTED");

  const suspension = await call(repo, env, request(`/v1/admin/users/${body.account.id}`, {
    method: "PATCH",
    token: body.session.token,
    body: { status: "suspended" }
  }));
  assert.equal(suspension.status, 409);
  assert.equal((await suspension.json()).error.code, "SELF_LOCKOUT_BLOCKED");
});
