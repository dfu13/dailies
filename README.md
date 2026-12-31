# Dailies

A lightweight daily activity tracker (`dailies.davidrayfu.com`) with three focused views — hosted statically on GitHub Pages and stored privately in your own Google Drive (`dailies-data.json`).

## Features

1. **Today** — View today's scheduled activities ordered chronologically by optional time (followed by Anytime items), track live progress, check off completed activities, or step back to backfill previous days.
2. **Activities** — Add, edit, reorder, archive, and delete activities. Configure each activity to repeat **Every day** or on **Specific weekdays**, with an optional **time** that controls its order in the Today view.
3. **History** — Inspect historical completion rates per activity over **7D / 30D / 90D / All time**, including scheduled streaks, overall completion rate, perfect days, and interactive day-by-day strips.
4. **Google Sign-In & Drive Sync** — Uses the narrow `drive.file` scope to save and sync `dailies-data.json` directly in your Google Drive (with conflict detection, merge support, JSON export/import, and optional Cloudflare Worker for persistent sign-in).

## Local Development

```bash
npm install
npm run dev
```

## Deploying to `dailies.davidrayfu.com` (GitHub Pages)

1. Push this repository to `dfu13/dailies` and enable **Settings → Pages → Source: GitHub Actions** with custom domain `dailies.davidrayfu.com` (matching `public/CNAME`).
2. In your DNS provider for `davidrayfu.com`, add a `CNAME` record:
   - `dailies` → `dfu13.github.io`
3. In **Google Cloud Console → APIs & Services → Credentials**:
   - Enable the **Google Drive API**.
   - Open your Web OAuth Client ID and add `https://dailies.davidrayfu.com` (and `http://localhost:5173`) under **Authorized JavaScript origins**.
4. In GitHub Repo **Settings → Secrets and variables → Actions → Variables**, add:
   - `VITE_GOOGLE_CLIENT_ID` = your Google Web OAuth Client ID
   - `VITE_AUTH_WORKER_URL` = *(optional)* your deployed `worker/` URL for persistent refresh-token sign-in

## Optional: Persistent Sign-In via Cloudflare Worker

The `worker/` folder contains a zero-dependency Cloudflare Worker that exchanges Google OAuth codes for encrypted offline refresh tokens so Dailies silently refreshes your session without popups.

1. Deploy `worker/` via Cloudflare Workers (`npx wrangler deploy` with root directory `worker`).
2. Set secrets `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `SESSION_SECRET`.
3. Add `https://<your-worker>.workers.dev/auth/callback` to your Google OAuth Client's **Authorized redirect URIs**.
4. Set `VITE_AUTH_WORKER_URL` in GitHub Actions Variables (or paste it inside Dailies' **Google Drive** modal).
