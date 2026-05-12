import { Database } from "bun:sqlite";
import { createTables } from "../db/db";
import { createBiodiversityTables } from "../db/biodiversity";
import { createAuthTables } from "../db/auth";

const database = __dirname + '/../db.sqlite';

const db = new Database(database, { create: true });

createTables(db);
createBiodiversityTables(db);
createAuthTables(db);

// Drop the leftover session table from the earlier Bearer-token iteration.
// The prototype now uses a signed cookie instead of server-side sessions.
db.run("DROP TABLE IF EXISTS sessions");

console.log("Database setup complete.");

db.close();
