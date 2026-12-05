import { defineConfig } from "drizzle-kit";
import path from "path";

/**
 * Schema push against the compiled schema (dist/), not the TypeScript sources.
 *
 * drizzle-kit loads drizzle.config.ts's TypeScript schema through its own
 * bundler, which cannot resolve the `.js` specifiers the sources use for
 * sibling modules ("Cannot find module './users.js'"). Building the library
 * first and pointing at dist/ is the same schema without that step. CI uses
 * this config; the source-based `push` script is unchanged.
 */
if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL, ensure the database is provisioned");
}

export default defineConfig({
  schema: path.join(__dirname, "./dist/schema/index.js"),
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
