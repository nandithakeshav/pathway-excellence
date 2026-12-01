import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const databaseUrl = process.env.DATABASE_URL;
const username = (process.env.INITIAL_PRINCIPAL_USERNAME || "").trim();
const name = (process.env.INITIAL_PRINCIPAL_NAME || "").trim();
const email = (process.env.INITIAL_PRINCIPAL_EMAIL || "").trim();
if (!databaseUrl) throw new Error("Set DATABASE_URL in .env first.");
if (!username || !name || !email) throw new Error("Set INITIAL_PRINCIPAL_USERNAME, INITIAL_PRINCIPAL_NAME, and INITIAL_PRINCIPAL_EMAIL in .env first.");

const parsedDatabaseUrl = new URL(databaseUrl);
const pool = mysql.createPool({
  host: parsedDatabaseUrl.hostname,
  port: Number(parsedDatabaseUrl.port || 3306),
  user: decodeURIComponent(parsedDatabaseUrl.username),
  password: decodeURIComponent(parsedDatabaseUrl.password),
  database: decodeURIComponent(parsedDatabaseUrl.pathname.replace(/^\//, "")),
});
const uid = () => crypto.randomUUID();
const initialState = {
  principal: { username, name, email },
  coordinators: [
    { id: "co-pallavi-mitra", username: "pallavi.mitra", name: "Pallavi Mitra", email: "", active: true, deleted: false, deletedDate: null, classTypes: [] },
    { id: "co-sindhoori-selvaraj", username: "sindhoori.selvaraj", name: "Sindhoori Selvaraj", email: "", active: true, deleted: false, deletedDate: null, classTypes: [] },
  ],
  teachers: [],
  assessmentCriteria: {
    academic: ["Tests conducted", "Assignments evaluated", "Corrections completed", "Marks submitted on time", "Records updated"],
    activity: ["Sessions conducted as scheduled", "Materials & equipment prepared", "Student participation tracked", "Records updated"],
  },
  assessmentCriteriaByMonth: {},
  disciplineCriteria: ["Classroom Discipline", "Classroom Management", "Student Engagement", "Handling Disruptions", "Classroom Neatness"],
  monthly: {}, clubLog: [], leaderboard: {}, reward: {}, auditLog: [], holidays: [],
  demoTeachersCleared: true, loginCredentialsMigrated: true,
};

async function main() {
  const sql = await fs.readFile(path.join(root, "server", "schema.sql"), "utf8");
  for (const statement of sql.split(";").map(s => s.trim()).filter(Boolean)) await pool.query(statement);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [existing] = await connection.execute("SELECT id FROM users WHERE role='principal' AND entity_id='principal' LIMIT 1");
    const principalId = existing[0]?.id || uid();
    await connection.execute(
      `INSERT INTO users (id, entity_id, username, email, normalized_email, display_name, role, is_active)
       VALUES (?, 'principal', ?, ?, ?, ?, 'principal', TRUE)
       ON DUPLICATE KEY UPDATE username=VALUES(username), email=VALUES(email), normalized_email=VALUES(normalized_email), display_name=VALUES(display_name), is_active=TRUE`,
      [principalId, username, email, email.toLowerCase(), name],
    );
    await connection.execute("INSERT IGNORE INTO app_state (state_id, payload) VALUES (1, ?)", [JSON.stringify(initialState)]);
    await connection.commit();
    console.info(`Database initialized. First Principal: ${username} (${email}). Use Forgot Password to set the first password.`);
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
    await pool.end();
  }
}

main().catch(error => { console.error("Database bootstrap failed:", error.message); process.exit(1); });
