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
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | SMTP server for sending mail (Yahoo: `smtp.mail.yahoo.com`, `465`, `true`). |
| `SMTP_USER` / `SMTP_PASS` | Mail account and its **app password** (not your normal password). |
| `SMTP_FROM` / `SMTP_FROM_NAME` | Optional From address/name overrides (`SMTP_USER` is the default From). |
| `IMAP_HOST` / `IMAP_PORT` | Optional inbox reading over IMAP (Yahoo: `imap.mail.yahoo.com`, `993`). |
| `IMAP_USER` / `IMAP_PASS` | Same account/app password for reading the inbox. |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | Any OpenAI-compatible AI API (OpenAI, OpenRouter, Groq, DeepSeek, Mistral, Ollama…). Can also be set in the app Settings. |
| `GEMINI_MODEL` | Optional model override (default `gemini-2.5-flash`). |
| `SENDER_EMAIL` | From address fallback. Defaults to the SMTP user. |
| `SESSION_SECRET` | Long random string used to sign session cookies. Required on hosted deployments. |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` | Optional Supabase Auth for login/signup. When set, credentials are verified by Supabase; otherwise local SQLite accounts are used. |

When SMTP is configured the workbench runs in single-user mode and sends mail
through it; Google/Yahoo OAuth is not needed. The OAuth variables
(`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, `YAHOO_CLIENT_ID` /
`YAHOO_CLIENT_SECRET`, `REDIRECT_URI`, `MAIL_PROVIDER`) remain supported as a
fallback if you want them, and the Inquiries inbox reader still requires a
connected Google account.

### Supabase authentication (optional)

Set `SUPABASE_URL` and `SUPABASE_ANON_KEY` (Supabase dashboard → Project
Settings → API) to handle Sign In / Sign Up with Supabase Auth. After a
successful Supabase login the user is mapped to a local workbench row and the
normal session cookie is issued, so the rest of the app is unchanged. If the
Supabase project requires email confirmation, the user must confirm their email
before signing in. Leave both variables empty to keep using local SQLite
accounts.

### Sending with an SMTP app password

The workbench is set up for **Yahoo Mail** by default (`smtp.mail.yahoo.com`, port 465, SSL):

1. In Yahoo Account Security, enable 2-step verification and generate an app password.
2. Either open **Settings & SMTP** in the app sidebar and enter your Yahoo address and
   app password (saved on the server, editable any time), or put the values in `.env`
   and restart the server.
3. Sign in with a local workbench account and send from the Outbox as usual.
   Other SMTP providers work too - set their host/port/encryption in the same screen.

The Settings screen also shows and edits the sender profile (name, designation,
sender email, phone, contact email, call to action) used in outgoing emails.
Saved SMTP settings live in SQLite and take precedence over `.env` values; the
password is never sent back to the browser after saving.

### Reading the inbox (IMAP)

The Inquiries screen can read your mailbox over IMAP with the same app password
(Yahoo: `imap.mail.yahoo.com`, port 993, SSL; Gmail: `imap.gmail.com`). Configure
it in **Settings & SMTP → Inbox Reading (IMAP)** and use **Test Connection**. If
IMAP is left empty, the saved SMTP account is reused automatically (same address
and app password, provider's IMAP host). When IMAP is available it is used
instead of the Google OAuth inbox reader.

### Universal AI Mail API

`POST /api/ai/mail` is one endpoint for AI mail work. Configure any
OpenAI-compatible AI provider in **Settings → AI Provider** (or via
`AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`); a heuristic fallback is used when no
provider is configured:

```json
{ "action": "read", "limit": 10 }
{ "action": "understand", "mail": { "from": "buyer@plant.com", "subject": "Level switch for silo", "body": "..." } }
{ "action": "write", "instructions": "Follow up on the radar transmitter quote", "recipient": "Buyer", "tone": "professional" }
{ "action": "reply", "mail": { "from": "buyer@plant.com", "subject": "Inquiry", "body": "..." } }
```

- `read` - latest inbox mails (IMAP when configured, otherwise Gmail OAuth)
- `understand` - summary, intent, urgency, technical requirements, products to pitch, questions to ask, next step
- `write` - AI-composed subject + body from your instructions
- `reply` - consultative reply draft with a summary of the inquiry

### Inbox reply automation & website knowledge

- **Website knowledge:** AI-written mail is grounded with scraped text from the
  configured websites (default: sapconinstruments.com and
  sapconinstruments.vercel.app). Refresh it from **Settings → Website Knowledge**.
  This is retrieval grounding, not model retraining.
- **Catalog brief & PDF training:** in **Product Solutions Catalog** you can save
  a brief/prompt ("how should every mail be drafted") and it is applied to every
  new draft. PDFs uploaded to **Cloud Storage** are text-extracted and trained
  automatically (scanned/image-only PDFs report "no readable text"); use
  **Train All PDFs** to train older uploads. Each draft also varies its opening
  angle so mails do not repeat the same structure.
- **Reply queue:** new inbox mail can be analyzed and an AI reply drafted into the
  **Inbox Mail Replies** tab. Nothing is sent until you press Approve & Send.
- **Auto-scan:** when enabled in Settings, the server scans the IMAP inbox every
  10 seconds for new mail (a UID baseline prevents answering old mail), drafts
  replies if allowed, and can optionally auto-send them.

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
- `GET/POST/DELETE /api/settings/smtp`, `POST /api/settings/smtp/test`
- `GET/POST/DELETE /api/settings/imap`, `POST /api/settings/imap/test`
- `GET/POST/DELETE /api/settings/ai`, `POST /api/settings/ai/test`
- `POST /api/ai/mail` (actions: `read`, `understand`, `write`, `reply`)
- `GET /api/replies`, `POST /api/replies/scan`, `POST /api/replies/:id/approve`, `POST /api/replies/:id/update`, `DELETE /api/replies/:id`
- `GET/POST /api/settings/automation`, `POST /api/settings/automation/reset-baseline`
- `GET /api/settings/knowledge`, `POST /api/settings/knowledge/refresh`
- `GET /api/catalog/training`, `POST /api/catalog/brief`, `POST /api/catalog/train-pdfs`
- `POST /api/storage/upload` (PDFs compressed, stored directly in Supabase Storage when configured; bucket auto-created with the service role key), `GET /api/storage/files`, `POST /api/storage/migrate-supabase` (move existing local files to Supabase), `GET /api/storage/files/:id/download|view`, `DELETE /api/storage/files/:id`
- `GET /api/profile`, `POST /api/profile`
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
