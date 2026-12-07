# SAPCON Lead Workbench

AI-assisted sales outreach workbench for SAPCON Instruments. It ingests lead
spreadsheets, drafts personalized product emails with Gemini, keeps every draft
in an approval queue, and sends approved mail through Gmail or Yahoo OAuth.

The deployed application is the Node.js/Express server in `server.js`; the
`static/` directory is the frontend served by that server and by Netlify.

## Quick start (local)

```bash
npm install
copy .env.example .env      # then fill in the values
npm start
```

The workbench runs at <http://localhost:8000>. The first time you open it you
can create a local account, or sign in with Google/Yahoo. Signing in also
authorizes the mail account used to send messages.

### Required configuration

| Variable | Purpose |
| --- | --- |
| `GEMINI_API_KEY` | Gemini API key used for drafting emails. |
| `GEMINI_MODEL` | Optional model override (default `gemini-2.5-flash`). |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth client. Alternatively put `google_credentials.json` in the project root. |
| `REDIRECT_URI` | Public OAuth callback base. Required on hosted deployments. |
| `YAHOO_CLIENT_ID` / `YAHOO_CLIENT_SECRET` | Optional Yahoo OAuth client. |
| `SENDER_EMAIL` | From address. Defaults to the connected account. |
| `APP_ORIGIN` | Comma-separated allowed browser origins for CORS. |
| `SESSION_SECRET` | Long random string used to sign session cookies. Required on hosted deployments. |
| `MAIL_PROVIDER` | `google` (default) or `yahoo` when both are connected. |

See `GOOGLE_OAUTH_SETUP.md` for the Google Cloud Console walkthrough.

## How it works

1. Upload `.xlsx`/`.csv` leads or add a lead manually.
2. The server inserts the lead into SQLite (`users.db`) and drafts an email.
3. Review, edit, discard, or approve drafts in the Outbox.
4. Approved mail is sent through the connected Gmail or Yahoo account.
5. The Inquiries screen reads the connected inbox and can draft/send replies.

SQLite is the single source of truth for lead identity. The database also stores
users, OAuth tokens, and the batch-drafting job status. Locally it is the
`users.db` file next to `server.js`. On Netlify the file lives in `/tmp` and a
snapshot is mirrored to **Netlify Blobs** (via `@netlify/blobs`) after each
write, so data survives cold starts when that add-on is available. For
high-volume or multi-instance deployments, connect a durable database (Turso,
Postgres, etc.). Set `SESSION_SECRET` so login sessions survive restarts.

## API overview

- `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `GET /auth/status`
- `GET /auth/login` (Google OAuth), `GET /auth/yahoo` (Yahoo OAuth)
- `GET /api/leads`, `GET /api/queue`
- `POST /api/upload_file`, `POST /api/submit_manual`
- `POST /api/approve_send`, `POST /api/approve/:queue_id`, `POST /api/update_draft`
- `DELETE /api/discard_draft/:queue_id`, `DELETE /api/leads/:id`
- `POST /api/queue/approve_all`
- `GET /api/inbox/recent`, `POST /api/inbox/generate_reply`, `POST /api/inbox/send_reply`

All lead, queue, inbox, and send routes require an authenticated session cookie
(or a connected Google/Yahoo account in single-user mode).

## Deployment (Netlify)

`netlify.toml` publishes `static/` and routes `/api/*` and `/auth/*` to the
Express app through `netlify/functions/server.js`. Set `REDIRECT_URI` to the
deployed callback URL and make sure the same URL is registered in Google/Yahoo
developer consoles.

## Legacy Python pipeline

The original local Ollama pipeline (`main.py`, `mailer.py`, `watcher.py` and the
Python modules) is kept for reference only. It is not used by the web app and
its dependencies are not required for deployment. If you want to run it, install
`requirements.txt` in a Python 3.10+ virtual environment.

## Security notes

- Passwords are hashed with scrypt; legacy SHA-256 hashes are upgraded on login.
- OAuth tokens are stored in `google_token.json` / `yahoo_token.json` (git-ignored)
  and mirrored into the SQLite settings table.
- Remote email HTML is sanitized server-side and rendered in sandboxed iframes.
- Do not commit real lead spreadsheets (`leads.csv`, `tracking.csv`) — they are
  ignored by git.
