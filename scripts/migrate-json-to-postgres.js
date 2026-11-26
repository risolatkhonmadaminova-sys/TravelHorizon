if (process.env.NODE_ENV !== "production") {
  require("dotenv").config();
}

const path = require("node:path");
const {
  createPool,
  initializeDatabase,
  migrateCustomerAuth,
  migrateJsonSeeds,
} = require("../database");
const { normalizeCatalog, normalizeContent } = require("../server");

async function main() {
  let pool;
  try {
    pool = createPool();
    await initializeDatabase(pool);
    const result = await migrateJsonSeeds(pool, {
      contentFile: path.join(__dirname, "..", "data", "content.json"),
      catalogFile: path.join(__dirname, "..", "data", "catalog.json"),
      normalizeContent,
      normalizeCatalog,
    });
    const customerAuthMigration = await migrateCustomerAuth(pool);
    console.log(
      result.applied
        ? "JSON seed data imported into PostgreSQL."
        : "JSON seed migration was already applied; database content was left unchanged.",
    );
    console.log(
      customerAuthMigration.applied
        ? "Customer authentication tables were created."
        : "Customer authentication migration was already applied.",
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}

void main();
