/**
 * Prototype auth: a `users` table with hashed passwords.
 *
 * This is intentionally thin — the server stores the signed username in a
 * cookie rather than tracking sessions in the database, because the app is a
 * prototype and we don't want the extra surface area. Replace with a proper
 * session store before shipping.
 */
import { Database } from "bun:sqlite";

export type UserRole = "contributor" | "admin";

export type PublicUser = {
    username: string;
    role: UserRole;
};

export class AuthError extends Error {
    constructor(
        public code: "conflict" | "invalid" | "invalid_credentials",
        message: string
    ) {
        super(message);
    }
}

export function createAuthTables(db: Database) {
    db.run(`
        CREATE TABLE IF NOT EXISTS users (
            username      TEXT PRIMARY KEY,
            password_hash TEXT NOT NULL,
            created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
    `);
}

function validateUsername(username: string) {
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
        throw new AuthError(
            "invalid",
            "Username must be 3–32 chars of letters, digits, '.', '_', or '-'"
        );
    }
}

function validatePassword(password: string) {
    if (typeof password !== "string" || password.length < 8) {
        throw new AuthError("invalid", "Password must be at least 8 characters");
    }
}

export async function registerUser(
    db: Database,
    username: string,
    password: string
): Promise<PublicUser> {
    validateUsername(username);
    validatePassword(password);

    const existing = db
        .query<{ username: string }, { $u: string }>(
            `SELECT username FROM users WHERE username = $u`
        )
        .get({ $u: username });
    if (existing) throw new AuthError("conflict", "Username already taken");

    const hash = await Bun.password.hash(password);
    db.prepare(`INSERT INTO users (username, password_hash) VALUES ($u, $h)`).run({
        $u: username,
        $h: hash,
    });
    return { username, role: "contributor" };
}

export async function verifyLogin(
    db: Database,
    username: string,
    password: string
): Promise<boolean> {
    const row = db
        .query<{ password_hash: string }, { $u: string }>(
            `SELECT password_hash FROM users WHERE username = $u`
        )
        .get({ $u: username });
    if (!row) return false;
    return await Bun.password.verify(password, row.password_hash);
}

export function userExists(db: Database, username: string): boolean {
    return (
        db
            .query<{ username: string }, { $u: string }>(
                `SELECT username FROM users WHERE username = $u`
            )
            .get({ $u: username }) !== null
    );
}
