/** `pnpm migrate`: brings the database at DATABASE_URL up to date. The server does the same when it starts. */
import { createDb, migrate } from "./db.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const db = createDb(url, { max: 1 });
const added = await migrate(db);
console.log(added.length ? `applied ${added.join(", ")}` : "nothing to do");
await db.end();
