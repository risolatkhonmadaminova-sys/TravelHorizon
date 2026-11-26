const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
const { after, test } = require("node:test");
const {
  assertJsonMigrationApplied,
  createContentStore,
  createCustomerAuthStore,
  createPool,
  initializeDatabase,
  migrateCustomerAuth,
  migrateJsonSeeds,
} = require("../database");
const { normalizeCatalog, normalizeContent } = require("../server");
const seedCatalog = require("../data/catalog.json");
const seedContent = require("../data/content.json");

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const pools = [];

after(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
});

test("requires a PostgreSQL connection URL", () => {
  assert.throws(() => createPool(""), /DATABASE_URL must be configured/);
});

test(
  "initializes PostgreSQL, imports JSON once, and persists API CRUD",
  { skip: !testDatabaseUrl },
  async () => {
    const schema = `travelhorizon_test_${process.pid}_${randomBytes(4).toString("hex")}`;
    const setupPool = createPool(testDatabaseUrl);
    pools.push(setupPool);
    await setupPool.query(`CREATE SCHEMA ${schema}`);

    const scopedUrl = new URL(testDatabaseUrl);
    scopedUrl.searchParams.set("options", `-c search_path=${schema}`);
    const pool = createPool(scopedUrl.toString());
    pools.push(pool);
    let server;

    try {
      await initializeDatabase(pool);
      await initializeDatabase(pool);
      await assert.rejects(
        assertJsonMigrationApplied(pool),
        /JSON seed migration has not been applied/,
      );
      const migrationOptions = {
        contentFile: require.resolve("../data/content.json"),
        catalogFile: require.resolve("../data/catalog.json"),
        normalizeContent,
        normalizeCatalog,
      };
      assert.deepEqual(await migrateJsonSeeds(pool, migrationOptions), {
        applied: true,
      });
      await assertJsonMigrationApplied(pool);

      const store = createContentStore(pool);
      assert.deepEqual(await store.getContent(), normalizeContent(seedContent));
      assert.deepEqual(await store.getCatalog(), normalizeCatalog(seedCatalog));
      assert.deepEqual(await migrateJsonSeeds(pool, migrationOptions), {
        applied: false,
      });
      assert.deepEqual(await migrateCustomerAuth(pool), { applied: true });
      assert.deepEqual(await migrateCustomerAuth(pool), { applied: false });

      const customerTables = await pool.query(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = $1
           AND table_name IN ('users', 'customer_sessions')
         ORDER BY table_name`,
        [schema],
      );
      assert.deepEqual(
        customerTables.rows.map((row) => row.table_name),
        ["customer_sessions", "users"],
      );

      const user = await pool.query(
        `INSERT INTO users (name, email, password_hash, password_salt)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        ["Test Customer", "customer@example.com", "password-hash", "salt"],
      );
      await assert.rejects(
        pool.query(
          `INSERT INTO users (name, email, password_hash, password_salt)
           VALUES ($1, $2, $3, $4)`,
          ["Duplicate Customer", "customer@example.com", "password-hash", "salt"],
        ),
        { code: "23505" },
      );
      await assert.rejects(
        pool.query(
          `INSERT INTO users (name, email, password_hash, password_salt)
           VALUES ($1, $2, $3, $4)`,
          ["Uppercase Email", "CUSTOMER@example.com", "password-hash", "salt"],
        ),
        { code: "23514" },
      );
      await assert.rejects(
        pool.query(
          `INSERT INTO customer_sessions (user_id, token_hash, expires_at)
           VALUES ($1, $2, NOW() + INTERVAL '1 day')`,
          ["00000000-0000-0000-0000-000000000000", "missing-user-token-hash"],
        ),
        { code: "23503" },
      );
      await pool.query(
        `INSERT INTO customer_sessions (user_id, token_hash, expires_at)
         VALUES ($1, $2, NOW() + INTERVAL '1 day')`,
        [user.rows[0].id, "customer-session-token-hash"],
      );
      const sessionIndexes = await pool.query(
        `SELECT indexname
         FROM pg_indexes
         WHERE schemaname = $1
           AND tablename = 'customer_sessions'
           AND indexname IN (
             'customer_sessions_user_id_idx',
             'customer_sessions_expires_at_idx'
           )
         ORDER BY indexname`,
        [schema],
      );
      assert.deepEqual(
        sessionIndexes.rows.map((row) => row.indexname),
        ["customer_sessions_expires_at_idx", "customer_sessions_user_id_idx"],
      );
      await pool.query("DELETE FROM users WHERE id = $1", [user.rows[0].id]);
      const remainingSessions = await pool.query(
        "SELECT COUNT(*)::integer AS count FROM customer_sessions",
      );
      assert.equal(remainingSessions.rows[0].count, 0);

      const customerAuthStore = createCustomerAuthStore(pool);
      const persistentCustomer = await customerAuthStore.registerUser({
        name: "Persistent Customer",
        email: "persistent@example.com",
        passwordHash: "a".repeat(128),
        passwordSalt: "a".repeat(22),
        tokenHash: "b".repeat(64),
        expiresAt: new Date(Date.now() + 60_000),
      });
      assert.match(
        persistentCustomer.id,
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      assert.equal(persistentCustomer.name, "Persistent Customer");
      assert.equal(persistentCustomer.email, "persistent@example.com");
      const sessionFromNewStore = await createCustomerAuthStore(
        pool,
      ).findActiveSession("b".repeat(64));
      assert.equal(sessionFromNewStore.id, persistentCustomer.id);
      assert.match(
        sessionFromNewStore.session_id,
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      assert.equal(sessionFromNewStore.name, "Persistent Customer");
      assert.equal(sessionFromNewStore.email, "persistent@example.com");
      assert.equal(
        await createCustomerAuthStore(pool).revokeSession("b".repeat(64)),
        true,
      );
      assert.equal(
        await customerAuthStore.findActiveSession("b".repeat(64)),
        undefined,
      );

      const itemCount = await pool.query(
        "SELECT COUNT(*)::integer AS count FROM catalog_items",
      );
      assert.equal(itemCount.rows[0].count, 12);

      const application = require("../server").createApplication({
        store,
        customerAuthStore,
        adminUsername: "test-admin",
        adminPassword: "a-long-test-password",
        telegramBotToken: "",
        telegramChatId: "",
      });
      server = application.server;
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const origin = `http://127.0.0.1:${server.address().port}`;

      const customerCsrfResponse = await fetch(
        `${origin}/api/customer/csrf`,
      );
      const customerCsrf = await customerCsrfResponse.json();
      const customerRegistration = await fetch(
        `${origin}/api/customer/register`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: `travelhorizon_customer_csrf=${customerCsrf.csrfToken}`,
            "X-CSRF-Token": customerCsrf.csrfToken,
          },
          body: JSON.stringify({
            name: "API Integration Customer",
            email: "api-integration@example.com",
            password: "integration customer password",
          }),
        },
      );
      assert.equal(customerRegistration.status, 201);
      const customerRegistrationResult = await customerRegistration.json();
      const customerCookieHeader =
        customerRegistration.headers.get("set-cookie");
      const customerSessionToken = customerCookieHeader.match(
        /travelhorizon_customer=([^;,]*)/,
      )[1];
      const customerSessionCookie =
        `travelhorizon_customer=${customerSessionToken}`;
      const savedSession = await pool.query(
        "SELECT token_hash FROM customer_sessions WHERE user_id = $1",
        [customerRegistrationResult.customer.id],
      );
      assert.equal(
        savedSession.rows[0].token_hash,
        createHash("sha256").update(customerSessionToken).digest("hex"),
      );

      const secondApplication = require("../server").createApplication({
        store,
        customerAuthStore,
        adminUsername: "test-admin",
        adminPassword: "a-long-test-password",
        telegramBotToken: "",
        telegramChatId: "",
      });
      const secondServer = secondApplication.server;
      await new Promise((resolve) =>
        secondServer.listen(0, "127.0.0.1", resolve),
      );
      try {
        const secondOrigin = `http://127.0.0.1:${secondServer.address().port}`;
        const persistentProfile = await fetch(
          `${secondOrigin}/api/customer/me`,
          { headers: { Cookie: customerSessionCookie } },
        );
        assert.equal(persistentProfile.status, 200);
        assert.deepEqual((await persistentProfile.json()).customer, {
          id: customerRegistrationResult.customer.id,
          name: "API Integration Customer",
          email: "api-integration@example.com",
        });
      } finally {
        await new Promise((resolve, reject) =>
          secondServer.close((error) =>
            error ? reject(error) : resolve(),
          ),
        );
      }

      const customerLogout = await fetch(`${origin}/api/customer/logout`, {
        method: "POST",
        headers: {
          Cookie:
            `${customerSessionCookie}; ` +
            `travelhorizon_customer_csrf=${customerRegistrationResult.csrfToken}`,
          Origin: origin,
          "X-CSRF-Token": customerRegistrationResult.csrfToken,
        },
      });
      assert.equal(customerLogout.status, 200);
      const revokedProfile = await fetch(`${origin}/api/customer/me`, {
        headers: { Cookie: customerSessionCookie },
      });
      assert.equal(revokedProfile.status, 401);

      const publicContent = await fetch(`${origin}/api/content`);
      assert.equal(publicContent.status, 200);
      assert.deepEqual(await publicContent.json(), normalizeContent(seedContent));
      const publicCatalog = await fetch(`${origin}/api/catalog`);
      assert.equal(publicCatalog.status, 200);
      assert.deepEqual(
        (await publicCatalog.json()).catalog,
        normalizeCatalog(seedCatalog),
      );

      const login = await fetch(`${origin}/api/admin/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
        },
        body: JSON.stringify({
          username: "test-admin",
          password: "a-long-test-password",
        }),
      });
      assert.equal(login.status, 200);
      const cookie = login.headers.get("set-cookie").split(";")[0];
      const session = await fetch(`${origin}/api/admin/session`, {
        headers: { Cookie: cookie },
      });
      const { csrfToken } = await session.json();
      const adminHeaders = {
        "Content-Type": "application/json",
        Cookie: cookie,
        Origin: origin,
        "X-CSRF-Token": csrfToken,
      };

      const contentOverride = { en: { "trip.ala.price": "from $999" } };
      const savedContent = await fetch(`${origin}/api/admin/content`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ content: contentOverride }),
      });
      assert.equal(savedContent.status, 200);
      assert.deepEqual(
        await (await fetch(`${origin}/api/content`)).json(),
        contentOverride,
      );

      const editedCatalog = normalizeCatalog(seedCatalog);
      const addedTour = structuredClone(editedCatalog.tours[0]);
      addedTour.id = "database-test-tour";
      editedCatalog.tours.push(addedTour);
      editedCatalog.tours[0].fields.en.price = "from $999";
      const savedCatalog = await fetch(`${origin}/api/admin/catalog`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ catalog: editedCatalog }),
      });
      assert.equal(savedCatalog.status, 200);
      let actualCatalog = (await (
        await fetch(`${origin}/api/catalog`)
      ).json()).catalog;
      assert.equal(actualCatalog.tours.length, 7);
      assert.equal(actualCatalog.tours[0].fields.en.price, "from $999");
      assert.equal(actualCatalog.tours[6].id, "database-test-tour");

      editedCatalog.tours = editedCatalog.tours.filter(
        (entry) => entry.id !== "database-test-tour",
      );
      const deletedTour = await fetch(`${origin}/api/admin/catalog`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ catalog: editedCatalog }),
      });
      assert.equal(deletedTour.status, 200);
      actualCatalog = (await (
        await fetch(`${origin}/api/catalog`)
      ).json()).catalog;
      assert.equal(actualCatalog.tours.length, 6);
      assert.equal(
        actualCatalog.tours.some((entry) => entry.id === "database-test-tour"),
        false,
      );

      const reset = await fetch(`${origin}/api/admin/content`, {
        method: "DELETE",
        headers: adminHeaders,
      });
      assert.equal(reset.status, 200);
      assert.deepEqual(await store.getContent(), {});

      const cleared = await fetch(`${origin}/api/admin/catalog`, {
        method: "DELETE",
        headers: adminHeaders,
      });
      assert.equal(cleared.status, 200);
      assert.equal(await store.getCatalog(), null);
      assert.deepEqual(await migrateJsonSeeds(pool, migrationOptions), {
        applied: false,
      });
      assert.equal(await store.getCatalog(), null);
    } finally {
      if (server?.listening) {
        await new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
      await pool.end();
      pools.splice(pools.indexOf(pool), 1);
      await setupPool.query(`DROP SCHEMA ${schema} CASCADE`);
      await setupPool.end();
      pools.splice(pools.indexOf(setupPool), 1);
    }
  },
);
