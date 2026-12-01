/**
 * One-time backend script: Provision existing MySQL users in Firebase Auth.
 *
 * For every MySQL user that has a non-empty email and NO firebase_uid:
 *   - Checks if a user already exists in Firebase Auth with that email:
 *       • If yes, retrieves their existing Firebase UID.
 *       • If no, creates a new Firebase Auth user with a secure random password
 *         (randomly generated in memory and never logged or exposed).
 *   - Updates the MySQL `users` table with the `firebase_uid`.
 *   - Does NOT output any secrets or passwords to the console.
 *
 * After running, each user can use "Forgot Password" to receive an official
 * Firebase password reset email and set their own chosen password.
 */

import "dotenv/config";
import crypto from "node:crypto";
import mysql from "mysql2/promise";
import { adminAuth } from "../server/firebaseAdmin.js";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set in .env");
  process.exit(1);
}

const dbUrl = new URL(process.env.DATABASE_URL);
const pool = mysql.createPool({
  host: dbUrl.hostname,
  port: Number(dbUrl.port || 3306),
  user: decodeURIComponent(dbUrl.username),
  password: decodeURIComponent(dbUrl.password),
  database: decodeURIComponent(dbUrl.pathname.replace(/^\//, "")),
  multipleStatements: false,
});

async function provision() {
  const conn = await pool.getConnection();
  try {
    // Select users with email and no firebase_uid
    const [users] = await conn.execute(
      `SELECT id, entity_id, username, display_name, role, normalized_email, firebase_uid
         FROM users
        WHERE normalized_email IS NOT NULL
          AND normalized_email <> ''
          AND (firebase_uid IS NULL OR firebase_uid = '')
        ORDER BY role, entity_id`
    );

    if (users.length === 0) {
      console.info("All users with emails already have a firebase_uid linked. Nothing to provision.");
      return;
    }

    console.info(`Found ${users.length} user(s) to provision in Firebase Authentication...`);

    let provisionedCount = 0;
    let alreadyExistedCount = 0;

    for (const u of users) {
      const email = u.normalized_email;
      let firebaseUid = null;

      // 1. Check if user already exists in Firebase
      try {
        const existingRecord = await adminAuth.getUserByEmail(email);
        firebaseUid = existingRecord.uid;
        alreadyExistedCount++;
        console.info(`· Found existing Firebase account for ${u.username} (${email}) [UID: ${firebaseUid}]`);
      } catch (err) {
        if (err.code === "auth/user-not-found") {
          // 2. Create new Firebase user with random secure unguessable password
          // 32 random bytes as base64url plus symbols ensures strong entropy (>200 bits)
          const randomPassword = crypto.randomBytes(32).toString("base64url") + "!A9";
          const newRecord = await adminAuth.createUser({
            email,
            emailVerified: false,
            password: randomPassword,
            displayName: u.display_name,
            disabled: false,
          });
          firebaseUid = newRecord.uid;
          provisionedCount++;
          console.info(`✓ Created new Firebase account for ${u.username} (${email}) [UID: ${firebaseUid}]`);
        } else {
          console.error(`✕ Error looking up/creating ${email} in Firebase:`, err.message);
          throw err;
        }
      }

      // 3. Link firebase_uid in MySQL
      if (firebaseUid) {
        await conn.execute("UPDATE users SET firebase_uid = ? WHERE id = ?", [firebaseUid, u.id]);
      }
    }

    console.info(`\nProvisioning complete:`);
    console.info(`- Newly created in Firebase: ${provisionedCount}`);
    console.info(`- Already existed in Firebase & linked: ${alreadyExistedCount}`);
    console.info(`- Total users updated in MySQL: ${provisionedCount + alreadyExistedCount}`);

    // Print current state of MySQL users
    const [finalRows] = await conn.execute(
      `SELECT entity_id, role, username, normalized_email, firebase_uid, is_active FROM users ORDER BY role, entity_id`
    );
    console.info("\nUpdated MySQL users:");
    console.table(finalRows);
  } finally {
    conn.release();
    await pool.end();
  }
}

provision().catch(err => {
  console.error("Provisioning failed:", err.message);
  process.exit(1);
});
