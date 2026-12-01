/**
 * Safe, idempotent migration: adds firebase_uid to the users table.
 *
 * Run once:  node ./scripts/migrate-add-firebase-uid.js
 *
 * What it does:
 *   1. Adds firebase_uid VARCHAR(128) NULL UNIQUE to users (IF NOT EXISTS).
 *   2. Ensures normalized_email is NOT NULL where email exists (defensive
 *      normalisation — fills any rows that somehow have email but no
 *      normalized_email, so the UNIQUE lookup in the login route is reliable).
 *   3. Reports exactly what changed.
 *
 * Safe to run on a live database: ALTER TABLE ... ADD COLUMN IF NOT EXISTS
 * is a no-op when the column already exists, so running this twice is fine.
 */

import "dotenv/config";
import mysql from "mysql2/promise";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set in .env");
  process.exit(1);
}

const url   = new URL(process.env.DATABASE_URL);
const pool  = mysql.createPool({
  host:     url.hostname,
  port:     Number(url.port || 3306),
  user:     decodeURIComponent(url.username),
  password: decodeURIComponent(url.password),
  database: decodeURIComponent(url.pathname.replace(/^\//, "")),
  multipleStatements: false,
});

async function main() {
  const conn = await pool.getConnection();
  try {
    // ── 1. Add firebase_uid column if it does not already exist ──────────────
    const [cols] = await conn.execute(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME   = 'users'
         AND COLUMN_NAME  = 'firebase_uid'`
    );

    if (cols.length === 0) {
      await conn.execute(
        `ALTER TABLE users
           ADD COLUMN firebase_uid VARCHAR(128) NULL AFTER normalized_email,
           ADD UNIQUE KEY users_firebase_uid_unique (firebase_uid)`
      );
      console.info("✓ Added firebase_uid column (VARCHAR 128, NULL, UNIQUE) to users.");
    } else {
      console.info("· firebase_uid column already exists — skipping ADD COLUMN.");
    }

    // ── 2. Defensive: fill normalized_email where it is missing ──────────────
    const [fixed] = await conn.execute(
      `UPDATE users
          SET normalized_email = LOWER(TRIM(email))
        WHERE email IS NOT NULL
          AND email <> ''
          AND (normalized_email IS NULL OR normalized_email = '')`
    );
    if (fixed.affectedRows > 0) {
      console.info(`✓ Normalised email for ${fixed.affectedRows} row(s) that had email but no normalized_email.`);
    } else {
      console.info("· All existing emails already have a normalized_email — nothing to fix.");
    }

    // ── 3. Show current users so you can verify ───────────────────────────────
    const [users] = await conn.execute(
      `SELECT entity_id, role, username, normalized_email, firebase_uid, is_active FROM users ORDER BY role, entity_id`
    );
    console.info("\nCurrent users table:");
    console.table(users);

    console.info("\nMigration complete. No data was deleted or modified beyond the two steps above.");
  } finally {
    conn.release();
    await pool.end();
  }
}

main().catch(err => {
  console.error("Migration failed:", err.message);
  process.exit(1);
});
