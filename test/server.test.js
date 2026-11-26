const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const { afterEach, beforeEach, test } = require("node:test");
const { createApplication } = require("../server");
const seedCatalog = require("../data/catalog.json");

const adminUsername = "travel-admin";
const adminPassword = "a-long-test-password";
const contentOverride = {
  en: { "trip.ala.price": "from $1,100" },
};
const catalogOverride = {
  tours: [
    {
      id: "custom-route",
      tags: ["trekking"],
      fields: Object.fromEntries(
        ["en", "ru", "ky"].map((language) => [
          language,
          {
            label: "CUSTOM ROUTE",
            location: "NARYN · 2 DAYS",
            title: "Custom route",
            price: "from $240 / traveler",
            activity: "Guided trek",
            season: "Summer",
            description: "A test route.",
            includes: "Guide and yurt.",
            alt: "Mountains in Naryn",
          },
        ]),
      ),
      image: {
        url: "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a4/Test.jpg/960px-Test.jpg",
        credit: "Test photographer",
        sourceUrl: "https://commons.wikimedia.org/wiki/File:Test.jpg",
        license: "CC BY 4.0",
        licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
      },
    },
  ],
  experiences: [],
};

let server;
let origin;
let telegramCalls;
let store;
let customerAuthStore;

function createMemoryStore({
  content = { en: {}, ru: {}, ky: {} },
  catalog = seedCatalog,
} = {}) {
  let savedContent = structuredClone(content);
  let savedCatalog = catalog ? structuredClone(catalog) : null;
  return {
    async getContent() {
      return structuredClone(savedContent);
    },
    async setContent(nextContent) {
      savedContent = structuredClone(nextContent);
    },
    async getCatalog() {
      return savedCatalog ? structuredClone(savedCatalog) : null;
    },
    async replaceCatalog(nextCatalog) {
      savedCatalog = structuredClone(nextCatalog);
    },
    async clearCatalog() {
      savedCatalog = null;
    },
  };
}

function createMemoryCustomerAuthStore() {
  const users = new Map();
  const sessions = new Map();
  let nextId = 1;
  return {
    users,
    sessions,
    async findUserByEmail(email) {
      return [...users.values()].find((user) => user.email === email);
    },
    async registerUser({
      name,
      email,
      passwordHash,
      passwordSalt,
      tokenHash,
      expiresAt,
    }) {
      if ([...users.values()].some((user) => user.email === email)) {
        const error = new Error("Duplicate email");
        error.code = "23505";
        throw error;
      }
      const user = {
        id: `customer-${nextId++}`,
        name,
        email,
        password_hash: passwordHash,
        password_salt: passwordSalt,
      };
      users.set(user.id, user);
      sessions.set(tokenHash, { userId: user.id, expiresAt });
      return { id: user.id, name, email };
    },
    async createSession(userId, tokenHash, expiresAt) {
      sessions.set(tokenHash, { userId, expiresAt });
    },
    async findActiveSession(tokenHash) {
      const session = sessions.get(tokenHash);
      if (!session || session.expiresAt <= Date.now()) return undefined;
      const user = users.get(session.userId);
      return user
        ? { id: user.id, name: user.name, email: user.email }
        : undefined;
    },
    async revokeSession(tokenHash) {
      return sessions.delete(tokenHash);
    },
  };
}

async function startServer({ secureCookies = false } = {}) {
  const application = createApplication({
    store,
    customerAuthStore,
    adminUsername,
    adminPassword,
    secureCookies,
    telegramBotToken: "test-bot-token",
    telegramChatId: "-100123456",
    telegramApiBase: "https://telegram.test",
    fetchImpl: async (url, options) => {
      telegramCalls.push({ url, options });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      };
    },
  });
  server = application.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
}

async function getCustomerCsrf() {
  const response = await fetch(`${origin}/api/customer/csrf`);
  assert.equal(response.status, 200);
  const result = await response.json();
  return {
    csrfToken: result.csrfToken,
    csrfCookie: `travelhorizon_customer_csrf=${result.csrfToken}`,
  };
}

function customerRequestHeaders(csrf, extra = {}) {
  return {
    "Content-Type": "application/json",
    Origin: origin,
    Cookie: csrf.csrfCookie,
    "X-CSRF-Token": csrf.csrfToken,
    ...extra,
  };
}

function customerSessionCookie(response) {
  const cookie = response.headers.get("set-cookie") || "";
  const match = cookie.match(/travelhorizon_customer=([^;,]*)/);
  assert.ok(match, "customer session cookie should be set");
  return `travelhorizon_customer=${match[1]}`;
}

async function signIn(username = adminUsername, password = adminPassword) {
  const response = await fetch(`${origin}/api/admin/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
    },
    body: JSON.stringify({ username, password }),
  });
  return response;
}

async function getCsrfToken(cookie) {
  const response = await fetch(`${origin}/api/admin/session`, {
    headers: { Cookie: cookie },
  });
  assert.equal(response.status, 200);
  return (await response.json()).csrfToken;
}

beforeEach(async () => {
  telegramCalls = [];
  store = createMemoryStore();
  customerAuthStore = createMemoryCustomerAuthStore();
  await startServer();
});

afterEach(async () => {
  if (server?.listening) {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("customer account pages are served with their corresponding forms", async () => {
  const pages = [
    ["login.html", 'id="customer-login-form"'],
    ["register.html", 'id="customer-register-form"'],
    ["account.html", 'id="customer-profile"'],
  ];

  for (const [pathname, expectedMarkup] of pages) {
    const response = await fetch(`${origin}/${pathname}`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes(expectedMarkup));
    assert.match(html, /href="styles\.css"/);
    assert.match(html, /src="script\.js"/);
  }
});

test("admin route shows sign-in until a valid admin session exists", async () => {
  const loginPage = await fetch(`${origin}/admin.html`);
  assert.equal(loginPage.status, 200);
  assert.equal(loginPage.headers.get("cache-control"), "no-store");
  const loginHtml = await loginPage.text();
  assert.match(loginHtml, /id="admin-login-form"/);
  assert.match(loginHtml, /Login name/);
  assert.match(loginHtml, /name="username"/);
  assert.match(loginHtml, /name="password"/);
  assert.doesNotMatch(loginHtml, /id="admin-content-form"|Shared site content/);

  const invalidLogin = await signIn(adminUsername, "wrong-password");
  assert.equal(invalidLogin.status, 401);

  const stillLocked = await fetch(`${origin}/admin.html`);
  const stillLockedHtml = await stillLocked.text();
  assert.match(stillLockedHtml, /id="admin-login-form"/);
  assert.doesNotMatch(stillLockedHtml, /id="admin-content-form"|Shared site content/);

  const login = await signIn();
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);

  const adminPage = await fetch(`${origin}/admin.html`, {
    headers: { Cookie: cookie },
  });
  const adminHtml = await adminPage.text();
  assert.match(adminHtml, /id="admin-content-form"/);
  assert.match(adminHtml, /Shared site content/);
  assert.doesNotMatch(adminHtml, /id="admin-login-form"/);

  const csrfToken = await getCsrfToken(cookie);
  const logout = await fetch(`${origin}/api/admin/logout`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: origin,
      "X-CSRF-Token": csrfToken,
    },
  });
  assert.equal(logout.status, 200);
  const loggedOutSession = await fetch(`${origin}/api/admin/session`, {
    headers: { Cookie: cookie },
  });
  assert.equal(loggedOutSession.status, 401);
});

test("customer registration normalizes identity and stores only a password hash", async () => {
  const csrf = await getCustomerCsrf();
  const password = "correct horse battery staple";
  const response = await fetch(`${origin}/api/customer/register`, {
    method: "POST",
    headers: customerRequestHeaders(csrf),
    body: JSON.stringify({
      name: "  Aida\n Example ",
      email: "  AIDA@Example.COM ",
      password,
    }),
  });
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.deepEqual(result.customer, {
    id: "customer-1",
    name: "Aida Example",
    email: "aida@example.com",
  });
  assert.equal(result.authenticated, true);
  assert.equal(typeof result.csrfToken, "string");
  assert.doesNotMatch(JSON.stringify(result), new RegExp(password));

  const [user] = customerAuthStore.users.values();
  assert.notEqual(user.password_hash, password);
  assert.match(user.password_hash, /^[a-f0-9]{128}$/);
  assert.match(user.password_salt, /^[A-Za-z0-9_-]{22}$/);
  const setCookie = response.headers.get("set-cookie");
  assert.match(setCookie, /travelhorizon_customer=/);
  const sessionToken = setCookie.match(/travelhorizon_customer=([^;,]*)/)[1];
  assert.equal(JSON.stringify(result).includes(sessionToken), false);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\//);
  assert.match(setCookie, /Max-Age=2592000/);
  assert.doesNotMatch(setCookie, /travelhorizon_admin=/);
});

test("customer registration rejects invalid fields and malformed JSON", async () => {
  const csrf = await getCustomerCsrf();
  for (const body of [
    { name: "", email: "aida@example.com", password: "correct horse battery staple" },
    { name: "Aida", email: "not-an-email", password: "correct horse battery staple" },
    { name: "Aida", email: "aida@example.com", password: "short" },
  ]) {
    const response = await fetch(`${origin}/api/customer/register`, {
      method: "POST",
      headers: customerRequestHeaders(csrf),
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 400);
  }

  const malformed = await fetch(`${origin}/api/customer/register`, {
    method: "POST",
    headers: customerRequestHeaders(csrf),
    body: '{"name":',
  });
  assert.equal(malformed.status, 400);

});

test("customer registration handles duplicate email safely", async () => {
  const csrf = await getCustomerCsrf();
  const registration = await fetch(`${origin}/api/customer/register`, {
    method: "POST",
    headers: customerRequestHeaders(csrf),
    body: JSON.stringify({
      name: "Aida",
      email: "aida@example.com",
      password: "correct horse battery staple",
    }),
  });
  assert.equal(registration.status, 201);
  const duplicateCsrf = await getCustomerCsrf();
  const duplicate = await fetch(`${origin}/api/customer/register`, {
    method: "POST",
    headers: customerRequestHeaders(duplicateCsrf),
    body: JSON.stringify({
      name: "Another Aida",
      email: " AIDA@EXAMPLE.COM ",
      password: "another correct horse battery",
    }),
  });
  assert.equal(duplicate.status, 409);
});

test("customer login uses generic failures and exposes only the safe profile", async () => {
  const registrationCsrf = await getCustomerCsrf();
  await fetch(`${origin}/api/customer/register`, {
    method: "POST",
    headers: customerRequestHeaders(registrationCsrf),
    body: JSON.stringify({
      name: "Aida Example",
      email: "aida@example.com",
      password: "correct horse battery staple",
    }),
  });

  const csrf = await getCustomerCsrf();
  const invalid = await fetch(`${origin}/api/customer/login`, {
    method: "POST",
    headers: customerRequestHeaders(csrf),
    body: JSON.stringify({
      email: "aida@example.com",
      password: "wrong password here",
    }),
  });
  assert.equal(invalid.status, 401);
  assert.deepEqual(await invalid.json(), {
    error: "Email or password is incorrect.",
  });

  const loginCsrf = await getCustomerCsrf();
  const login = await fetch(`${origin}/api/customer/login`, {
    method: "POST",
    headers: customerRequestHeaders(loginCsrf),
    body: JSON.stringify({
      email: " AIDA@EXAMPLE.COM ",
      password: "correct horse battery staple",
    }),
  });
  assert.equal(login.status, 200);
  const loginResult = await login.json();
  assert.deepEqual(loginResult.customer, {
    id: "customer-1",
    name: "Aida Example",
    email: "aida@example.com",
  });
  const cookie = customerSessionCookie(login);
  assert.match(login.headers.get("set-cookie"), /HttpOnly/);

  const unauthorized = await fetch(`${origin}/api/customer/me`);
  assert.equal(unauthorized.status, 401);
  const profile = await fetch(`${origin}/api/customer/me`, {
    headers: { Cookie: cookie },
  });
  assert.equal(profile.status, 200);
  const profileResult = await profile.json();
  assert.deepEqual(profileResult.customer, loginResult.customer);
  assert.doesNotMatch(JSON.stringify(profileResult), /password|salt|token/i);
});

test("customer session persists across server instances and logout revokes it", async () => {
  const csrf = await getCustomerCsrf();
  const registration = await fetch(`${origin}/api/customer/register`, {
    method: "POST",
    headers: customerRequestHeaders(csrf),
    body: JSON.stringify({
      name: "Aida Example",
      email: "aida@example.com",
      password: "correct horse battery staple",
    }),
  });
  assert.equal(registration.status, 201);
  const sessionCookie = customerSessionCookie(registration);
  const authResult = await registration.json();

  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await startServer();

  const afterRestart = await fetch(`${origin}/api/customer/me`, {
    headers: { Cookie: sessionCookie },
  });
  assert.equal(afterRestart.status, 200);

  const cookies = `${sessionCookie}; travelhorizon_customer_csrf=${authResult.csrfToken}`;
  const missingCsrf = await fetch(`${origin}/api/customer/logout`, {
    method: "POST",
    headers: { Cookie: cookies, Origin: origin },
  });
  assert.equal(missingCsrf.status, 403);

  const logout = await fetch(`${origin}/api/customer/logout`, {
    method: "POST",
    headers: {
      Cookie: cookies,
      Origin: origin,
      "X-CSRF-Token": authResult.csrfToken,
    },
  });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  const revoked = await fetch(`${origin}/api/customer/me`, {
    headers: { Cookie: sessionCookie },
  });
  assert.equal(revoked.status, 401);
});

test("customer and admin sessions are isolated and customer writes require same-origin CSRF", async () => {
  const csrf = await getCustomerCsrf();
  const crossOrigin = await fetch(`${origin}/api/customer/register`, {
    method: "POST",
    headers: customerRequestHeaders(csrf, { Origin: "https://attacker.example" }),
    body: JSON.stringify({
      name: "Aida",
      email: "aida@example.com",
      password: "correct horse battery staple",
    }),
  });
  assert.equal(crossOrigin.status, 403);
  const csrfMismatch = await fetch(`${origin}/api/customer/register`, {
    method: "POST",
    headers: customerRequestHeaders(csrf, { "X-CSRF-Token": "invalid" }),
    body: JSON.stringify({
      name: "Aida",
      email: "aida@example.com",
      password: "correct horse battery staple",
    }),
  });
  assert.equal(csrfMismatch.status, 403);

  const registration = await fetch(`${origin}/api/customer/register`, {
    method: "POST",
    headers: customerRequestHeaders(csrf),
    body: JSON.stringify({
      name: "Aida",
      email: "aida@example.com",
      password: "correct horse battery staple",
    }),
  });
  const customerCookie = customerSessionCookie(registration);
  const adminSessionFromCustomer = await fetch(`${origin}/api/admin/session`, {
    headers: { Cookie: customerCookie },
  });
  assert.equal(adminSessionFromCustomer.status, 401);

  const adminLogin = await signIn();
  const adminCookie = adminLogin.headers.get("set-cookie").split(";")[0];
  const customerProfileFromAdmin = await fetch(`${origin}/api/customer/me`, {
    headers: { Cookie: adminCookie },
  });
  assert.equal(customerProfileFromAdmin.status, 401);
});

test("customer auth endpoints set Secure cookies in production and rate-limit attempts", async () => {
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await startServer({ secureCookies: true });

  const csrf = await getCustomerCsrf();
  const registrationOrigin = `https://${new URL(origin).host}`;
  const secureRegistration = await fetch(`${origin}/api/customer/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: registrationOrigin,
      Cookie: csrf.csrfCookie,
      "X-CSRF-Token": csrf.csrfToken,
    },
    body: JSON.stringify({
      name: "Aida",
      email: "aida@example.com",
      password: "correct horse battery staple",
    }),
  });
  assert.equal(secureRegistration.status, 201);
  assert.match(secureRegistration.headers.get("set-cookie"), /Secure/);

  const registrationLimiterCsrf = await getCustomerCsrf();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await fetch(`${origin}/api/customer/register`, {
      method: "POST",
      headers: customerRequestHeaders(registrationLimiterCsrf, {
        Origin: registrationOrigin,
      }),
      body: JSON.stringify({
        name: "",
        email: "aida@example.com",
        password: "correct horse battery staple",
      }),
    });
    assert.equal(response.status, 400);
  }
  const registrationThrottled = await fetch(
    `${origin}/api/customer/register`,
    {
      method: "POST",
    headers: customerRequestHeaders(registrationLimiterCsrf, {
      Origin: registrationOrigin,
    }),
      body: JSON.stringify({
        name: "",
        email: "aida@example.com",
        password: "correct horse battery staple",
      }),
    },
  );
  assert.equal(registrationThrottled.status, 429);

  const limiterCsrf = await getCustomerCsrf();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await fetch(`${origin}/api/customer/login`, {
      method: "POST",
      headers: customerRequestHeaders(limiterCsrf, {
        Origin: registrationOrigin,
      }),
      body: JSON.stringify({ email: "invalid", password: "wrong" }),
    });
    assert.equal(response.status, 400);
  }
  const throttled = await fetch(`${origin}/api/customer/login`, {
    method: "POST",
    headers: customerRequestHeaders(limiterCsrf, {
      Origin: registrationOrigin,
    }),
    body: JSON.stringify({ email: "invalid", password: "wrong" }),
  });
  assert.equal(throttled.status, 429);
});

test("content writes require an admin session and CSRF token and persist", async () => {
  const unauthenticated = await fetch(`${origin}/api/admin/content`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
    },
    body: JSON.stringify({ content: contentOverride }),
  });
  assert.equal(unauthenticated.status, 401);

  const login = await signIn();
  const cookie = login.headers.get("set-cookie");
  const csrfToken = await getCsrfToken(cookie);
  const rejectedWrite = await fetch(`${origin}/api/admin/content`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: origin,
    },
    body: JSON.stringify({ content: contentOverride }),
  });
  assert.equal(rejectedWrite.status, 403);

  const write = await fetch(`${origin}/api/admin/content`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: origin,
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({ content: contentOverride }),
  });
  assert.equal(write.status, 200);
  assert.deepEqual(await (await fetch(`${origin}/api/content`)).json(), contentOverride);

  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  server = undefined;
  await startServer();
  assert.deepEqual(await (await fetch(`${origin}/api/content`)).json(), contentOverride);

  const restartedLogin = await signIn();
  const restartedCookie = restartedLogin.headers.get("set-cookie");
  const restartedCsrfToken = await getCsrfToken(restartedCookie);
  const reset = await fetch(`${origin}/api/admin/content`, {
    method: "DELETE",
    headers: {
      Cookie: restartedCookie,
      Origin: origin,
      "X-CSRF-Token": restartedCsrfToken,
    },
  });
  assert.equal(reset.status, 200);
  assert.deepEqual(await (await fetch(`${origin}/api/content`)).json(), {});
});

test("catalog changes require an admin session, validate photos, and persist", async () => {
  const unauthenticated = await fetch(`${origin}/api/admin/catalog`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
    },
    body: JSON.stringify({ catalog: catalogOverride }),
  });
  assert.equal(unauthenticated.status, 401);

  const login = await signIn();
  const cookie = login.headers.get("set-cookie");
  const missingCsrf = await fetch(`${origin}/api/admin/catalog`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: origin,
    },
    body: JSON.stringify({ catalog: catalogOverride }),
  });
  assert.equal(missingCsrf.status, 403);

  const csrfToken = await getCsrfToken(cookie);
  const invalidCatalog = structuredClone(catalogOverride);
  invalidCatalog.tours[0].image.url = "https://images.example.com/photo.jpg";
  const rejected = await fetch(`${origin}/api/admin/catalog`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: origin,
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({ catalog: invalidCatalog }),
  });
  assert.equal(rejected.status, 400);

  const missingTitleCatalog = structuredClone(catalogOverride);
  missingTitleCatalog.tours[0].fields.en.title = "";
  const missingTitle = await fetch(`${origin}/api/admin/catalog`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: origin,
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({ catalog: missingTitleCatalog }),
  });
  assert.equal(missingTitle.status, 400);
  assert.match((await missingTitle.json()).error, /en title is required/);

  const missingAltCatalog = structuredClone(catalogOverride);
  missingAltCatalog.tours[0].fields.en.alt = "";
  const missingAlt = await fetch(`${origin}/api/admin/catalog`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: origin,
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({ catalog: missingAltCatalog }),
  });
  assert.equal(missingAlt.status, 400);
  assert.match((await missingAlt.json()).error, /en alt is required/);

  const saved = await fetch(`${origin}/api/admin/catalog`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: origin,
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({ catalog: catalogOverride }),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(
    (await (await fetch(`${origin}/api/catalog`)).json()).catalog,
    catalogOverride,
  );

  const contact = await fetch(`${origin}/api/contact`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
    },
    body: JSON.stringify({
      name: "Catalog Test",
      email: "catalog@example.com",
      tour: "custom-route",
      travelers: "1",
      interest: "general",
      message: "",
      language: "en",
    }),
  });
  assert.equal(contact.status, 200);
  assert.match(JSON.parse(telegramCalls[0].options.body).text, /Tour: Custom route/);
  assert.match(JSON.parse(telegramCalls[0].options.body).text, /\$240/);

  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  server = undefined;
  await startServer();
  assert.deepEqual(
    (await (await fetch(`${origin}/api/catalog`)).json()).catalog,
    catalogOverride,
  );

  const restartedLogin = await signIn();
  const restartedCookie = restartedLogin.headers.get("set-cookie");
  const restartedCsrfToken = await getCsrfToken(restartedCookie);
  const reset = await fetch(`${origin}/api/admin/catalog`, {
    method: "DELETE",
    headers: {
      Cookie: restartedCookie,
      Origin: origin,
      "X-CSRF-Token": restartedCsrfToken,
    },
  });
  assert.equal(reset.status, 200);
  assert.deepEqual(await (await fetch(`${origin}/api/catalog`)).json(), {
    catalog: null,
  });
});

test("rejects cross-origin login and does not expose backend files", async () => {
  const rejectedLogin = await fetch(`${origin}/api/admin/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://attacker.example",
    },
    body: JSON.stringify({ username: adminUsername, password: adminPassword }),
  });
  assert.equal(rejectedLogin.status, 403);

  const serverSource = await fetch(`${origin}/server.js`);
  assert.equal(serverSource.status, 404);
  const storedData = await fetch(`${origin}/data/content.json`);
  assert.equal(storedData.status, 404);
});

test("content policy allows the licensed Wikimedia image hosts only", async () => {
  const response = await fetch(`${origin}/tours.html`);
  const policy = response.headers.get("content-security-policy");
  assert.match(
    policy,
    /img-src 'self' https:\/\/thumb\.wikimedia\.org https:\/\/upload\.wikimedia\.org/,
  );
  assert.doesNotMatch(policy, /unsplash/i);
});

test("Swagger UI documents the API without exposing runtime secrets", async () => {
  const response = await fetch(`${origin}/api-docs`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  assert.match(
    response.headers.get("content-security-policy"),
    /script-src 'self' 'unsafe-inline'/,
  );
  const html = await response.text();
  assert.match(html, /TravelHorizon API/);
  assert.match(html, /swagger-ui-bundle\.js/);
  assert.doesNotMatch(
    html,
    /TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|ADMIN_PASSWORD|DATABASE_URL|test-bot-token|a-long-test-password/,
  );

  const initialization = await fetch(`${origin}/api-docs/swagger-ui-init.js`);
  assert.equal(initialization.status, 200);
  const configuration = await initialization.text();
  assert.match(configuration, /\/api\/admin\/catalog/);
  assert.match(configuration, /\/api\/contact/);
  assert.doesNotMatch(
    configuration,
    /TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|ADMIN_PASSWORD|DATABASE_URL|test-bot-token|a-long-test-password/,
  );

  const bundle = await fetch(`${origin}/api-docs/swagger-ui-bundle.js`, {
    method: "HEAD",
  });
  assert.equal(bundle.status, 200);
  assert.match(bundle.headers.get("content-type"), /javascript/);
});

test("limits repeated failed sign-in attempts", async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await signIn(adminUsername, "wrong-password");
    assert.equal(response.status, 401);
  }
  const throttled = await signIn();
  assert.equal(throttled.status, 429);
});

test("sends validated contact enquiries to the configured Telegram chat", async () => {
  const response = await fetch(`${origin}/api/contact`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
    },
    body: JSON.stringify({
      name: "Aida Example",
      email: "aida@example.com",
      tour: "ala",
      travelers: "2",
      interest: "general",
      message: "We are interested in September dates.",
      language: "en",
    }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { sent: true });
  assert.equal(telegramCalls.length, 1);
  assert.equal(
    telegramCalls[0].url,
    "https://telegram.test/bottest-bot-token/sendMessage",
  );
  assert.deepEqual(JSON.parse(telegramCalls[0].options.body), {
    chat_id: "-100123456",
    text: [
      "New TravelHorizon enquiry",
      "Name: Aida Example",
      "Email: aida@example.com",
      "Tour: Ala-Archa, on foot",
      "Travelers: 2",
      "Interested in: A trip to Kyrgyzstan",
      "Message: We are interested in September dates.",
      "Indicative starting total (not a quote): $140",
    ].join("\n"),
    disable_web_page_preview: true,
  });
});

test("accepts researched tour IDs without inventing unpublished prices", async () => {
  const response = await fetch(`${origin}/api/contact`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
    },
    body: JSON.stringify({
      name: "Aida Example",
      email: "aida@example.com",
      tour: "kelsuu",
      travelers: 2,
      interest: "canyon",
      message: "",
      language: "en",
    }),
  });

  assert.equal(response.status, 200);
  const text = JSON.parse(telegramCalls[0].options.body).text;
  assert.match(text, /Tour: Kel-Suu by horseback/);
  assert.match(text, /Interested in: Canyons and waterfalls/);
  assert.doesNotMatch(text, /starting total|Estimated total/i);
});

test("validates enquiries and rejects cross-origin submissions", async () => {
  const rejectedOrigin = await fetch(`${origin}/api/contact`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://attacker.example",
    },
    body: JSON.stringify({}),
  });
  assert.equal(rejectedOrigin.status, 403);

  const invalidEmail = await fetch(`${origin}/api/contact`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
    },
    body: JSON.stringify({
      name: "Aida",
      email: "not-an-email",
      travelers: 1,
      interest: "general",
      language: "en",
    }),
  });
  assert.equal(invalidEmail.status, 400);
  assert.equal(telegramCalls.length, 0);

  const removedTour = await fetch(`${origin}/api/contact`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
    },
    body: JSON.stringify({
      name: "Aida",
      email: "aida@example.com",
      tour: "jyrgalan",
      travelers: 1,
      interest: "general",
      language: "en",
    }),
  });
  assert.equal(removedTour.status, 400);
  assert.equal(telegramCalls.length, 0);
});

test("rate limits contact enquiries", async () => {
  const enquiry = {
    name: "Aida",
    email: "aida@example.com",
    travelers: 1,
    interest: "general",
    language: "en",
  };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await fetch(`${origin}/api/contact`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify(enquiry),
    });
    assert.equal(response.status, 200);
  }
  const throttled = await fetch(`${origin}/api/contact`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
    },
    body: JSON.stringify(enquiry),
  });
  assert.equal(throttled.status, 429);
  assert.equal(telegramCalls.length, 5);
});

test("public APIs work without environment configuration and admin remains disabled", async () => {
  const application = createApplication({
    store: createMemoryStore(),
    adminUsername: "",
    adminPassword: "",
    telegramBotToken: "",
    telegramChatId: "",
  });
  const unconfiguredServer = application.server;
  await new Promise((resolve) =>
    unconfiguredServer.listen(0, "127.0.0.1", resolve),
  );
  const unconfiguredOrigin = `http://127.0.0.1:${unconfiguredServer.address().port}`;

  try {
    const contentResponse = await fetch(`${unconfiguredOrigin}/api/content`);
    assert.equal(contentResponse.status, 200);
    assert.match(contentResponse.headers.get("content-type"), /application\/json/);
    assert.deepEqual(await contentResponse.json(), {
      en: {},
      ru: {},
      ky: {},
    });

    const catalogResponse = await fetch(`${unconfiguredOrigin}/api/catalog`);
    assert.equal(catalogResponse.status, 200);
    const catalogResult = await catalogResponse.json();
    assert.ok(Array.isArray(catalogResult.catalog.tours));
    assert.ok(Array.isArray(catalogResult.catalog.experiences));

    const adminRequests = [
      ["/api/admin/login", "POST", { username: "admin", password: adminPassword }],
      ["/api/admin/session", "GET"],
      ["/api/admin/content", "PUT", { content: contentOverride }],
      ["/api/admin/content", "DELETE"],
      ["/api/admin/catalog", "PUT", { catalog: catalogOverride }],
      ["/api/admin/catalog", "DELETE"],
      ["/api/admin/logout", "POST"],
    ];
    for (const [pathname, method, body] of adminRequests) {
      const response = await fetch(`${unconfiguredOrigin}${pathname}`, {
        method,
        headers: {
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(method !== "GET" ? { Origin: unconfiguredOrigin } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(response.status, 503, pathname);
      assert.equal(typeof (await response.json()).error, "string");
    }

    const adminPage = await fetch(`${unconfiguredOrigin}/admin.html`);
    assert.equal(adminPage.status, 200);
    const adminPageHtml = await adminPage.text();
    assert.match(adminPageHtml, /id="admin-login-form"/);
    assert.doesNotMatch(adminPageHtml, /id="admin-content-form"/);

    const contactResponse = await fetch(`${unconfiguredOrigin}/api/contact`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: unconfiguredOrigin,
      },
      body: JSON.stringify({
        name: "Aida Example",
        email: "aida@example.com",
        travelers: 1,
        interest: "general",
      }),
    });
    assert.equal(contactResponse.status, 503);
    assert.deepEqual(await contactResponse.json(), {
      code: "TELEGRAM_NOT_CONFIGURED",
      error: "Telegram contact integration is not configured.",
    });
  } finally {
    await new Promise((resolve, reject) =>
      unconfiguredServer.close((error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }
});

test("public APIs return JSON when the database has no imported content", async () => {
  const application = createApplication({
    store: createMemoryStore({ content: {}, catalog: null }),
    adminUsername: "",
    adminPassword: "",
    telegramBotToken: "",
    telegramChatId: "",
  });
  const missingDataServer = application.server;
  await new Promise((resolve) =>
    missingDataServer.listen(0, "127.0.0.1", resolve),
  );
  const missingDataOrigin = `http://127.0.0.1:${missingDataServer.address().port}`;

  try {
    const content = await fetch(`${missingDataOrigin}/api/content`);
    assert.equal(content.status, 200);
    assert.match(content.headers.get("content-type"), /application\/json/);
    assert.deepEqual(await content.json(), {});

    const catalog = await fetch(`${missingDataOrigin}/api/catalog`);
    assert.equal(catalog.status, 200);
    assert.match(catalog.headers.get("content-type"), /application\/json/);
    assert.deepEqual(await catalog.json(), { catalog: null });

    const toursPage = await fetch(`${missingDataOrigin}/tours.html`);
    assert.equal(toursPage.status, 200);
    assert.match(await toursPage.text(), /Ala-Archa, on foot/);
  } finally {
    await new Promise((resolve, reject) =>
      missingDataServer.close((error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }
});

test("server refuses to start when DATABASE_URL is not configured", async () => {
  const projectDirectory = path.join(__dirname, "..");

  const child = spawn(process.execPath, ["server.js"], {
    cwd: projectDirectory,
    env: {
      PATH: process.env.PATH || "",
      NODE_ENV: "production",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });

  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code));
  });
  assert.equal(exitCode, 1, output);
  assert.match(output, /DATABASE_URL must be configured/);
});
