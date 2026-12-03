# Local backend setup and security notes

## MySQL Workbench: create the app database

Open MySQL Workbench and connect to the local MySQL Server with the root password chosen when MySQL was installed. In a new SQL tab, run this script. Replace `CHOOSE_A_LONG_LOCAL_PASSWORD` with a strong unique value, then use the same value in your private `.env` file.

```sql
CREATE DATABASE pathway_excellence
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

CREATE USER 'pathway_app'@'localhost'
  IDENTIFIED BY 'CHOOSE_A_LONG_LOCAL_PASSWORD';

GRANT ALL PRIVILEGES ON pathway_excellence.* TO 'pathway_app'@'localhost';
FLUSH PRIVILEGES;
```

The app user needs table creation privileges because `npm run db:init` applies the checked-in schema. For a production deployment, run schema changes with a separate migration account and revoke DDL privileges from the runtime account.

## Configure the private environment

Copy `.env.example` to `.env`. Set `DATABASE_URL` to the same MySQL app account, choose the initial Principal's real email, and generate two distinct secrets. In PowerShell, run this twice and use each output for one secret:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

URL-encode special characters in the database password. Keep `.env` private; `.gitignore` excludes it.

Run:

```powershell
npm install
npm run db:init
npm run dev
```

`npm run dev` runs the API on port 3001 and the Vite app on port 5180. Vite proxies `/api` to the server, so cookies stay same-origin. The API health endpoint is `http://localhost:5180/api/health`.

## Local password reset and Resend

For a local walkthrough before Resend is configured, `.env.example` sets `DEV_SHOW_OTP=true`; the code is printed in the API terminal only. This is a development convenience. Never enable it in production.

For real email delivery, create a Resend account under the school's control, verify a school-owned sending domain, make an API key, then set `RESEND_API_KEY` and a verified `MAIL_FROM` in `.env`. Do not put the key in a `VITE_` variable. Turn `DEV_SHOW_OTP` off after Resend is tested.

The four endpoints are:

- `POST /api/auth/password-reset/request` with `{ "email" }`
- `POST /api/auth/password-reset/verify` with `{ "email", "otp" }`
- `POST /api/auth/password-reset/resend` with `{ "email" }`
- `POST /api/auth/password-reset/reset` with `{ "email", "otp", "newPassword" }`

Codes are six digits, stored as keyed hashes, expire after 10 minutes, allow at most five incorrect checks, and are sent at most three times per 15-minute window per account. Reset verifies the code again and invalidates existing sessions. Unknown and known addresses get the same request response.

## First Principal and existing data

`npm run db:init` creates the schema and a passwordless Principal using the `INITIAL_PRINCIPAL_*` values in `.env`. The Principal sets the first password through Forgot Password. The initial two Coordinators have no email/password; edit each account and save its school email before it can request a reset code.

Export existing browser data from **Settings → Data Backup** before switching. After the Principal signs in, import the JSON backup in Settings. The server strips password fields and syncs account names, usernames, emails, and active status into the users table. Every account must have a unique username; reset requires a registered email. The Principal should first add the two Coordinator emails and then import the backup.

## What this backend does and does not do

The server uses MySQL tables for users, cookie sessions, reset codes, and one application-state JSON snapshot. Role comes from the server session. Principal and Coordinator accounts can save state; Coordinator writes cannot alter Principal/Coordinator account administration or school-wide criteria. Teacher reads are filtered to the signed-in teacher's records and public leaderboard data. State writes use ETags to reject stale or unversioned saves rather than overwriting newer school data.

For the deadline, the JSON snapshot centralizes school data across devices and is easier to migrate from the current React model. It is an interim storage model. Before production, split it into normalized teachers, attendance, monthly evaluations, holidays, rewards, and audit-log tables; configure HTTPS hosting and origin/CSRF checks; add database backup/restore; and complete a reviewed data migration. Do not expose the local development server to the public internet.

## Railway deployment

The repository includes `railway.json` for the production build, server start command, and `/api/health` check. In production, Express serves the Vite build and listens on Railway's `PORT`, keeping the frontend and API on the same origin.

1. Create a Railway project from this GitHub repository and add a MySQL service.
2. Set the app's `DATABASE_URL` to the Railway MySQL connection string. Run `npm run db:init` once against this database with a migration-capable account; configure the app's runtime database account with only the permissions it needs. Set `AUTO_CREATE_TABLES=false` for the web service.
3. Add the required Firebase client `VITE_FIREBASE_*` variables in Railway before the build. Add the Firebase Admin service-account JSON as the secret variable `FIREBASE_SERVICE_ACCOUNT_JSON`; never commit it or put it in a `VITE_` variable. Alternatively, mount the credential file privately and set `FIREBASE_SERVICE_ACCOUNT_PATH`.
4. Configure `NODE_ENV=production`, a random `SESSION_SECRET` of at least 32 characters, a distinct `OTP_HASH_SECRET`, `DEV_SHOW_OTP=false`, the `INITIAL_PRINCIPAL_*` values, and Resend's `RESEND_API_KEY` and verified `MAIL_FROM`.
5. After deployment, add the Railway domain to Firebase Authentication's authorized domains and test sign-in, password reset, and `/api/health` over HTTPS.

Do not use real school data until production origin/CSRF handling, database backups and restore, and the planned data migration have been reviewed.
