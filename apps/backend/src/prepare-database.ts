import "reflect-metadata";
import dotenv from "dotenv";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseService } from "./database.service";

const env = [".", "..", "../.."].map((dir) => resolve(process.cwd(), dir, ".env")).find(existsSync);
if (env) dotenv.config({ path: env });
const database = new DatabaseService();
void database.preparePostgresSchema()
  .then(() => console.log("Database schema prepared. You can now start the application."))
  .catch((error: unknown) => { console.error(error instanceof Error ? error.message : "Schema preparation failed"); process.exitCode = 1; })
  .finally(() => database.onApplicationShutdown());
