// Firebase Admin SDK — initialised once from the service-account file on disk.
// Import { adminAuth } from "./firebaseAdmin.js" in backend routes that need
// to verify ID tokens or manage Firebase users.
//
// The path to the service-account JSON is read from the env variable
// FIREBASE_SERVICE_ACCOUNT_PATH (set in .env).  The file itself must NEVER be
// committed to git — secrets/ is in .gitignore.

import { readFileSync } from "node:fs";
import { resolve }      from "node:path";
import { fileURLToPath } from "node:url";
import { initializeApp, getApps, cert } from "firebase-admin/app";
import { getAuth }                      from "firebase-admin/auth";

const root = resolve(fileURLToPath(import.meta.url), "..", "..");

const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
if (!serviceAccountPath) {
  throw new Error(
    "FIREBASE_SERVICE_ACCOUNT_PATH is not set in .env. " +
    "Add: FIREBASE_SERVICE_ACCOUNT_PATH=./secrets/firebase-admin.json"
  );
}

const absolutePath = resolve(root, serviceAccountPath);
let serviceAccount;
try {
  serviceAccount = JSON.parse(readFileSync(absolutePath, "utf8"));
} catch (err) {
  throw new Error(
    `Could not read the Firebase service-account file at ${absolutePath}: ${err.message}`
  );
}

// Guard against accidentally initialising twice (e.g. during hot-reload in
// some dev setups).
if (!getApps().length) {
  initializeApp({
    credential: cert(serviceAccount),
  });
}

export const adminAuth = getAuth();
