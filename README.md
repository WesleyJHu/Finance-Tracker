# Finance Tracker

A self-hosted personal finance and budgeting dashboard: accounts, transactions,
monthly budgets, recurring payments and monthly history.

Built with Next.js and PostgreSQL, and deployed with Docker Compose.

**Logging in is optional.** Run it with no login for one person on a private
network, or turn on Google sign-in so several people each get their own
private tracker. See [Choose a login mode](#2-choose-a-login-mode).

- [What you need](#what-you-need)
- [Deploy it](#deploy-it)
- [Settings reference](#settings-reference)
- [Running it day to day](#running-it-day-to-day)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## What you need

| Dependency | Why | Notes |
|---|---|---|
| [Docker](https://docs.docker.com/get-docker/) with Compose v2 | runs the app | Docker Desktop, or Docker Engine on Linux |
| PostgreSQL 16 or newer | stores all data | Compose can run it for you (tested with 18), or use your own |
| Git | to download the code | |

Only for [Google sign-in](#google-sign-in):

| Dependency | Why | Notes |
|---|---|---|
| Google OAuth client | lets people sign in with Google | free, created in the Google Cloud console |
| An HTTPS address | Google requires it | not needed if you only use `http://localhost` |

Node.js is **not** needed to deploy. Everything is built inside Docker.

A deployment has three parts:

| Service | What it does |
|---|---|
| `app` | the web dashboard, on port 3000 by default |
| `worker` | applies recurring payments daily and rolls over the month on the 1st |
| `postgres` | the database; optional, skip it if you have your own |

All dates and scheduled jobs use the **America/New_York** timezone, wherever the
server is. To change it, edit `APP_TZ` in `finance-app/src/lib/dates.ts`,
`TIMEZONE` in `finance-app/worker.mjs`, and every `TZ` value in
`finance-app/Dockerfile` and `finance-app/docker-compose.yml`.

## Deploy it

Run every command from the `finance-app` folder. The commands work in PowerShell
and in a Linux or macOS shell. In Git Bash on Windows, run
`export MSYS_NO_PATHCONV=1` first so that paths such as `/tmp` are left alone.

### 1. Get the code

```bash
git clone https://github.com/WesleyJHu/Finance-Tracker.git
cd Finance-Tracker/finance-app
cp .env.example .env
```

`.env` holds all the settings. It contains secrets and is ignored by Git, so
keep it that way. Do not put `$` in any value: it is treated as a variable
reference.

### 2. Choose a login mode

| | No login | Google sign-in |
|---|---|---|
| Who it is for | one person | several people, each with their own private tracker |
| Where it is safe | `localhost`, a private network, or Tailscale | anywhere, including the internet |
| Setup | one line in `.env` | a Google OAuth client and an HTTPS address |
| Address | anything, including `http://192.168.1.20:3000` | HTTPS, or `http://localhost` |

You can switch later; see [Switching modes](#switching-modes).

#### Option A: no login

Add this line to `.env`:

```ini
AUTH_MODE=none
```

Leave the Google settings in `.env` empty, and continue with
[step 3](#3-set-up-the-database).

> **Anyone who can reach the port has full access to your data.** Never use no
> login on a port open to the internet.

#### Option B: Google sign-in

Leave `AUTH_MODE` unset, which means Google sign-in, and follow
[Google sign-in](#google-sign-in) below. Then continue with
[step 3](#3-set-up-the-database).

### 3. Set up the database

Use **3A** or **3B**.

#### 3A. Let Compose run it

In `.env`, set:

```ini
COMPOSE_PROFILES=with-db
POSTGRES_USER=finance
POSTGRES_PASSWORD=<a long password, letters and numbers only>
POSTGRES_DB=finance
DATABASE_URL=postgresql://finance:<the same password>@postgres:5432/finance
```

`COMPOSE_PROFILES` is not in the example file, so add the line. It turns on the
`postgres` service. The password is applied when the database is first created;
editing `.env` later does not change it.

Start the database, then load the schema into it **once**:

```bash
docker compose up -d --wait postgres
docker compose cp db/schema.sql postgres:/tmp/schema.sql
docker compose exec postgres psql -U finance -d finance -v ON_ERROR_STOP=1 -f /tmp/schema.sql
```

If you changed `POSTGRES_USER` or `POSTGRES_DB`, use those after `-U` and `-d`.
Continue with step 4.

#### 3B. Use your own PostgreSQL

Use this for an existing server or a hosted database. Leave `COMPOSE_PROFILES`
unset.

Create an empty database owned by the user the app will connect as. As a
database administrator (hosted providers usually do this for you):

```sql
CREATE USER finance WITH PASSWORD 'choose-a-password';
CREATE DATABASE finance OWNER finance;
```

Set the connection string in `.env`:

```ini
DATABASE_URL=postgresql://finance:<password>@<host>:5432/finance
```

- `localhost` will not work: inside a container it means the container itself.
- For a database on the same machine, use `host.docker.internal` as the host on
  Docker Desktop, or the machine's network IP on Linux. PostgreSQL must be set to
  accept that connection (`listen_addresses` and `pg_hba.conf`).
- For a hosted database that requires TLS, append `?sslmode=require`. The app
  verifies the server's certificate, so a certificate from a private or
  self-signed authority is rejected.
- Percent-encode special characters in the password.

Load the schema **once**, replacing the connection string with yours:

```bash
docker run --rm -v "$(pwd)/db:/db" postgres:18-alpine psql "postgresql://finance:<password>@<host>:5432/finance" -v ON_ERROR_STOP=1 -f /db/schema.sql
```

If you have `psql` installed, `psql "<connection string>" -f db/schema.sql` does
the same.

### 4. Start the app

```bash
docker compose up -d --build
```

Check that it is running:

```bash
docker compose ps             # app should show (healthy) after about 30 seconds
docker compose logs worker    # should show "Worker started..."
```

Open the app:

- **No login:** go to `http://localhost:3000`, or the server's address. The
  tracker opens straight away.
- **Google sign-in:** go to your `AUTH_URL` and sign in with an allowed Google
  account.

A new, empty tracker is created on first visit. There is no seed data to load.
Set your monthly budgets in Settings and add your first account.

## Google sign-in

Skip this section if you chose no login.

### Choose the app's address

Decide what people will type to reach the app. This becomes `AUTH_URL`.

| Option | `AUTH_URL` | Setup |
|---|---|---|
| Only on the machine running it | `http://localhost:3000` | none |
| Private access with [Tailscale](https://tailscale.com/kb/1242/tailscale-serve) | `https://<machine>.<tailnet>.ts.net` | on the host, run `tailscale serve --bg 3000` |
| Your own domain | `https://finance.example.com` | put an HTTPS reverse proxy in front of port 3000 |

For the domain option, a complete [Caddy](https://caddyserver.com/) config on the
same host looks like this (point the domain's DNS at the server and open ports
80 and 443):

```
finance.example.com {
    reverse_proxy localhost:3000
}
```

A plain LAN or IP address such as `http://192.168.1.20:3000` **will not work**
with Google sign-in: Google refuses it as a redirect address. Use no login for
that, or Tailscale.

### Create the Google OAuth client

In the [Google Cloud console](https://console.cloud.google.com/):

1. Create a project, or pick an existing one.
2. Open **Google Auth Platform** (also reachable through **APIs & Services →
   OAuth consent screen**) and fill in the app name and contact email. Choose the
   **External** audience.
3. The app only asks for the `openid`, `email` and `profile` scopes.
4. While the app's publishing status is **Testing**, add everyone who will sign
   in as a **test user**.
5. Create a client (**Clients**, or **Credentials → Create credentials → OAuth
   client ID**) of type **Web application**.
6. Under **Authorized redirect URIs**, add your `AUTH_URL` followed by
   `/api/auth/google/callback`, for example
   `http://localhost:3000/api/auth/google/callback`.
7. Copy the **client ID** and **client secret**.

### Add the sign-in settings to `.env`

Generate a random key for signing login sessions:

```bash
docker run --rm node:20-alpine node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Then set these values in `.env`:

```ini
AUTH_SECRET=<the key you just generated>
GOOGLE_CLIENT_ID=<the client ID>
GOOGLE_CLIENT_SECRET=<the client secret>
AUTH_URL=<the app's address, e.g. http://localhost:3000>
AUTH_ALLOWED_EMAILS=you@gmail.com,someone-else@gmail.com
```

`AUTH_ALLOWED_EMAILS` controls who can sign in. Use a comma-separated list. `*`
lets **any Google account** create a tracker on your server.

If you have Node.js 20.9 or newer, `npm ci` followed by
`npm run auth:setup -- --env .env` prompts for these values and writes them for
you. It stops with a read-back error if a `.env.local` file in the same folder
has different values.

## Switching modes

Change `.env`, then run `docker compose up -d`.

- **To no login:** add `AUTH_MODE=none`. Which data you see:

  | Situation | Result |
  |---|---|
  | Only one person has used the app | their existing data, with nothing else to set |
  | Several people used Google sign-in | set `AUTH_LOCAL_EMAIL` to the email whose data to show; until then the app shows no data |

- **To Google sign-in:** remove `AUTH_MODE=none` and follow
  [Google sign-in](#google-sign-in). A tracker started with no login belongs to
  `local@localhost`, so your first Google sign-in starts a new, empty one. To
  keep your data, set `AUTH_LOCAL_EMAIL` to your Google email **before you first
  use the app** with no login. Your first Google sign-in with that email then
  opens the same tracker.

## Settings reference

All settings live in `finance-app/.env`. After changing it, run
`docker compose up -d` to apply the change.

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `AUTH_MODE` | no | `none` for [no login](#option-a-no-login); unset or `google` for [Google sign-in](#google-sign-in) |
| `AUTH_LOCAL_EMAIL` | no login, with several users | whose data to show; see [Switching modes](#switching-modes) |
| `AUTH_SECRET` | Google mode | signs login sessions; changing it signs everyone out |
| `GOOGLE_CLIENT_ID` | Google mode | OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | Google mode | OAuth client secret |
| `AUTH_URL` | Google mode | the address people use to reach the app |
| `AUTH_ALLOWED_EMAILS` | Google mode | who may sign in: comma-separated emails, or `*` |
| `APP_PORT` | no | port on the host, default `3000` |
| `COMPOSE_PROFILES` | no | `with-db` to run the bundled database |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | bundled database only | database credentials |
| `AUTH_COOKIE_SECURE` | no | `true` or `false`; by default cookies are secure when `AUTH_URL` is HTTPS |

If you change `APP_PORT`, point your proxy or `tailscale serve` at the new port.
For localhost use, change `AUTH_URL` and the Google redirect URI to match.

## Running it day to day

### Logs and stopping

```bash
docker compose logs -f app worker
docker compose down              # stops everything and keeps the data
```

> `docker compose down -v` also **deletes the bundled database**.

### Updating

Back up first, then:

```bash
git pull
docker compose up -d --build
```

If an update adds a file to `finance-app/db/migrations/`, apply it before
starting the new version, following the instructions at the top of that file. A
new install built from `schema.sql` already includes all earlier migrations.

### Backup and restore (bundled database)

Create a backup file in the current folder:

```bash
docker compose exec postgres pg_dump -U finance -d finance --clean --if-exists -f /tmp/finance-backup.sql
docker compose cp postgres:/tmp/finance-backup.sql ./finance-backup.sql
```

Restore it. This **replaces the current data**:

```bash
docker compose stop app worker
docker compose cp ./finance-backup.sql postgres:/tmp/finance-backup.sql
docker compose exec postgres psql -U finance -d finance -v ON_ERROR_STOP=1 -f /tmp/finance-backup.sql
docker compose up -d
```

The backup contains your financial data. Store it somewhere private and do not
commit it. With your own database, use your usual backup tools.

### Scheduled jobs

The `worker` runs them at midnight New York time. A missed monthly rollover is
caught up when the worker next starts, or at the next midnight. **Recurring
payments missed while the server was off are not caught up.**

To apply today's recurring payments by hand (safe to repeat):

```bash
docker compose exec worker node dist/scripts/process-recurring-payments.mjs
```

This covers only payments due today. Enter any from earlier missed days as
ordinary transactions.

To run a missed monthly rollover immediately, during the month it was missed:

```bash
docker compose exec worker node dist/scripts/process-monthly-balance-snapshot.mjs
```

Safe to repeat: users already rolled over are skipped, and a late rollover keeps
credit and brokerage expenses dated since the 1st.

See [`finance-app/scripts/README.md`](finance-app/scripts/README.md) for what
each job does.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `set DATABASE_URL in .env` | it is empty; Compose checks it before running any command |
| `app` is `unhealthy` | it cannot reach the database; check `DATABASE_URL` and `docker compose logs app` |
| `relation "users" does not exist` in the logs | the schema was not loaded (step 5) |
| `type "Category" already exists` while loading the schema | it is already loaded; `schema.sql` is for empty databases only |
| `password authentication failed` | `DATABASE_URL` does not match the password the database was created with |
| `Server is not configured for authentication` | `docker compose logs app` names the cause: in Google mode, `AUTH_SECRET` or `AUTH_ALLOWED_EMAILS` is missing; `AUTH_MODE` is not `google` or `none`; or no-login mode found several users and needs `AUTH_LOCAL_EMAIL` |
| Google shows `redirect_uri_mismatch` | the redirect URI in Google must be exactly `AUTH_URL` + `/api/auth/google/callback` |
| Google says access is blocked | add the account as a test user in the Google Cloud console ([Google sign-in](#google-sign-in)) |
| "That Google account is not allowed" | add it to `AUTH_ALLOWED_EMAILS`, then `docker compose up -d` |
| "That sign-in attempt expired" every time | open the app at exactly `AUTH_URL`; over plain HTTP, `AUTH_COOKIE_SECURE` must not be `true` |
| Port 3000 is already in use | set `APP_PORT` in `.env` |

## Development

For running from source, tests, how sign-in works and the code layout, see
[`finance-app/README.md`](finance-app/README.md).
