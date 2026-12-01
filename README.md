# Pathway Excellence

Teacher Performance Evaluation & Analytics System.

## Architecture & Authentication Overview

Authentication in Pathway Excellence is a hybrid system combining **Firebase Authentication** with a **Node/Express API**, **HTTP-only session cookies**, and **MySQL 8**:

1. **Email / Password Sign-In**:
   - The user inputs their registered email and password in the frontend.
   - The Firebase client SDK (`signInWithEmailAndPassword`) authenticates the user against Firebase Auth.
   - The browser receives a signed Firebase ID token and sends it to `POST /api/auth/firebase-login`.
2. **Backend Token Verification & Role Linking**:
   - The backend verifies the token cryptographically via the Firebase Admin SDK.
   - The user's email is matched against the MySQL `users` table. If the email was never created by the Principal in Pathway Excellence, access is rejected (403).
   - On first login, the user's `firebase_uid` is safely saved and linked in MySQL.
   - The server issues an HTTP-only, SameSite cookie session (`pathway_session`) backed by MySQL `web_sessions`.
3. **Password Resets via Real Inboxes**:
   - The "Forgot Password" screen calls Firebase's `sendPasswordResetEmail(auth, email)`.
   - Firebase dispatches an official password-reset link directly to the recipient's real inbox (Gmail, CMRIT, etc.) without requiring a custom domain.
   - The user sets their password on Firebase's secure reset page, then signs in to Pathway Excellence.
4. **Principal Staff Workflow**:
   - When the Principal adds or edits a Coordinator or Teacher with an email, the backend ensures the Firebase user exists via Admin SDK.
   - The frontend automatically calls `sendPasswordResetEmail`, inviting the staff member to set their own password.

---

## Required Environment Variables (`.env`)

Only variable names are listed below; never commit real credentials or keys to version control:

```ini
# Frontend / Vite Configuration
VITE_USE_BACKEND=
VITE_API_BASE_URL=
VITE_PASSWORD_RESET_API_BASE_URL=

# Firebase Client Web Configuration (Vite)
VITE_FIREBASE_API_KEY=
VITE_FIREBASE_AUTH_DOMAIN=
VITE_FIREBASE_PROJECT_ID=
VITE_FIREBASE_STORAGE_BUCKET=
VITE_FIREBASE_MESSAGING_SENDER_ID=
VITE_FIREBASE_APP_ID=

# Firebase Admin Configuration (Server-Only)
FIREBASE_SERVICE_ACCOUNT_PATH=

# MySQL Database & Server Port
DATABASE_URL=
API_PORT=
AUTO_CREATE_TABLES=

# Session Security (Minimum 32 random characters)
SESSION_SECRET=

# Bootstrap Principal Credentials
INITIAL_PRINCIPAL_USERNAME=
INITIAL_PRINCIPAL_NAME=
INITIAL_PRINCIPAL_EMAIL=

# Development Safety Flags (Must be false in production)
DEV_SHOW_OTP=
```

---

## Adding Authorized Domains in Firebase Console

When you deploy your application to a hosting provider (Render, Vercel, Netlify, Railway, VPS, etc.):

1. Go to the [Firebase Console](https://console.firebase.google.com/).
2. Select your project: **pathway-excellence**.
3. In the left navigation, click **Build** → **Authentication**.
4. Click on the **Settings** tab.
5. In the **Authorized domains** card, click **Add domain**.
6. Enter the domain of your hosted frontend (for example: `pathway-excellence.vercel.app` or `school.yourdomain.org`).
7. Save. This allows your hosted site to use Firebase Authentication without CORS or domain restrictions.

---

## Production Deployment Checklist

Before going live:

1. **Hosting & Network**:
   - Host the Express API and MySQL database on a managed cloud provider (e.g. Railway, Render, DigitalOcean, AWS RDS, GCP Cloud SQL).
   - Ensure the frontend is served strictly over HTTPS.
2. **Production Secrets & Safety Checks**:
   - Store secrets (`DATABASE_URL`, `SESSION_SECRET`, Firebase service-account JSON) in secure environment secret stores (e.g., Doppler, AWS Secrets Manager, or your host's encrypted environment variables).
   - Ensure `NODE_ENV=production` is set; the backend will automatically refuse to start if development flags like `DEV_SHOW_OTP=true` remain active.
3. **Database Backups**:
   - Configure automated daily backups for your MySQL database.
4. **Firebase Email Template Customization**:
   - In Firebase Console → **Authentication** → **Templates** → **Password reset**, you can customize the email subject line, display sender name ("Pathway Excellence"), and reply-to address.
5. **Database Normalization Roadmap**:
   - In this release, school state (classes, assessments, syllabus records) is preserved in MySQL's `app_state` JSON document. When scaling, migrate `app_state` into normalized relational tables (`teachers`, `classes`, `evaluations`, `attendance_logs`).
