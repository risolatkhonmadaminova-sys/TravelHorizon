if (process.env.NODE_ENV !== "production") {
  require("dotenv").config();
}

const crypto = require("node:crypto");
const express = require("express");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { promisify } = require("node:util");
const swaggerJsdoc = require("swagger-jsdoc");
const swaggerUi = require("swagger-ui-express");
const {
  assertCustomerAuthMigrationApplied,
  assertJsonMigrationApplied,
  createContentStore,
  createCustomerAuthStore,
  createPool,
  initializeDatabase,
} = require("./database");

const scrypt = promisify(crypto.scrypt);
const rootDirectory = __dirname;
const swaggerDocument = swaggerJsdoc({
  definition: {
    openapi: "3.0.0",
    info: {
      title: "TravelHorizon API",
      version: "1.0.0",
      description:
        "API for TravelHorizon public content, customer authentication, contact enquiries, and protected admin operations.",
    },
    servers: [{ url: "/" }],
  },
  apis: [path.join(rootDirectory, "api", "openapi.js")],
});
const docsApplication = express();
docsApplication.use(
  "/api-docs",
  swaggerUi.serve,
  swaggerUi.setup(swaggerDocument, {
    customSiteTitle: "TravelHorizon API",
  }),
);
const docsContentSecurityPolicy =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";
const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};
const staticFiles = new Set([
  "about.html",
  "admin-login.html",
  "admin.html",
  "account.html",
  "contacts.html",
  "login.html",
  "experiences.html",
  "index.html",
  "partners.html",
  "register.html",
  "script.js",
  "styles.css",
  "tours.html",
]);
const sessionCookieName = "travelhorizon_admin";
const sessionLifetimeMs = 12 * 60 * 60 * 1000;
const customerSessionCookieName = "travelhorizon_customer";
const customerCsrfCookieName = "travelhorizon_customer_csrf";
const customerSessionLifetimeMs = 30 * 24 * 60 * 60 * 1000;
const loginWindowMs = 15 * 60 * 1000;
const maxLoginAttempts = 5;
const customerAuthWindowMs = 15 * 60 * 1000;
const maxCustomerAuthAttempts = 5;
const contactWindowMs = 15 * 60 * 1000;
const maxContactAttempts = 5;
const maxRequestBytes = 256 * 1024;
const maxContentBytes = 128 * 1024;
const passwordHashBytes = 64;
const minimumCustomerPasswordLength = 12;
const maximumCustomerPasswordBytes = 1024;
const languages = new Set(["en", "ru", "ky"]);
const catalogLanguages = ["en", "ru", "ky"];
const tourFields = [
  "label",
  "location",
  "title",
  "price",
  "activity",
  "season",
  "description",
  "includes",
  "alt",
];
const experienceFields = [
  "kicker",
  "title",
  "location",
  "price",
  "copy",
  "includes",
  "alt",
];
const allowedTourTags = new Set(["trekking", "water", "culture"]);
const allowedExperienceTopics = new Set([
  "horse",
  "yurt",
  "trek",
  "canyon",
  "food",
  "eagle",
]);
const allowedImageHosts = new Set([
  "thumb.wikimedia.org",
  "upload.wikimedia.org",
]);

function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeCatalogEntry(entry, kind, ids) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`Invalid ${kind} catalog entry.`);
  }
  const { id, fields, image } = entry;
  if (
    typeof id !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,39}$/.test(id) ||
    ids.has(id)
  ) {
    throw new Error(`Invalid or duplicate ${kind} ID.`);
  }
  ids.add(id);

  const expectedFields = kind === "tour" ? tourFields : experienceFields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    throw new Error(`Invalid localized fields for ${kind} "${id}".`);
  }
  const normalizedFields = {};
  for (const language of catalogLanguages) {
    const localized = fields[language];
    if (!localized || typeof localized !== "object" || Array.isArray(localized)) {
      throw new Error(`Missing ${language} content for ${kind} "${id}".`);
    }
    normalizedFields[language] = {};
    for (const field of expectedFields) {
      const text = localized[field];
      if (typeof text !== "string" || text.length > 2000) {
        throw new Error(`Invalid ${language} ${field} for ${kind} "${id}".`);
      }
      const normalizedText = text.trim();
      if (["title", "alt"].includes(field) && !normalizedText) {
        throw new Error(`${language} ${field} is required for ${kind} "${id}".`);
      }
      normalizedFields[language][field] = normalizedText;
    }
  }

  if (!image || typeof image !== "object" || Array.isArray(image)) {
    throw new Error(`Invalid image details for ${kind} "${id}".`);
  }
  let imageUrl;
  try {
    imageUrl = new URL(image.url);
  } catch {
    throw new Error(`Invalid image URL for ${kind} "${id}".`);
  }
  if (
    imageUrl.protocol !== "https:" ||
    !allowedImageHosts.has(imageUrl.hostname)
  ) {
    throw new Error(
      `Images for ${kind} "${id}" must be hosted on Wikimedia Commons.`,
    );
  }
  for (const field of ["credit", "license"]) {
    if (
      typeof image[field] !== "string" ||
      image[field].trim().length > 160
    ) {
      throw new Error(`Invalid image ${field} for ${kind} "${id}".`);
    }
    if (!image.credit.trim() || !image.license.trim()) {
      throw new Error(`Image credit and license are required for ${kind} "${id}".`);
    }
  }
  for (const field of ["sourceUrl", "licenseUrl"]) {
    if (typeof image[field] !== "string" || !isHttpsUrl(image[field])) {
      throw new Error(`Invalid image ${field} for ${kind} "${id}".`);
    }
  }

  const normalized = {
    id,
    fields: normalizedFields,
    image: {
      url: imageUrl.href,
      credit: image.credit.trim(),
      sourceUrl: image.sourceUrl,
      license: image.license.trim(),
      licenseUrl: image.licenseUrl,
    },
  };
  if (kind === "tour") {
    if (
      !Array.isArray(entry.tags) ||
      entry.tags.length === 0 ||
      entry.tags.some((tag) => !allowedTourTags.has(tag)) ||
      new Set(entry.tags).size !== entry.tags.length
    ) {
      throw new Error(`Invalid tour filters for "${id}".`);
    }
    normalized.tags = [...entry.tags];
  } else {
    if (!allowedExperienceTopics.has(entry.topic)) {
      throw new Error(`Invalid experience enquiry topic for "${id}".`);
    }
    if (
      typeof entry.listingUrl !== "string" ||
      (entry.listingUrl !== "" && !isHttpsUrl(entry.listingUrl))
    ) {
      throw new Error(`Invalid operator listing URL for experience "${id}".`);
    }
    normalized.topic = entry.topic;
    normalized.listingUrl = entry.listingUrl;
  }
  return normalized;
}

function normalizeCatalog(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Catalog must be an object with tours and experiences.");
  }
  const normalized = {};
  for (const kind of ["tours", "experiences"]) {
    if (!Array.isArray(value[kind]) || value[kind].length > 50) {
      throw new Error(`Catalog ${kind} must be a list of at most 50 entries.`);
    }
    const ids = new Set();
    normalized[kind] = value[kind].map((entry) =>
      normalizeCatalogEntry(entry, kind === "tours" ? "tour" : "experience", ids),
    );
  }
  if (Buffer.byteLength(JSON.stringify(normalized)) > 512 * 1024) {
    throw new Error("Catalog exceeds the maximum allowed size.");
  }
  return normalized;
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    ...headers,
  });
  response.end(JSON.stringify(value));
}

function parseCookies(header = "") {
  const cookies = new Map();
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    cookies.set(name, value);
  }
  return cookies;
}

function constantTimeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length &&
    crypto.timingSafeEqual(leftBuffer, rightBuffer)
  );
}

async function hashCustomerPassword(password, salt) {
  const hash = await scrypt(password, salt, passwordHashBytes);
  return hash.toString("hex");
}

function normalizeContent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Content must be an object keyed by language.");
  }

  const normalized = {};
  for (const [language, entries] of Object.entries(value)) {
    if (
      !languages.has(language) ||
      !entries ||
      typeof entries !== "object" ||
      Array.isArray(entries)
    ) {
      throw new Error(`Invalid content data for language "${language}".`);
    }

    normalized[language] = {};
    for (const [key, text] of Object.entries(entries)) {
      if (
        !/^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)*$/.test(key) ||
        typeof text !== "string" ||
        text.length > 2000
      ) {
        throw new Error(`Invalid content entry "${language}.${key}".`);
      }
      normalized[language][key] = text;
    }
  }

  if (Buffer.byteLength(JSON.stringify(normalized)) > maxContentBytes) {
    throw new Error("Content exceeds the maximum allowed size.");
  }
  return normalized;
}

async function readJsonBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxRequestBytes) {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.statusCode = 400;
    throw error;
  }
}

function createApplication({
  store,
  customerAuthStore,
  adminUsername,
  adminPassword,
  secureCookies = false,
  telegramBotToken = process.env.TELEGRAM_BOT_TOKEN,
  telegramChatId = process.env.TELEGRAM_CHAT_ID,
  telegramApiBase = "https://api.telegram.org",
  fetchImpl = globalThis.fetch,
}) {
  const adminConfigured =
    typeof adminUsername === "string" &&
    Boolean(adminUsername.trim()) &&
    typeof adminPassword === "string" &&
    adminPassword.length >= 12;

  const passwordSalt = crypto.randomBytes(16);
  const passwordHash = adminConfigured
    ? crypto.scryptSync(adminPassword, passwordSalt, 64)
    : undefined;
  const sessions = new Map();
  const loginAttempts = new Map();
  const customerLoginAttempts = new Map();
  const customerRegistrationAttempts = new Map();
  const contactAttempts = new Map();
  const dummyPasswordSalt = crypto.randomBytes(16);
  const dummyPasswordHash = crypto.randomBytes(passwordHashBytes).toString("hex");
  if (!store) throw new Error("A PostgreSQL-backed content store is required.");

  function getSession(request) {
    const token = parseCookies(request.headers.cookie).get(sessionCookieName);
    if (!token) return undefined;
    const session = sessions.get(token);
    if (!session) return undefined;
    if (session.expiresAt <= Date.now()) {
      sessions.delete(token);
      return undefined;
    }
    return { token, ...session };
  }

  function isSameOrigin(request) {
    const origin = request.headers.origin;
    if (!origin || !request.headers.host) return false;
    try {
      const parsedOrigin = new URL(origin);
      const expectedProtocol = secureCookies ? "https:" : "http:";
      return (
        parsedOrigin.protocol === expectedProtocol &&
        parsedOrigin.host === request.headers.host
      );
    } catch {
      return false;
    }
  }

  function hasValidCsrfToken(request, session) {
    const suppliedToken = request.headers["x-csrf-token"];
    return (
      typeof suppliedToken === "string" &&
      constantTimeEqual(suppliedToken, session.csrfToken)
    );
  }

  function getLoginAttempts(request) {
    const address =
      request.socket?.remoteAddress ||
      request.headers["x-forwarded-for"] ||
      "unknown";
    const current = loginAttempts.get(address);
    if (!current || current.resetAt <= Date.now()) {
      const next = { count: 0, resetAt: Date.now() + loginWindowMs };
      loginAttempts.set(address, next);
      return next;
    }
    return current;
  }

  function getContactAttempts(request) {
    const address =
      request.socket?.remoteAddress ||
      request.headers["x-forwarded-for"] ||
      "unknown";
    const current = contactAttempts.get(address);
    if (!current || current.resetAt <= Date.now()) {
      const next = { count: 0, resetAt: Date.now() + contactWindowMs };
      contactAttempts.set(address, next);
      return next;
    }
    return current;
  }

  function getCustomerAuthAttempts(attemptsByAddress, request) {
    const address =
      request.socket?.remoteAddress ||
      request.headers["x-forwarded-for"] ||
      "unknown";
    const current = attemptsByAddress.get(address);
    if (!current || current.resetAt <= Date.now()) {
      const attempts = { count: 0, resetAt: Date.now() + customerAuthWindowMs };
      attemptsByAddress.set(address, attempts);
      return { address, attempts };
    }
    return { address, attempts: current };
  }

  function cleanSingleLine(value) {
    return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  }

  function getContactText(body, content, catalog) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Please check the enquiry form and try again.");
    }

    const name =
      typeof body.name === "string" ? cleanSingleLine(body.name) : "";
    const email =
      typeof body.email === "string" ? cleanSingleLine(body.email) : "";
    const tour = typeof body.tour === "string" ? body.tour : "";
    const interest = typeof body.interest === "string" ? body.interest : "";
    const language = typeof body.language === "string" ? body.language : "en";
    const message =
      typeof body.message === "string"
        ? body.message
            .replace(/\r\n?/g, "\n")
            .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
            .trim()
        : "";
    const travelers = Number(body.travelers);

    if (!name || name.length > 100) {
      throw new Error("Enter a name of 1 to 100 characters.");
    }
    if (
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      throw new Error("Enter a valid email address.");
    }
    const knownTours = catalog
      ? catalog.tours.map((entry) => entry.id)
      : ["ala", "song", "issyk", "kelsuu", "jetioguz", "karakol"];
    if (tour && !knownTours.includes(tour)) {
      throw new Error("Choose a valid tour.");
    }
    if (
      ![
        "general",
        "partner",
        "experience",
        "horse",
        "yurt",
        "food",
        "trek",
        "canyon",
        "eagle",
      ].includes(interest)
    ) {
      throw new Error("Choose a valid enquiry topic.");
    }
    if (!Number.isInteger(travelers) || travelers < 1 || travelers > 20) {
      throw new Error("Choose between 1 and 20 travelers.");
    }
    if (!languages.has(language) || message.length > 2000) {
      throw new Error("Please check the message and try again.");
    }

    const translations = content[language] || {};
    const defaultTourNames = {
      ala: "Ala-Archa, on foot",
      song: "A night at Song-Kul",
      issyk: "Issyk-Kul, canyons & local food",
      kelsuu: "Kel-Suu by horseback",
      jetioguz: "Jeti-Oguz, Barskoon & Skazka",
      karakol: "Karakol horse ride & yurt",
    };
    const catalogTour = catalog?.tours.find((entry) => entry.id === tour);
    const tourName = tour
      ? catalogTour?.fields[language].title ||
        translations[`trip.${tour}.title`] ||
        defaultTourNames[tour] ||
        tour
      : "Not selected";
    const interestKeys = {
      general: "contacts.form.general",
      partner: "contacts.form.partner",
      experience: "contacts.form.experience",
      horse: "experiences.horse.title",
      yurt: "experiences.yurt.title",
      food: "experiences.food.title",
      trek: "experiences.trek.title",
      canyon: "experiences.canyon.title",
      eagle: "experiences.eagle.title",
    };
    const defaultInterestNames = {
      general: "A trip to Kyrgyzstan",
      partner: "Partnering with TravelHorizon",
      experience: "A local experience",
      horse: "On horseback",
      yurt: "A yurt stay",
      food: "Local food",
      trek: "A mountain trek",
      canyon: "Canyons and waterfalls",
      eagle: "Eagle-hunter demonstration",
    };
    const interestName =
      translations[interestKeys[interest]] || defaultInterestNames[interest];
    const defaultTourPrices = {
      ala: 70,
      issyk: 80,
      jetioguz: 120,
      karakol: 120,
    };
    const priceText = tour
      ? catalogTour?.fields[language].price ||
        translations[`trip.${tour}.price`] ||
        (defaultTourPrices[tour] ? `$${defaultTourPrices[tour]}` : "")
      : "";
    const priceMatch = priceText.match(/\d[\d,]*(?:\.\d+)?/);
    const price = priceMatch
      ? Number(priceMatch[0].replace(/,/g, ""))
      : undefined;
    const total = Number.isFinite(price)
      ? `\nIndicative starting total (not a quote): $${(
          price * travelers
        ).toLocaleString("en-US")}`
      : "";

    return [
      "New TravelHorizon enquiry",
      `Name: ${name}`,
      `Email: ${email}`,
      `Tour: ${tourName}`,
      `Travelers: ${travelers}`,
      `Interested in: ${interestName}`,
      `Message: ${message || "-"}`,
    ].join("\n") + total;
  }

  function sessionCookie(token, maxAge = Math.floor(sessionLifetimeMs / 1000)) {
    return [
      `${sessionCookieName}=${token}`,
      "HttpOnly",
      "Path=/",
      "SameSite=Strict",
      `Max-Age=${maxAge}`,
      ...(secureCookies ? ["Secure"] : []),
    ].join("; ");
  }

  function customerSessionCookie(
    token,
    maxAge = Math.floor(customerSessionLifetimeMs / 1000),
  ) {
    return [
      `${customerSessionCookieName}=${token}`,
      "HttpOnly",
      "Path=/",
      "SameSite=Strict",
      `Max-Age=${maxAge}`,
      ...(secureCookies ? ["Secure"] : []),
    ].join("; ");
  }

  function customerCsrfCookie(
    token,
    maxAge = Math.floor(customerSessionLifetimeMs / 1000),
  ) {
    return [
      `${customerCsrfCookieName}=${token}`,
      "Path=/",
      "SameSite=Strict",
      `Max-Age=${maxAge}`,
      ...(secureCookies ? ["Secure"] : []),
    ].join("; ");
  }

  function hasValidCustomerCsrfToken(request) {
    const cookieToken = parseCookies(request.headers.cookie).get(
      customerCsrfCookieName,
    );
    const headerToken = request.headers["x-csrf-token"];
    return (
      typeof cookieToken === "string" &&
      /^[A-Za-z0-9_-]{43}$/.test(cookieToken) &&
      typeof headerToken === "string" &&
      constantTimeEqual(headerToken, cookieToken)
    );
  }

  function getCustomerToken(request) {
    return parseCookies(request.headers.cookie).get(customerSessionCookieName);
  }

  function isJsonRequest(request) {
    return (
      typeof request.headers["content-type"] === "string" &&
      request.headers["content-type"].split(";")[0].trim().toLowerCase() ===
        "application/json"
    );
  }

  function normalizeCustomerIdentity(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return undefined;
    }
    const name =
      typeof body.name === "string" ? cleanSingleLine(body.name) : "";
    const email =
      typeof body.email === "string"
        ? body.email.trim().toLowerCase()
        : "";
    if (
      !name ||
      name.length > 100 ||
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      return undefined;
    }
    return { name, email };
  }

  function validCustomerPassword(password) {
    return (
      typeof password === "string" &&
      [...password].length >= minimumCustomerPasswordLength &&
      Buffer.byteLength(password, "utf8") <= maximumCustomerPasswordBytes
    );
  }

  function customerTokenHash(token) {
    return crypto.createHash("sha256").update(token).digest("hex");
  }

  function customerCookies(token, csrfToken) {
    return [
      customerSessionCookie(token),
      customerCsrfCookie(csrfToken),
    ];
  }

  async function handleApi(request, response, pathname) {
    if (pathname.startsWith("/api/admin/") && !adminConfigured) {
      sendJson(response, 503, {
        error: "Admin access is not configured for this deployment.",
      });
      return;
    }

    if (pathname === "/api/customer/csrf" && request.method === "GET") {
      const csrfToken = crypto.randomBytes(32).toString("base64url");
      sendJson(
        response,
        200,
        { csrfToken },
        { "Set-Cookie": customerCsrfCookie(csrfToken) },
      );
      return;
    }

    if (
      pathname === "/api/customer/register" &&
      request.method === "POST"
    ) {
      if (!customerAuthStore) {
        sendJson(response, 503, {
          error: "Customer authentication is not available.",
        });
        return;
      }
      if (!isSameOrigin(request) || !hasValidCustomerCsrfToken(request)) {
        sendJson(response, 403, { error: "Request verification failed." });
        return;
      }

      const { attempts } = getCustomerAuthAttempts(
        customerRegistrationAttempts,
        request,
      );
      if (attempts.count >= maxCustomerAuthAttempts) {
        sendJson(response, 429, {
          error: "Too many registration attempts. Try again in 15 minutes.",
        });
        return;
      }
      attempts.count += 1;
      if (!isJsonRequest(request)) {
        sendJson(response, 415, {
          error: "Request content type must be application/json.",
        });
        return;
      }

      let body;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        sendJson(response, error.statusCode || 400, { error: error.message });
        return;
      }
      const identity = normalizeCustomerIdentity(body);
      if (
        !identity ||
        !validCustomerPassword(body.password)
      ) {
        sendJson(response, 400, {
          error:
            "Enter a name, valid email address, and password of at least 12 characters.",
        });
        return;
      }

      const passwordSalt = crypto.randomBytes(16).toString("base64url");
      const passwordHash = await hashCustomerPassword(
        body.password,
        Buffer.from(passwordSalt, "base64url"),
      );
      const token = crypto.randomBytes(32).toString("base64url");
      const csrfToken = crypto.randomBytes(32).toString("base64url");
      let customer;
      try {
        customer = await customerAuthStore.registerUser({
          ...identity,
          passwordHash,
          passwordSalt,
          tokenHash: customerTokenHash(token),
          expiresAt: new Date(Date.now() + customerSessionLifetimeMs),
        });
      } catch (error) {
        if (error.code === "23505") {
          sendJson(response, 409, {
            error: "An account with that email already exists.",
          });
          return;
        }
        throw error;
      }

      sendJson(
        response,
        201,
        { authenticated: true, customer, csrfToken },
        { "Set-Cookie": customerCookies(token, csrfToken) },
      );
      return;
    }

    if (
      pathname === "/api/customer/login" &&
      request.method === "POST"
    ) {
      if (!customerAuthStore) {
        sendJson(response, 503, {
          error: "Customer authentication is not available.",
        });
        return;
      }
      if (!isSameOrigin(request) || !hasValidCustomerCsrfToken(request)) {
        sendJson(response, 403, { error: "Request verification failed." });
        return;
      }

      const { address, attempts } = getCustomerAuthAttempts(
        customerLoginAttempts,
        request,
      );
      if (attempts.count >= maxCustomerAuthAttempts) {
        sendJson(response, 429, {
          error: "Too many sign-in attempts. Try again in 15 minutes.",
        });
        return;
      }
      attempts.count += 1;
      if (!isJsonRequest(request)) {
        sendJson(response, 415, {
          error: "Request content type must be application/json.",
        });
        return;
      }

      let credentials;
      try {
        credentials = await readJsonBody(request);
      } catch (error) {
        sendJson(response, error.statusCode || 400, { error: error.message });
        return;
      }
      const email =
        typeof credentials?.email === "string"
          ? credentials.email.trim().toLowerCase()
          : "";
      const password = credentials?.password;
      if (
        email.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        typeof password !== "string" ||
        !password ||
        Buffer.byteLength(password, "utf8") > maximumCustomerPasswordBytes
      ) {
        sendJson(response, 400, {
          error: "Enter a valid email address and password.",
        });
        return;
      }

      const user = await customerAuthStore.findUserByEmail(email);
      const validStoredCredentials =
        user &&
        typeof user.password_salt === "string" &&
        /^[A-Za-z0-9_-]{22}$/.test(user.password_salt) &&
        typeof user.password_hash === "string" &&
        /^[a-f0-9]{128}$/.test(user.password_hash);
      const salt = validStoredCredentials
        ? Buffer.from(user.password_salt, "base64url")
        : dummyPasswordSalt;
      const expectedHash = validStoredCredentials
        ? user.password_hash
        : dummyPasswordHash;
      const suppliedHash = await hashCustomerPassword(password, salt);
      const validPassword = constantTimeEqual(suppliedHash, expectedHash);
      if (!validStoredCredentials || !validPassword) {
        sendJson(response, 401, {
          error: "Email or password is incorrect.",
        });
        return;
      }

      customerLoginAttempts.delete(address);
      const token = crypto.randomBytes(32).toString("base64url");
      const csrfToken = crypto.randomBytes(32).toString("base64url");
      await customerAuthStore.createSession(
        user.id,
        customerTokenHash(token),
        new Date(Date.now() + customerSessionLifetimeMs),
      );
      sendJson(
        response,
        200,
        {
          authenticated: true,
          customer: { id: user.id, name: user.name, email: user.email },
          csrfToken,
        },
        { "Set-Cookie": customerCookies(token, csrfToken) },
      );
      return;
    }

    if (pathname === "/api/customer/me" && request.method === "GET") {
      if (!customerAuthStore) {
        sendJson(response, 503, {
          error: "Customer authentication is not available.",
        });
        return;
      }
      const token = getCustomerToken(request);
      if (!token) {
        sendJson(response, 401, { error: "Sign-in required." });
        return;
      }
      const session = await customerAuthStore.findActiveSession(
        customerTokenHash(token),
      );
      if (!session) {
        sendJson(response, 401, { error: "Sign-in required." });
        return;
      }
      sendJson(response, 200, {
        authenticated: true,
        customer: {
          id: session.id,
          name: session.name,
          email: session.email,
        },
      });
      return;
    }

    if (
      pathname === "/api/customer/logout" &&
      request.method === "POST"
    ) {
      if (!customerAuthStore) {
        sendJson(response, 503, {
          error: "Customer authentication is not available.",
        });
        return;
      }
      if (!isSameOrigin(request) || !hasValidCustomerCsrfToken(request)) {
        sendJson(response, 403, { error: "Request verification failed." });
        return;
      }
      const token = getCustomerToken(request);
      if (!token) {
        sendJson(response, 401, { error: "Sign-in required." });
        return;
      }
      const revoked = await customerAuthStore.revokeSession(
        customerTokenHash(token),
      );
      if (!revoked) {
        sendJson(response, 401, { error: "Sign-in required." });
        return;
      }
      sendJson(
        response,
        200,
        { loggedOut: true },
        {
          "Set-Cookie": [
            customerSessionCookie("", 0),
            customerCsrfCookie("", 0),
          ],
        },
      );
      return;
    }

    if (pathname === "/api/content" && request.method === "GET") {
      sendJson(response, 200, await store.getContent());
      return;
    }

    if (pathname === "/api/catalog" && request.method === "GET") {
      sendJson(response, 200, { catalog: await store.getCatalog() });
      return;
    }

    if (pathname === "/api/contact" && request.method === "POST") {
      if (!isSameOrigin(request)) {
        sendJson(response, 403, { error: "Request origin was rejected." });
        return;
      }
      if (
        typeof telegramBotToken !== "string" ||
        !telegramBotToken ||
        typeof telegramChatId !== "string" ||
        !telegramChatId
      ) {
        sendJson(response, 503, {
          code: "TELEGRAM_NOT_CONFIGURED",
          error: "Telegram contact integration is not configured.",
        });
        return;
      }
      const attempts = getContactAttempts(request);
      if (attempts.count >= maxContactAttempts) {
        sendJson(response, 429, {
          error: "Too many enquiries. Please try again in 15 minutes.",
        });
        return;
      }

      let body;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        sendJson(response, error.statusCode || 400, { error: error.message });
        return;
      }

      const [content, catalog] = await Promise.all([
        store.getContent(),
        store.getCatalog(),
      ]);
      let text;
      try {
        text = getContactText(body, content, catalog);
      } catch (error) {
        sendJson(response, error.statusCode || 400, { error: error.message });
        return;
      }

      attempts.count += 1;
      try {
        const telegramResponse = await fetchImpl(
          `${telegramApiBase}/bot${telegramBotToken}/sendMessage`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: telegramChatId,
              text,
              disable_web_page_preview: true,
            }),
            signal: AbortSignal.timeout(10_000),
          },
        );
        let telegramResult;
        try {
          telegramResult = await telegramResponse.json();
        } catch {
          telegramResult = undefined;
        }
        if (!telegramResponse.ok || telegramResult?.ok !== true) {
          console.error(
            `Telegram rejected an enquiry (HTTP ${telegramResponse.status}).`,
          );
          sendJson(response, 502, {
            error: "Telegram could not deliver your enquiry. Please try again.",
          });
          return;
        }
      } catch (error) {
        console.error(
          `Telegram delivery failed (${error.name || "request error"}).`,
        );
        sendJson(response, 502, {
          error: "Telegram could not deliver your enquiry. Please try again.",
        });
        return;
      }

      sendJson(response, 200, { sent: true });
      return;
    }

    if (
      pathname === "/api/admin/catalog" &&
      (request.method === "PUT" || request.method === "DELETE")
    ) {
      const session = getSession(request);
      if (!session) {
        sendJson(response, 401, { error: "Sign-in required." });
        return;
      }
      if (!isSameOrigin(request) || !hasValidCsrfToken(request, session)) {
        sendJson(response, 403, { error: "Request verification failed." });
        return;
      }

      let nextCatalog;
      if (request.method === "PUT") {
        try {
          const body = await readJsonBody(request);
          nextCatalog = normalizeCatalog(body?.catalog);
        } catch (error) {
          sendJson(response, error.statusCode || 400, { error: error.message });
          return;
        }
      }

      try {
        if (nextCatalog) {
          await store.replaceCatalog(nextCatalog);
        } else {
          await store.clearCatalog();
        }
      } catch (error) {
        console.error("Could not save site catalog.", error);
        sendJson(response, 500, { error: "Could not save site catalog." });
        return;
      }
      sendJson(response, 200, { saved: true });
      return;
    }

    if (pathname === "/api/admin/login" && request.method === "POST") {
      if (!isSameOrigin(request)) {
        sendJson(response, 403, { error: "Request origin was rejected." });
        return;
      }

      const attempts = getLoginAttempts(request);
      if (attempts.count >= maxLoginAttempts) {
        sendJson(response, 429, {
          error: "Too many sign-in attempts. Try again in 15 minutes.",
        });
        return;
      }

      let credentials;
      try {
        credentials = await readJsonBody(request);
      } catch (error) {
        sendJson(response, error.statusCode || 400, { error: error.message });
        return;
      }

      const username =
        typeof credentials?.username === "string" ? credentials.username : "";
      const password =
        typeof credentials?.password === "string" ? credentials.password : "";
      const suppliedHash = crypto.scryptSync(
        password.slice(0, 1024),
        passwordSalt,
        64,
      );
      const validCredentials =
        constantTimeEqual(username, adminUsername) &&
        crypto.timingSafeEqual(suppliedHash, passwordHash);
      if (!validCredentials) {
        attempts.count += 1;
        sendJson(response, 401, { error: "Username or password is incorrect." });
        return;
      }

      loginAttempts.delete(
        request.socket?.remoteAddress ||
          request.headers["x-forwarded-for"] ||
          "unknown",
      );
      const token = crypto.randomBytes(32).toString("base64url");
      const csrfToken = crypto.randomBytes(32).toString("base64url");
      sessions.set(token, {
        csrfToken,
        expiresAt: Date.now() + sessionLifetimeMs,
      });
      sendJson(
        response,
        200,
        { authenticated: true },
        { "Set-Cookie": sessionCookie(token) },
      );
      return;
    }

    if (
      pathname === "/api/admin/session" &&
      request.method === "GET"
    ) {
      const session = getSession(request);
      if (!session) {
        sendJson(response, 401, { error: "Sign-in required." });
        return;
      }
      sendJson(response, 200, {
        authenticated: true,
        csrfToken: session.csrfToken,
      });
      return;
    }

    if (
      pathname === "/api/admin/content" &&
      (request.method === "PUT" || request.method === "DELETE")
    ) {
      const session = getSession(request);
      if (!session) {
        sendJson(response, 401, { error: "Sign-in required." });
        return;
      }
      if (!isSameOrigin(request) || !hasValidCsrfToken(request, session)) {
        sendJson(response, 403, { error: "Request verification failed." });
        return;
      }

      let nextContent = {};
      if (request.method === "PUT") {
        try {
          const body = await readJsonBody(request);
          nextContent = normalizeContent(body?.content);
        } catch (error) {
          sendJson(response, error.statusCode || 400, { error: error.message });
          return;
        }
      }

      try {
        await store.setContent(nextContent);
      } catch (error) {
        console.error("Could not save site content.", error);
        sendJson(response, 500, { error: "Could not save site content." });
        return;
      }
      sendJson(response, 200, { saved: true });
      return;
    }

    if (pathname === "/api/admin/logout" && request.method === "POST") {
      const session = getSession(request);
      if (!session) {
        sendJson(response, 401, { error: "Sign-in required." });
        return;
      }
      if (!isSameOrigin(request) || !hasValidCsrfToken(request, session)) {
        sendJson(response, 403, { error: "Request verification failed." });
        return;
      }
      sessions.delete(session.token);
      sendJson(
        response,
        200,
        { loggedOut: true },
        { "Set-Cookie": sessionCookie("", 0) },
      );
      return;
    }

    sendJson(response, 404, { error: "API endpoint not found." });
  }

  function sendStaticFile(response, filePath) {
    fs.readFile(filePath)
      .then((file) => {
        response.writeHead(200, {
          "Cache-Control":
            filePath.endsWith("admin.html") ||
            filePath.endsWith("admin-login.html")
            ? "no-store"
            : "public, max-age=300",
          "Content-Type":
            mimeTypes[path.extname(filePath)] || "application/octet-stream",
        });
        response.end(file);
      })
      .catch((error) => {
        if (error.code === "ENOENT" || error.code === "EISDIR") {
          response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          response.end("Not found");
          return;
        }
        console.error(`Could not serve ${filePath}.`, error);
        response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Internal server error");
      });
  }

  const server = http.createServer((request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    response.setHeader("X-Frame-Options", "DENY");
    if (secureCookies) {
      response.setHeader("Strict-Transport-Security", "max-age=31536000");
    }
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' https://thumb.wikimedia.org https://upload.wikimedia.org data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    );

    let url;
    try {
      url = new URL(request.url, "http://localhost");
    } catch {
      response.writeHead(400);
      response.end("Bad request");
      return;
    }
    const pathname = url.pathname;

    if (pathname === "/api-docs" || pathname.startsWith("/api-docs/")) {
      response.setHeader(
        "Content-Security-Policy",
        docsContentSecurityPolicy,
      );
      docsApplication(request, response);
      return;
    }

    if (pathname.startsWith("/api/")) {
      void handleApi(request, response, pathname).catch((error) => {
        console.error("API request failed.", error);
        if (!response.headersSent) {
          sendJson(response, 500, { error: "Internal server error." });
        } else {
          response.destroy(error);
        }
      });
      return;
    }

    if (pathname === "/admin.html") {
      const session = getSession(request);
      sendStaticFile(
        response,
        path.join(rootDirectory, session ? "admin.html" : "admin-login.html"),
      );
      return;
    }

    if (pathname === "/admin-login.html") {
      sendStaticFile(response, path.join(rootDirectory, "admin-login.html"));
      return;
    }

    const relativePath = pathname === "/" ? "index.html" : pathname.slice(1);
    if (!staticFiles.has(relativePath)) {
      response.writeHead(404);
      response.end("Not found");
      return;
    }
    const filePath = path.resolve(rootDirectory, relativePath);
    if (
      filePath !== rootDirectory &&
      !filePath.startsWith(`${rootDirectory}${path.sep}`)
    ) {
      response.writeHead(403);
      response.end("Forbidden");
      return;
    }
    if (
      filePath.startsWith(`${path.join(rootDirectory, "data")}${path.sep}`) ||
      path.basename(filePath).startsWith(".")
    ) {
      response.writeHead(404);
      response.end("Not found");
      return;
    }
    sendStaticFile(response, filePath);
  });

  return {
    server,
  };
}

if (require.main === module) {
  async function startServer() {
    let pool;
    try {
      pool = createPool();
      const store = createContentStore(pool);
      const customerAuthStore = createCustomerAuthStore(pool);
      const { server } = createApplication({
        store,
        customerAuthStore,
        adminUsername: process.env.ADMIN_USERNAME,
        adminPassword: process.env.ADMIN_PASSWORD,
        secureCookies: process.env.NODE_ENV === "production",
        telegramBotToken: process.env.TELEGRAM_BOT_TOKEN,
        telegramChatId: process.env.TELEGRAM_CHAT_ID,
      });
      await initializeDatabase(pool);
      await assertJsonMigrationApplied(pool);
      await assertCustomerAuthMigrationApplied(pool);
      const port = Number(process.env.PORT || 3000);
      const host = "0.0.0.0";
      server.listen(port, host, () => {
        console.log(`TravelHorizon server listening on http://${host}:${port}`);
      });
    } catch (error) {
      console.error(error.message);
      await pool?.end();
      process.exitCode = 1;
    }
  }

  void startServer();
}

module.exports = { createApplication, normalizeCatalog, normalizeContent };
