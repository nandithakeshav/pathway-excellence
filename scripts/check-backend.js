import "dotenv/config";

const apiPort = Number(process.env.API_PORT || 3001);
const origin = `http://127.0.0.1:${apiPort}`;
const health = await fetch(`${origin}/api/health`);
if (!health.ok) throw new Error(`Health check returned HTTP ${health.status}. Start the server and verify MySQL.`);
const status = await health.json();
if (!status.success || status.database !== "connected") throw new Error("The API responded, but MySQL is not connected.");
const protectedState = await fetch(`${origin}/api/state`);
if (protectedState.status !== 401) throw new Error(`Expected unauthenticated state access to return 401, got ${protectedState.status}.`);
console.info("Backend smoke check passed: MySQL is connected and school data requires a session.");
