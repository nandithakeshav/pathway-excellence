import "dotenv/config";
import mysql from "mysql2/promise";

const databaseUrl = new URL(process.env.DATABASE_URL);
const pool = mysql.createPool({
  host: databaseUrl.hostname,
  port: Number(databaseUrl.port || 3306),
  user: decodeURIComponent(databaseUrl.username),
  password: decodeURIComponent(databaseUrl.password),
  database: decodeURIComponent(databaseUrl.pathname.replace(/^\//, "")),
});

const [appStateRows] = await pool.query('SELECT payload FROM app_state WHERE state_id=1 LIMIT 1');
const raw = appStateRows[0].payload;
const state = typeof raw === 'string' ? JSON.parse(raw) : raw;

console.log('Principal in app_state:', JSON.stringify({ name: state.principal.name, username: state.principal.username, email: state.principal.email }));
pool.end();
