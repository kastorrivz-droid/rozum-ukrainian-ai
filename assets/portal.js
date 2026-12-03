(() => {
  "use strict";

  const config = globalThis.ROZUMAssistantConfig || {};
  const apiBaseUrl = typeof config.apiBaseUrl === "string" ? config.apiBaseUrl.replace(/\/$/u, "") : "";
  const sessionKey = "rozum.portal.session.v1";
  const state = { token: sessionStorage.getItem(sessionKey) || "", account: null };

  const authView = document.getElementById("auth-view");
  const dashboardView = document.getElementById("dashboard-view");
  const notice = document.getElementById("global-notice");
  const registerForm = document.getElementById("register-form");
  const loginForm = document.getElementById("login-form");
  const registerStatus = document.getElementById("register-status");
  const loginStatus = document.getElementById("login-status");
  const logoutButton = document.getElementById("logout-button");
  const validatorForm = document.getElementById("validator-form");
  const validatorStatus = document.getElementById("validator-status");
  const validationResult = document.getElementById("validation-result");
  const adminPanel = document.getElementById("admin-panel");
  const refreshAdmin = document.getElementById("refresh-admin");
  const adminStatus = document.getElementById("admin-status");
  const profileForm = document.getElementById("profile-form");
  const profileStatus = document.getElementById("profile-status");
  const passwordForm = document.getElementById("password-form");
  const passwordStatus = document.getElementById("password-status");
  const sessionList = document.getElementById("session-list");
  const sessionsStatus = document.getElementById("sessions-status");
  const revokeSessions = document.getElementById("revoke-sessions");
  const deleteAccountForm = document.getElementById("delete-account-form");
  const deleteAccountStatus = document.getElementById("delete-account-status");

  const messages = Object.freeze({
    PORTAL_NOT_CONFIGURED: "Серверна частина порталу ще не підключена до бази. Інтерфейс готовий, потрібне завершення хмарного налаштування.",
    PORTAL_UNAVAILABLE: "Портал тимчасово недоступний. Спробуйте ще раз пізніше.",
    REGISTRATION_CLOSED: "Реєстрація тимчасово закрита.",
    ACCOUNT_EXISTS: "Профіль із такою поштою вже існує.",
    DISPLAY_NAME_INVALID: "Вкажіть ім’я від 2 до 80 символів.",
    EMAIL_INVALID: "Перевірте адресу електронної пошти.",
    PASSWORD_INVALID: "Пароль має містити від 12 до 128 символів.",
    ADMIN_CODE_INVALID: "Секретний код власника неправильний.",
    ADMIN_ALREADY_INITIALIZED: "Першого адміністратора вже створено. Нові ролі призначаються в адмін-панелі.",
    INVALID_CREDENTIALS: "Неправильна пошта або пароль.",
    ACCOUNT_UNAVAILABLE: "Профіль очікує схвалення адміністратора або тимчасово заблокований.",
    AUTH_REQUIRED: "Сесію завершено. Увійдіть знову.",
    ADMIN_REQUIRED: "Для цієї дії потрібна роль адміністратора.",
    RATE_LIMITED: "Забагато спроб. Зачекайте та повторіть пізніше.",
    ROZUM_RUNTIME_NOT_CONNECTED: "Нормативний runtime ROZUM OS ще не підключений до порталу.",
    ROZUM_RUNTIME_UNAVAILABLE: "ROZUM OS налаштований, але зараз не відповідає.",
    PACKET_MALFORMED_JSON: "Пакет містить некоректний JSON.",
    PACKET_INVALID: "Вставте JSON-пакет розміром до 64 КіБ.",
    SELF_LOCKOUT_BLOCKED: "Адміністратор не може заблокувати власний профіль.",
    LAST_ADMIN_PROTECTED: "Останнього адміністратора не можна понизити до учасника.",
    LAST_ADMIN_DELETE_BLOCKED: "Останній активний адміністратор не може видалити свій профіль. Спочатку призначте іншого адміністратора.",
    CURRENT_PASSWORD_INVALID: "Поточний пароль неправильний.",
    PASSWORD_UNCHANGED: "Новий пароль має відрізнятися від поточного.",
    ACCOUNT_DELETE_CONFIRMATION_INVALID: "Для видалення введіть DELETE великими літерами.",
    USER_UPDATE_INVALID: "Непідтримувана роль або статус профілю.",
    ORIGIN_NOT_ALLOWED: "Цей сайт не має дозволу звертатися до порталу."
  });

  function setStatus(element, text, kind = "") {
    element.textContent = text;
    element.classList.toggle("is-error", kind === "error");
    element.classList.toggle("is-ok", kind === "ok");
  }

  function setBusy(form, busy) {
    for (const control of form.querySelectorAll("button, input, textarea")) control.disabled = busy;
  }

  function friendlyError(error) {
    return messages[error?.code] || error?.message || "Сталася непередбачена помилка.";
  }

  async function api(path, options = {}) {
    if (!apiBaseUrl) throw { code: "PORTAL_NOT_CONFIGURED" };
    const headers = new Headers(options.headers || {});
    if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    if (state.token) headers.set("Authorization", `Bearer ${state.token}`);
    let response;
    try {
      response = await fetch(`${apiBaseUrl}${path}`, { ...options, headers, credentials: "omit" });
    } catch {
      throw { code: "PORTAL_UNAVAILABLE" };
    }
    let body = {};
    try { body = await response.json(); } catch { body = {}; }
    if (!response.ok) {
      const error = body.error || { code: "PORTAL_UNAVAILABLE" };
      error.status = response.status;
      if (response.status === 401 && state.token) clearSession();
      throw error;
    }
    return body;
  }

  function saveSession(session, account) {
    state.token = session.token;
    state.account = account;
    sessionStorage.setItem(sessionKey, session.token);
  }

  function clearSession() {
    state.token = "";
    state.account = null;
    sessionStorage.removeItem(sessionKey);
  }

  function showAuth() {
    authView.hidden = false;
    dashboardView.hidden = true;
    adminPanel.hidden = true;
  }

  function showDashboard(account) {
    state.account = account;
    authView.hidden = true;
    dashboardView.hidden = false;
    document.getElementById("account-name").textContent = account.display_name;
    document.getElementById("account-meta").textContent = `${account.email} · ${account.role === "admin" ? "Адміністратор" : "Учасник"}`;
    document.getElementById("profile-name").value = account.display_name;
    document.getElementById("profile-email").value = account.email;
    adminPanel.hidden = account.role !== "admin";
  }

  function formatDate(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat("uk-UA", {
      dateStyle: "medium",
      timeStyle: "short"
    }).format(date);
  }

  function renderSystemStatus(payload) {
    const portalState = document.getElementById("portal-state");
    portalState.textContent = "ПІДКЛЮЧЕНО";
    portalState.className = "status-pill is-ok";

    const rozum = payload.rozum || {};
    const stateElement = document.getElementById("rozum-state");
    const description = document.getElementById("rozum-description");
    document.getElementById("rozum-protocol").textContent = `${rozum.protocol || "ROZUM_AI_v2"} · ${rozum.protocol_version || "2.2"}`;
    document.getElementById("rozum-mode").textContent = rozum.mode || "не налаштовано";
    if (rozum.state === "connected") {
      stateElement.textContent = "ПІДКЛЮЧЕНО";
      stateElement.className = "status-pill is-ok";
      description.textContent = rozum.production_security
        ? "Нормативний приймач працює у production-режимі з окремою перевіркою пакетів."
        : "Нормативний приймач доступний у beta-режимі. Production-безпеку не підтверджено.";
    } else if (rozum.state === "integrated_beta") {
      stateElement.textContent = "BETA ЯДРО";
      stateElement.className = "status-pill is-warn";
      description.textContent = rozum.runtime_state === "unavailable"
        ? "Вбудована перевірка v2.2 працює. Окремий нормативний runtime зараз не відповідає."
        : "Вбудована перевірка структури, конфліктів і ризиків v2.2 працює. Підписи та replay потребують окремого runtime.";
    } else {
      stateElement.textContent = "ОЧІКУЄ ЗВ’ЯЗКУ";
      stateElement.className = "status-pill is-warn";
      description.textContent = "Публічний нормативний runtime ще не налаштований.";
    }
  }

  async function loadDashboard() {
    try {
      const payload = await api("/v1/portal/status");
      showDashboard(payload.account);
      renderSystemStatus(payload);
      setStatus(notice, "Портал працює. Рівень зв’язку з ROZUM OS показано безпосередньо в кабінеті.", "ok");
      await Promise.all([
        loadAccountSessions(),
        payload.account.role === "admin" ? loadAdmin() : Promise.resolve()
      ]);
    } catch (error) {
      setStatus(notice, friendlyError(error), "error");
      if (!state.token) showAuth();
    }
  }

  async function checkCapability() {
    if (!apiBaseUrl) {
      setStatus(notice, friendlyError({ code: "PORTAL_NOT_CONFIGURED" }), "error");
      return;
    }
    try {
      const response = await fetch(`${apiBaseUrl}/healthz`, { credentials: "omit" });
      const payload = await response.json();
      if (payload.capabilities?.portal === "configured") {
        setStatus(notice, "Реєстрація готова. Новий профіль активує адміністратор.", "ok");
      } else {
        setStatus(notice, friendlyError({ code: "PORTAL_NOT_CONFIGURED" }), "error");
      }
    } catch {
      setStatus(notice, friendlyError({ code: "PORTAL_UNAVAILABLE" }), "error");
    }
  }

  registerForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    setBusy(registerForm, true);
    setStatus(registerStatus, "Створюю захищений профіль…");
    const data = new FormData(registerForm);
    const payload = {
      display_name: data.get("display_name"),
      email: data.get("email"),
      password: data.get("password")
    };
    const adminCode = data.get("admin_code");
    if (adminCode) payload.admin_code = adminCode;
    try {
      const result = await api("/v1/auth/register", { method: "POST", body: JSON.stringify(payload) });
      registerForm.reset();
      if (result.session) {
        saveSession(result.session, result.account);
        setStatus(registerStatus, "Першого адміністратора створено.", "ok");
        await loadDashboard();
      } else {
        document.getElementById("login-email").value = result.account.email;
        setStatus(registerStatus, "Заявку прийнято. Після схвалення адміністратором увійдіть праворуч.", "ok");
      }
    } catch (error) {
      setStatus(registerStatus, friendlyError(error), "error");
    } finally {
      setBusy(registerForm, false);
    }
  });

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    setBusy(loginForm, true);
    setStatus(loginStatus, "Перевіряю доступ…");
    const data = new FormData(loginForm);
    try {
      const result = await api("/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: data.get("email"), password: data.get("password") })
      });
      saveSession(result.session, result.account);
      loginForm.reset();
      setStatus(loginStatus, "Вхід виконано.", "ok");
      await loadDashboard();
    } catch (error) {
      setStatus(loginStatus, friendlyError(error), "error");
    } finally {
      setBusy(loginForm, false);
    }
  });

  logoutButton.addEventListener("click", async () => {
    logoutButton.disabled = true;
    try { await api("/v1/auth/logout", { method: "POST" }); } catch { /* Local sign-out still completes. */ }
    clearSession();
    showAuth();
    setStatus(notice, "Сесію завершено.", "ok");
    logoutButton.disabled = false;
  });

  function renderSessions(sessions) {
    sessionList.replaceChildren();
    let otherCount = 0;
    for (const session of sessions) {
      const item = document.createElement("li");
      item.className = "session-item";
      const details = document.createElement("span");
      const label = document.createElement("strong");
      label.textContent = session.is_current ? "Поточна вкладка" : "Інший активний вхід";
      details.append(label, document.createTextNode(` · до ${formatDate(session.expires_at)}`));
      const marker = document.createElement("span");
      marker.className = "session-current";
      marker.textContent = session.is_current ? "Поточна" : "Активна";
      if (!session.is_current) otherCount += 1;
      item.append(details, marker);
      sessionList.append(item);
    }
    if (!sessions.length) {
      const empty = document.createElement("li");
      empty.className = "session-item";
      empty.textContent = "Активних входів не знайдено.";
      sessionList.append(empty);
    }
    revokeSessions.disabled = otherCount === 0;
    return otherCount;
  }

  async function loadAccountSessions() {
    try {
      const payload = await api("/v1/account/sessions");
      const otherCount = renderSessions(payload.sessions || []);
      setStatus(sessionsStatus, otherCount
        ? `Інших активних входів: ${otherCount}.`
        : "Інших активних входів немає.", "ok");
    } catch (error) {
      setStatus(sessionsStatus, friendlyError(error), "error");
    }
  }

  profileForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    setBusy(profileForm, true);
    setStatus(profileStatus, "Зберігаю профіль…");
    try {
      const result = await api("/v1/account/profile", {
        method: "PATCH",
        body: JSON.stringify({ display_name: new FormData(profileForm).get("display_name") })
      });
      showDashboard(result.account);
      setStatus(profileStatus, "Ім’я оновлено.", "ok");
    } catch (error) {
      setStatus(profileStatus, friendlyError(error), "error");
    } finally {
      setBusy(profileForm, false);
    }
  });

  passwordForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(passwordForm);
    if (data.get("new_password") !== data.get("new_password_confirm")) {
      setStatus(passwordStatus, "Нові паролі не збігаються.", "error");
      return;
    }
    setBusy(passwordForm, true);
    setStatus(passwordStatus, "Оновлюю пароль і завершую попередні входи…");
    try {
      const result = await api("/v1/account/password", {
        method: "POST",
        body: JSON.stringify({
          current_password: data.get("current_password"),
          new_password: data.get("new_password")
        })
      });
      saveSession(result.session, result.account);
      passwordForm.reset();
      await loadAccountSessions();
      setStatus(passwordStatus, "Пароль змінено. Попередні сесії завершено.", "ok");
    } catch (error) {
      setStatus(passwordStatus, friendlyError(error), "error");
    } finally {
      setBusy(passwordForm, false);
    }
  });

  revokeSessions.addEventListener("click", async () => {
    revokeSessions.disabled = true;
    setStatus(sessionsStatus, "Завершую інші входи…");
    try {
      const result = await api("/v1/account/sessions/revoke-others", { method: "POST" });
      await loadAccountSessions();
      setStatus(sessionsStatus, result.revoked
        ? `Завершено входів: ${result.revoked}.`
        : "Інших активних входів не було.", "ok");
    } catch (error) {
      setStatus(sessionsStatus, friendlyError(error), "error");
      revokeSessions.disabled = false;
    }
  });

  deleteAccountForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    setBusy(deleteAccountForm, true);
    setStatus(deleteAccountStatus, "Видаляю профіль і завершую всі його сесії…");
    const data = new FormData(deleteAccountForm);
    try {
      await api("/v1/account", {
        method: "DELETE",
        body: JSON.stringify({
          confirmation: data.get("confirmation"),
          password: data.get("password")
        })
      });
      clearSession();
      deleteAccountForm.reset();
      showAuth();
      setStatus(notice, "Профіль і його активні сесії видалено.", "ok");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (error) {
      setStatus(deleteAccountStatus, friendlyError(error), "error");
    } finally {
      setBusy(deleteAccountForm, false);
    }
  });

  validatorForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    setBusy(validatorForm, true);
    validationResult.hidden = true;
    setStatus(validatorStatus, "Передаю пакет нормативному runtime…");
    try {
      const payload = await api("/v1/portal/rozum/validate", {
        method: "POST",
        body: JSON.stringify({ packet_json: document.getElementById("packet-json").value })
      });
      validationResult.textContent = JSON.stringify(payload.runtime || payload, null, 2);
      validationResult.hidden = false;
      validationResult.focus();
      setStatus(validatorStatus, "Перевірку завершено. Результат нижче.", "ok");
    } catch (error) {
      setStatus(validatorStatus, friendlyError(error), "error");
    } finally {
      setBusy(validatorForm, false);
    }
  });

  function statCard(label, value) {
    const card = document.createElement("div");
    card.className = "stat-card";
    const strong = document.createElement("strong");
    strong.textContent = String(value || 0);
    const span = document.createElement("span");
    span.textContent = label;
    card.append(strong, span);
    return card;
  }

  function actionButton(label, action, value, danger = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `action-button${danger ? " danger" : ""}`;
    button.textContent = label;
    button.dataset.action = action;
    button.dataset.value = value;
    return button;
  }

  function renderUsers(users) {
    const table = document.getElementById("users-table");
    table.replaceChildren();
    for (const user of users) {
      const row = document.createElement("tr");
      const identity = document.createElement("td");
      const name = document.createElement("span");
      name.className = "user-name";
      name.textContent = user.display_name;
      const email = document.createElement("span");
      email.className = "user-email";
      email.textContent = user.email;
      identity.append(name, email);

      const role = document.createElement("td");
      role.textContent = user.role === "admin" ? "Адміністратор" : "Учасник";
      const status = document.createElement("td");
      status.textContent = { active: "Активний", pending: "Очікує", suspended: "Заблокований" }[user.status] || user.status;
      const created = document.createElement("td");
      created.textContent = formatDate(user.created_at);
      const actions = document.createElement("td");
      const wrap = document.createElement("div");
      wrap.className = "row-actions";
      wrap.dataset.userId = user.id;
      if (user.status !== "active") wrap.append(actionButton("Активувати", "status", "active"));
      if (user.status === "active" && user.id !== state.account.id) wrap.append(actionButton("Заблокувати", "status", "suspended", true));
      if (user.role === "member") wrap.append(actionButton("Зробити адміном", "role", "admin"));
      if (user.role === "admin" && user.id !== state.account.id) wrap.append(actionButton("Зробити учасником", "role", "member"));
      actions.append(wrap);
      row.append(identity, role, status, created, actions);
      table.append(row);
    }
  }

  function renderAudit(events) {
    const list = document.getElementById("audit-list");
    list.replaceChildren();
    const labels = {
      "account.registered": "Створено профіль",
      "account.login": "Вхід до порталу",
      "account.logout": "Вихід із порталу",
      "account.profile_updated": "Оновлено профіль",
      "account.password_changed": "Змінено пароль",
      "account.sessions_revoked": "Завершено інші входи",
      "account.deleted": "Видалено профіль",
      "admin.user_updated": "Змінено доступ користувача",
      "rozum.packet_validated": "Перевірено пакет ROZUM"
    };
    for (const event of events) {
      const item = document.createElement("li");
      item.className = "audit-event";
      const title = document.createElement("strong");
      title.textContent = labels[event.action] || event.action;
      const actor = document.createElement("span");
      actor.textContent = event.actor_name || "Система";
      const time = document.createElement("time");
      time.dateTime = event.created_at;
      time.textContent = formatDate(event.created_at);
      item.append(title, actor, time);
      list.append(item);
    }
    if (!events.length) {
      const empty = document.createElement("li");
      empty.className = "audit-event";
      empty.textContent = "Подій ще немає.";
      list.append(empty);
    }
  }

  async function loadAdmin() {
    setStatus(adminStatus, "Оновлюю дані…");
    try {
      const [usersPayload, auditPayload] = await Promise.all([
        api("/v1/admin/users"),
        api("/v1/admin/audit")
      ]);
      const stats = document.getElementById("admin-stats");
      stats.replaceChildren(
        statCard("Усього", usersPayload.stats.total),
        statCard("Активні", usersPayload.stats.active),
        statCard("Очікують", usersPayload.stats.pending),
        statCard("Заблоковані", usersPayload.stats.suspended),
        statCard("Адміни", usersPayload.stats.admins)
      );
      renderUsers(usersPayload.users);
      renderAudit(auditPayload.events);
      setStatus(adminStatus, `Оновлено: ${formatDate(new Date().toISOString())}`, "ok");
    } catch (error) {
      setStatus(adminStatus, friendlyError(error), "error");
    }
  }

  document.getElementById("users-table").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const userId = button.closest("[data-user-id]")?.dataset.userId;
    if (!userId) return;
    button.disabled = true;
    setStatus(adminStatus, "Застосовую зміну…");
    try {
      await api(`/v1/admin/users/${userId}`, {
        method: "PATCH",
        body: JSON.stringify({ [button.dataset.action]: button.dataset.value })
      });
      await loadAdmin();
    } catch (error) {
      setStatus(adminStatus, friendlyError(error), "error");
      button.disabled = false;
    }
  });

  refreshAdmin.addEventListener("click", async () => {
    refreshAdmin.disabled = true;
    await loadAdmin();
    refreshAdmin.disabled = false;
  });

  async function start() {
    if (state.token) {
      try {
        const payload = await api("/v1/auth/me");
        state.account = payload.account;
        await loadDashboard();
        return;
      } catch {
        clearSession();
      }
    }
    showAuth();
    await checkCapability();
  }

  start();
})();
