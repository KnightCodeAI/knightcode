// Prisma CLI configuration: where the schema and migrations are, and which login migrations run as.
import { defineConfig } from "prisma/config";

export default defineConfig({
	schema: "prisma/schema.prisma",
	migrations: { path: "prisma/migrations" },
	// Migrations run as the owner role; DATABASE_URL is the services' runtime login. `prisma generate` needs no URL.
	datasource: { url: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL ?? "" },
});
