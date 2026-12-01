// Firebase Admin SDK — initialised once from the service-account file on disk.
// Import { adminAuth } from "./firebaseAdmin.js" in backend routes that need
// to verify ID tokens or manage Firebase users.
//
// Load credentials from FIREBASE_SERVICE_ACCOUNT_JSON or a private file named
// by FIREBASE_SERVICE_ACCOUNT_PATH. Never commit service-account credentials.

import { readFileSync } from "node:fs";
import { resolve }      from "node:path";
import { fileURLToPath } from "node:url";
import { initializeApp, getApps, cert } from "firebase-admin/app";
import { getAuth }                      from "firebase-admin/auth";

const root = resolve(fileURLToPath(import.meta.url), "..", "..");

const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
if (!serviceAccountJson && !serviceAccountPath) {
  throw new Error(
    "Set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT_PATH. " +
    "For local development, use FIREBASE_SERVICE_ACCOUNT_PATH=./secrets/firebase-admin.json."
  );
}

let serviceAccount;
try {
  const contents = serviceAccountJson || readFileSync(resolve(root, serviceAccountPath), "utf8");
  serviceAccount = JSON.parse(contents);
} catch (err) {
  const source = serviceAccountJson ? "FIREBASE_SERVICE_ACCOUNT_JSON" : `file at ${resolve(root, serviceAccountPath)}`;
  throw new Error(`Could not read Firebase service-account ${source}: ${err.message}`, { cause: err });
}

// Guard against accidentally initialising twice (e.g. during hot-reload in
// some dev setups).
if (!getApps().length) {
  initializeApp({
    credential: cert(serviceAccount),
  });
}

export const adminAuth = getAuth();
