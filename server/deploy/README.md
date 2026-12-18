# Deploying the Stexx API (OVH VPS, Ubuntu 24.04, behind Cloudflare)

Same shape as the owner's other app: **Caddy + systemd + native Postgres 18**, one box, no containers in production.
Scripts here are run by a person, except what the timers run once enabled: the nightly backup (`stexx-backup.timer`) and the
watchdog every 5 minutes (`stexx-watch.timer`).

```
 iOS app ──TLS──> Cloudflare (proxy, WAF) ──TLS──> Caddy :443 ─┬─ api.stexx.gay   -> 127.0.0.1:8787  Bun/Hono (stexx-api.service, user stexx)
                                                               └─ media.stexx.gay -> file_server /srv/stexx/media (read-only, <32 hex>.jpg|.bin only)
                                                       Postgres 18 on 127.0.0.1:5432 (roles: stexx_app DML only / stexx_owner migrations / stexxbackup read-only)
                                                       nightly: pg_dump | age | rclone -> Backblaze B2, 28-day retention
                                                       before each migration: full age-encrypted snapshot on the box, 24 h
                                                       every 5 min: stexx-watch (backup age, health, disk, TLS, errors) -> email / webhook
```

| File | Purpose |
| --- | --- |
| `Caddyfile` | Site blocks for `api.stexx.gay` and `media.stexx.gay`. Installed as `/etc/caddy/sites/stexx.caddy`. |
| `Caddyfile.apex` | Optional: `stexx.gay` serving only `/.well-known/apple-app-site-association` (passkeys, email links) and the `/auth/email` fallback page, when the apex points at this box. Installed by hand as `/etc/caddy/sites/stexx-apex.caddy` (step 8). |
| `Caddyfile.main` | Global options (Cloudflare trusted proxies, log filtering) + `import sites/*.caddy`. The whole `/etc/caddy/Caddyfile` on a dedicated box. |
| `stexx-api.service` | The API, with strong systemd sandboxing. |
| `stexx-admin.service` | Optional: the staff console (`src/admin`), same sandboxing plus no network except loopback. Settings in `/etc/stexx/admin.env`. See [Staff console](#staff-console-optional). |
| `Caddyfile.admin` | Optional: the console's private site (its own port, tailnet only, no access log). Installed as `/etc/caddy/sites/stexx-admin.caddy` by `deploy.sh --sync-config --with-admin`; the public `Caddyfile` never mentions it. |
| `stexx-backup.service` / `.timer` / `backup.sh` | Encrypted nightly backup; `backup.sh --pre-migrate` is the snapshot `deploy.sh` takes before migrating. |
| `restore-drill.sh` | Runs on your laptop: fetch, decrypt, restore into a scratch database, sanity checks. Also the real restore. |
| `stexx-watch.service` / `.timer` / `stexx-watch.sh` | Watchdog every 5 minutes, and the alert sender. |
| `stexx-alert@.service` | `OnFailure=` target of the API, backup and watchdog units: alerts with the unit name. |
| `selftest.sh` | Rehearses all of the above on a laptop (stubs, a fake SMTP/webhook, and a real database if you give it one). |
| `postgres/` | `90-stexx.conf` (settings), `pg_hba-stexx.conf` (access), `roles.sql` (roles, once), `grants.sql` (re-applied each deploy). |
| `system/` | journald retention, unattended-upgrades, fail2ban, sshd key-only, tmpfiles, and the Caddy drop-in for the optional console. |
| `ufw-cloudflare.sh` | Firewall: ssh + Cloudflare-only 80/443. `--tailscale-admin` (opt-in) also opens the console's port on `tailscale0` only. |
| `bootstrap.sh` | One-time provisioning. Idempotent. |
| `deploy.sh` | Release, migrate, flip, health-check, roll back. |
| `*.example` | `stexx.env`, `migrate.env`, `backup.env`, `watch.env`, `rclone.conf` references; `admin.env.example` and `caddy-admin.env.example` for the optional console. |

## First-time setup

1. **DNS / Cloudflare.** `api` and `media` A/AAAA records pointing at the VPS, **proxied** (orange cloud). SSL/TLS mode **Full (strict)**.
   Turn off Rocket Loader, Auto Minify and Email Obfuscation (they rewrite responses). Do not add a Cache Rule or Edge TTL override for
   `media.stexx.gay`: the origin sends `Cache-Control: private` on purpose (see "Media" below).
   Optional hardening: Cloudflare Authenticated Origin Pulls (mTLS, add `tls { client_auth ... }` in Caddy) and a WAF rate-limit rule on `api.stexx.gay/v1/auth/*`.
2. **Server prerequisites** (not installed by `bootstrap.sh`): PostgreSQL 18 from the [PGDG apt repo](https://wiki.postgresql.org/wiki/Apt) and Caddy from its [apt repo](https://caddyserver.com/docs/install#debian-ubuntu-raspbian).
3. **Provision.** From your machine: `DEPLOY_HOST=you@host ./deploy/deploy.sh --bootstrap`. It installs packages and a pinned Bun (checksum-verified), creates the
   `stexx` and `stexxbackup` users and `/srv/stexx/{releases,media}`, installs the Postgres settings / hba rules / roles, generates `/etc/stexx/stexx.env`
   and `migrate.env` (random database passwords and `EMAIL_PEPPER`), installs the units, Caddy files, journald/unattended-upgrades/fail2ban config, and (only if
   an `authorized_keys` exists) key-only sshd. **Copy `EMAIL_PEPPER` into your password manager immediately**: it is not in the backups and cannot be rotated
   (every email HMAC would stop matching). **Keep your ssh session open and test a second login before closing it.**
   If the Postgres cluster hosts other databases, bootstrap refuses to install the cluster-wide `90-stexx.conf` unless you pass `INSTALL_PG_CONF=1` (read the file first).
4. **Firewall.** On the server: `sudo ./ufw-cloudflare.sh` (dry run), then `--apply`. Re-run monthly to follow Cloudflare's published ranges.
5. **Mail** (optional): set `SMTP_URL` in `/etc/stexx/stexx.env`. Without it, email sign-up and sign-in return 503 `email_unavailable` (passkeys still work). Each email carries the sign-in link and an 8-digit code (not in the subject, which shows on lock screens).
   **Moderator alerts** (optional): set `MODERATOR_ALERT_EMAIL` (needs `SMTP_URL`) and/or `MODERATOR_ALERT_WEBHOOK_URL` there too, then
   `systemctl restart stexx-api` and check with `stexx-mod alerts test` (docs/security.md section 5, "Alerts").
6. **Backups** (below), then `systemctl enable --now stexx-backup.timer`.
7. **First deploy:** `DEPLOY_HOST=you@host ./deploy/deploy.sh --no-backup` (no data yet), then `--status`.
   **Alerts** ([Monitoring and alerts](#monitoring-and-alerts)): fill `/etc/stexx/watch.env`, then `sudo stexx-watch --test-alert`.
   **Restore drill** from your laptop once the first nightly backup exists ([Restore drill](#restore-drill)).
8. **Apple app-site-association (passkeys).** The iOS app can only create or use passkeys for `stexx.gay` (`WEBAUTHN_RP_ID`) once Apple's CDN
   has fetched `https://stexx.gay/.well-known/apple-app-site-association` (HTTPS, `Content-Type: application/json`, **no redirect**).
   The API builds that file from `APPLE_TEAM_ID` + `APPLE_BUNDLE_ID` (`webcredentials` for passkeys, `applinks` for `/auth/email` sign-in links;
   `src/lib/aasa.ts`) and serves it at that path on every host it answers; it is 404 until `APPLE_TEAM_ID` is set in `/etc/stexx/stexx.env`.
   - Set `APPLE_TEAM_ID`, restart (`deploy.sh` or `systemctl restart stexx-api`), then check the API copy:
     `curl -si https://api.stexx.gay/.well-known/apple-app-site-association` → 200, `application/json`, your `TEAMID.gay.stexx.app`.
   - Then make **`stexx.gay`** serve the same bytes. If the apex points at this box and nothing else serves it, install the optional site
     block: `sudo install -m 0644 Caddyfile.apex /etc/caddy/sites/stexx-apex.caddy`, `caddy validate`, `systemctl reload caddy`
     (`--sync-config` leaves it alone). If `stexx.gay` is a website hosted elsewhere, have that host proxy this one path to
     `https://api.stexx.gay/.well-known/apple-app-site-association`, or publish a copy of the JSON there (and update it if the team or bundle ID changes).
   - Email sign-in links (`${APP_LINK_BASE}/auth/email?token=…`) open the app through the same file's `applinks`. When one is opened
     somewhere without the app, the browser loads `https://stexx.gay/auth/email`: the API serves a static explanation page there (it never
     uses the token), and `Caddyfile.apex` proxies that path too. A website hosted elsewhere should proxy `/auth/email` to the API as well,
     or show its own page saying to open the link on the iPhone or type the 8-digit code from the email.
   - Verify what Apple sees: `curl -s https://app-site-association.cdn-apple.com/a/v1/stexx.gay` (the CDN caches for up to a day; a device
     re-checks on install and app update). Cloudflare must not redirect, challenge (bot fight mode, WAF) or rewrite that path.

9. **Staff console** (optional, any time after the first deploy): private web console for moderators and support, reachable over Tailscale only. `bootstrap.sh` installs nothing of it; see [Staff console](#staff-console-optional).

Day to day: `DEPLOY_HOST=you@host ./deploy/deploy.sh` (runs `bun run check` locally first), `--status`, `--list-releases`, `--rollback`.
Config-only changes (units, Caddy site file, backup and watchdog scripts, tmpfiles rule): `--sync-config`. It also enables
`stexx-watch.timer`. If the staff console is installed, deploy, rollback, `--status` and `--sync-config` cover it too.

## What each control protects

| Layer | Control | Where |
| --- | --- | --- |
| Edge | Only Cloudflare can reach 80/443; ssh rate-limited; ufw logging **off** (blocked-packet logs would hold source IPs) | `ufw-cloudflare.sh` |
| Edge | Caddy trusts `CF-Connecting-IP` only from Cloudflare's ranges, and overwrites the header it forwards, so clients cannot spoof the address the app hashes for rate limits (verified locally with a spoofed header) | `Caddyfile.main`, `Caddyfile` |
| Edge | **No access logs.** No `log` directive in any site block; runtime error logs exclude `http.log.error` / `http.log.access` | `Caddyfile`, `Caddyfile.main` |
| Edge | `/media*`, `/v1/dev*` and `/admin*` return 404 on the API host even if the app ever mounted them; request bodies capped at 11 MB | `Caddyfile` |
| Media | Only `GET`/`HEAD` of `/<32 lowercase hex>.jpg` (served `image/jpeg`) and `/<32 lowercase hex>.bin` (end-to-end encrypted chat photos, served `application/octet-stream`); everything else is a flat 404 (no listing, no dotfiles, no other extensions, case-sensitive). `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, no `Last-Modified`/`ETag` (would leak upload time) | `Caddyfile` |
| Process | `NoNewPrivileges`, empty `CapabilityBoundingSet`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `PrivateDevices`, kernel/cgroup/clock protections, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`, `SystemCallFilter=@system-service` minus `@privileged`, `RestrictNamespaces`, `LockPersonality`, memory/task limits. Only `/srv/stexx/media` is writable. **`MemoryDenyWriteExecute` is intentionally absent** (Bun's JIT and libvips need W+X). Release code is root-owned and read-only to the service | `stexx-api.service` |
| Console | Optional second unit `stexx-admin`: same sandbox as the API, `IPAddressDeny=any` except loopback, nothing writable, no jobs. Private site on its own port, open on `tailscale0` only, non-tailnet peers dropped by Caddy and again by the app; no access log | `stexx-admin.service`, `Caddyfile.admin`, `ufw-cloudflare.sh --tailscale-admin` |
| Config | Production refuses to boot with any `STEXX_DEV_*` flag, a missing/short/default `EMAIL_PEPPER`, non-https URLs, `WEBAUTHN_RP_ID=localhost`, or the dev DB password. `deploy.sh` runs this validation as the service user *before* touching the live release, and never uploads `src/dev/` | `src/config.ts`, `deploy.sh` |
| Database | Loopback only (`listen_addresses='localhost'`), scram-sha-256, `pg_hba` rules per role, `host stexx all all reject` as the catch-all. `stexx_app`: no DDL, cannot read `schema_migrations`, no superuser/createdb/createrole, connection limit 20, 30 s statement timeout. Migrations run as a different role (`stexx_owner`) from the deploy script only | `postgres/` |
| Database | `log_statement=none`, `log_min_duration_statement=-1`, `log_error_verbosity=terse`: Postgres logs never contain values (checked: a unique-violation produced a bare `ERROR:` line with no `DETAIL`/`STATEMENT`) | `postgres/90-stexx.conf` |
| Host | unattended security upgrades (Ubuntu + PGDG minors) with a 04:30 UTC reboot window; fail2ban for sshd; key-only ssh; journald capped at 7 days / 500 MB and **not** forwarded to rsyslog (which would rotate on a longer schedule) | `system/` |

Verify on the box after the first deploy:

```sh
systemd-analyze verify /etc/systemd/system/stexx-api.service
systemd-analyze security stexx-api            # expect a low exposure score; review anything flagged
ss -tlnp | grep -E ':(22|80|443|5432|8787|8788)\b'  # 5432, 8787 and 8788 must be 127.0.0.1 / ::1 only
sudo ufw status verbose                         # 80/443 only from Cloudflare ranges; logging: off
sudo -u postgres psql -c '\du'                  # stexx_app has no Superuser/Create role/Create DB
curl -sI https://api.stexx.gay/healthz          # 204 through Cloudflare
curl -s -o /dev/null -w '%{http_code}\n' https://media.stexx.gay/    # 404
sudo journalctl -u caddy --since today | grep -c remote_ip           # 0: no addresses in Caddy logs
```

Not run on a real host while writing this: the unit sandbox (no Linux box was touched). If the service fails to start after a sandbox change, look for
`EPERM`/`Operation not permitted` in `journalctl -u stexx-api` (denied syscalls return EPERM instead of killing the process) and relax one directive at a time.

## Staff console (optional)

A private web console for moderators and support (docs/security.md, section 9). It is a second systemd unit, `stexx-admin`, running the same release as the API on `127.0.0.1:8788`, with no jobs. People reach it over **Tailscale only**, through a Caddy site on its own port. A box that doesn't opt in is deployed exactly as before: `deploy.sh` touches nothing of the console unless the unit is installed.

```
staff laptop (Tailscale) -> https://<name>.<tailnet>.ts.net:8443 -> Caddy (cert from tailscaled, non-tailnet peers dropped)
                         -> 127.0.0.1:8788 stexx-admin -> Postgres on 127.0.0.1
```

**Why port 8443 and not 443, and why no `bind`.** A Caddy site bound to the Tailscale address on 443 can't coexist with the unbound public sites: both want 443 and 80 (the automatic redirect), and Caddy fails with "address already in use". `caddy validate` passes; a reload fails; the next boot would leave Caddy, and the public API, down. So `Caddyfile.admin` listens on its own port and `selftest.sh` fails if anyone adds `bind` or moves it to 443. The private network is enforced by ufw (the port is open on `tailscale0` only), by Caddy (peers outside Tailscale's ranges are closed without an answer) and again by the app.

**Pick the hostname once, and make it neutral.** Staff passkeys are bound to it (`ADMIN_RP_ID`). Renaming means every staff member enrolls again. It is also public: the certificate tailscaled gets for it is in Certificate Transparency logs, and `*.ts.net` names can resolve in public DNS (to the tailnet address, which only the tailnet reaches). Name the machine something that doesn't say "Stexx staff console" before the first invite.

**Install** (after the first deploy; the server needs Tailscale installed and up):

1. **Tailscale.** `tailscale up --advertise-tags=tag:stexx-server` (create the tag in the ACL first), enable **HTTPS certificates** for the tailnet (admin console, DNS page), and let Caddy ask tailscaled for the certificate: `TS_PERMIT_CERT_UID=caddy` in `/etc/default/tailscaled`, then `sudo systemctl restart tailscaled`. ACL: allow only tagged staff devices to reach the server's console port, for example
   `{"acls": [{"action": "accept", "src": ["tag:stexx-staff"], "dst": ["tag:stexx-server:8443"]}]}`, and turn on tailnet lock (`tailscale lock init`). This is configured in Tailscale, not by anything in this repo.
2. **Unit and example files.** From your machine: `DEPLOY_HOST=you@host ./deploy/deploy.sh --sync-config --with-admin`. The first run installs `stexx-admin.service` (not enabled or started: the first deploy enables it once its settings pass the boot check, so a reboot before `admin.env` exists can't crash-loop it) and puts `admin.env.example` and `caddy-admin.env.example` in `/etc/stexx/`. It does **not** install the Caddy site yet, and says so: that site needs a hostname first.
3. **Settings on the server.** `sudo install -m 0644 /etc/stexx/caddy-admin.env.example /etc/stexx/caddy-admin.env` and `sudo install -m 0600 /etc/stexx/admin.env.example /etc/stexx/admin.env`, then fill them in: the tailnet name in `STEXX_ADMIN_HOST`, and `ADMIN_ORIGIN=https://<same name>:8443` in `admin.env`. A typo there only stops the console: the API and `stexx-mod` (which reads `admin.env` too) keep working, and the deploy's console boot check prints what is wrong. `stexx.env` and `admin.env` must not set `NODE_ENV`, `HOST`, `PORT`, `MEDIA_DIR`, `ADMIN_HOST` or `ADMIN_PORT`; the unit pins them.
4. **Firewall and Caddy site.** Set `IPV6=yes` in `/etc/default/ufw` (the script refuses otherwise: ufw would leave IPv6 unfiltered), then `sudo ./ufw-cloudflare.sh --apply --tailscale-admin` on the server: it adds one rule, the console's port (read from `caddy-admin.env`) in on `tailscale0`, replacing any earlier one. Caddy listens on that port on every interface, so this rule is what keeps it off the public interface. Then run `deploy.sh --sync-config --with-admin` again: now it installs the private Caddy site and a systemd drop-in that gives Caddy `caddy-admin.env`, validates, and reloads, restoring the previous site files if either step fails. It installs the site only while ufw is active, filters IPv6 and has that rule for the port (and takes an installed site out again when that stops being true).
5. **Start it.** `DEPLOY_HOST=you@host ./deploy/deploy.sh` enables and restarts the console next to the API and checks that it answers on loopback; it also boot-checks the console's settings first (a problem is a warning there and a failed start later, never a failed API). After that, `--status`, `--rollback` and every deploy include it.
6. **First admin** (the one step that needs SSH). On the server, with the `stexx-mod` wrapper from docs/security.md (it reads `admin.env` too):
   `stexx-mod staff invite admin-1 --role admin --as admin-1` prints a single-use link valid for 30 minutes. Open it on that person's own device over the tailnet and create a passkey. Invite everyone else from the console, and keep at least two admins: each person has one passkey today, and there is no self-service recovery. After this first admin exists, the CLI's `--as` must be an active admin's handle.

**Check it** (from a tailnet device, then from outside):

```sh
sudo systemctl status stexx-admin --no-pager
ss -tlnp | grep -E ':(8788|8443)\b'                     # 8788 on 127.0.0.1 only; 8443 is Caddy
sudo ufw status | grep -E 'stexx-admin-tailscale'         # the one tailscale0 rule
curl -s -o /dev/null -w '%{http_code}\n' https://<name>.<tailnet>.ts.net:8443/login   # 200 from a staff device
curl -sk --max-time 5 https://<server public ip>:8443/ ; echo $?                       # from outside: no answer (timeout or reset)
curl -6 -sk --max-time 5 'https://[<server public ipv6>]:8443/' ; echo $?              # same over IPv6, if the server has an address
curl -s -o /dev/null -w '%{http_code}\n' https://api.stexx.gay/admin                  # 404: the public API has no console
sudo journalctl -u stexx-admin --since today | grep -c -E '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+'  # 0: no addresses in its logs
systemd-analyze security stexx-admin
```

Not run against a real host while writing this: the unit, the Caddy site with a real tailscaled certificate, the ufw rule and the Tailscale ACL (no Linux box or tailnet was touched). Caddy's config validates and the site's listener and drop-peer logic were exercised locally; the `deploy.sh` and `selftest.sh` paths run against stubs.

**Reading the audit log** (on the server): `stexx-mod staff audit --as <your admin handle>` prints the newest 50 rows; add a handle to see only what that account did and what was done to it (`stexx-mod staff audit mod-a --as admin-1 --limit 200`), or `--json`. Reading it is recorded too.

**Turning it off:** `sudo systemctl disable --now stexx-admin`, remove `/etc/caddy/sites/stexx-admin.caddy`, `/etc/systemd/system/caddy.service.d/stexx-admin.conf` and `/etc/stexx/caddy-admin.env`, `sudo systemctl daemon-reload && sudo systemctl reload caddy`, and delete the ufw rule (`sudo ufw status numbered`, `sudo ufw delete N`). The staff tables stay (the audit log is kept). If only `caddy-admin.env` goes missing, Caddy still starts (the drop-in's env file is optional, so the public sites never depend on it), and the next `deploy.sh --sync-config` removes the console's site and drop-in.

**Deploy safety nets:** the console is restarted only after the API passed its health check, so a deploy that rolls the API back leaves the console on the previous release too (a failed first deploy stops both). `--rollback` to a release from before the console stops and disables `stexx-admin` (no crash loop at the next boot); the next forward deploy enables it again. The console's boot check also compares `admin.env` with `caddy-admin.env` (same host, same port, no `CHANGE_ME` left) and fails the run at the end if they disagree, because a mismatch boots fine but refuses every sign-in, and a wrong host binds passkeys to the wrong name. In production `ADMIN_ORIGIN` must be a hostname (WebAuthn refuses an IP address) and not one of the public hosts.

## Website

`https://stexx.gay` is the static site in [`site/`](../../site/): a landing page, and the privacy, terms, guidelines and support pages that `bun site/build.ts` builds from `docs/legal/`. It runs apart from the API, on a box reached only through a Cloudflare Tunnel, with `Caddyfile.site` on `127.0.0.1:8082`. No access logs, cookies, scripts or third-party requests.

1. Build and check: `bun site/build.ts --check`.
2. Copy `site/*.html`, `site/favicon.svg` and `site/og.png` (not `build.ts`) to `/srv/stexx-site`, owned by root, mode 0644.
3. Install `Caddyfile.site` as `/etc/caddy/sites/stexx-site.caddy`. The main Caddyfile must contain `import /etc/caddy/sites/*.caddy`; on a shared box, check that the other app's deploy doesn't overwrite that line. Then `sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy`.
4. Cloudflare, first time only: route `stexx.gay` and `www.stexx.gay` to `http://127.0.0.1:8082` in the tunnel, with a proxied CNAME to the tunnel for each.

`Cache-Control: no-transform` is there on purpose: without it Cloudflare can inject its Web Analytics script into the pages.

## Postgres notes

- Roles: `roles.sql` (run once by bootstrap as `postgres`) creates `stexx_owner`, `stexx_app`, `stexxbackup`, the `stexx` database, and revokes everything from `PUBLIC`.
  `grants.sql` runs after every migration (explicit `GRANT ... ON ALL TABLES`, not default privileges, so a forgotten table is never silently writable). Both were rehearsed
  against a throwaway Postgres 18 container: owner migrates, `stexx_app` can DML and fire the media-trash triggers, but cannot `CREATE`, `DROP`, `ALTER`, `TRUNCATE`, create roles,
  read `pg_authid`, call `pg_read_file`, or touch `schema_migrations`.
- The app connects over `127.0.0.1` with a password. (postgres.js cannot take a unix-socket path in a `DATABASE_URL`; both `?host=/var/run/postgresql` and the percent-encoded form fail.)
  The backup role uses the unix socket with peer auth as the OS user `stexxbackup`.
- **Do not** enable WAL archiving / PITR, `pg_stat_statements` or `auto_explain` without a retention plan: they would retain deleted data or query text beyond the promises below.
- Deleted rows are removed from heap pages by autovacuum (on by default). Account deletion is a hard `DELETE` cascade; there is no soft-delete anywhere.
- Debian rotates `/var/log/postgresql/*` weekly and keeps about ten weeks. With the settings above those logs hold no user content; shorten with a `logrotate` override if you want symmetry with journald.

## Backups, and how they honor the deletion promise

`docs/api.md` promises account data is gone "within 30 days, including backups".

- **What:** `backup.sh` streams `pg_dump` (custom format, zstd) into `age` and into `rclone rcat`: the plaintext never touches disk. Each night writes
  `stexx-<UTC stamp>.dump.age` (the archive) and `stexx-<UTC stamp>.reports.csv.age` (the reports, see below), both from **one database snapshot**.
- **Encryption keys:** generate the pair **on your laptop**: `age-keygen -o stexx-backup.key` (store the file in your password manager, ideally a second recipient too). Only the
  public key (`age1...`) goes on the server, in `/etc/stexx/backup-recipients.txt`. A compromised server cannot decrypt backups.
- **B2:** private bucket, **no Object Lock**, and an application key limited to that bucket with `listBuckets, listFiles, writeFiles, deleteFiles` and **no `readFiles`**
  (a stolen server key cannot download old backups). Bucket lifecycle: "keep only the last version" (hide-to-delete 1 day) as a backstop. Put the key in `/etc/stexx/rclone.conf`
  (`root:stexxbackup 0640`, template in `rclone.conf.example`). The restore drill needs a **second** key with `readFiles`, kept on your laptop only.
- **Retention:** every run first hard-deletes everything older than 28 days (`rclone delete --min-age 28d`, `hard_delete = true`), *before* and independently of the new dump,
  so a failing upload (expired key, missing recipient) never stops pruning; it refuses to run with a value above 28. A user deleted at any moment is therefore absent from all
  backups within 30 days (28 + timer jitter margin). A failed upload removes its own partial objects and exits non-zero (unit shows `failed`, `OnFailure=` alerts); so does a failed prune.

### What is in a nightly backup

| Rows | In the backup? | Why |
| --- | --- | --- |
| `sessions`, `email_link_tokens`, `auth_challenges`, `attest_challenges` | **never** (fixed in `backup.sh`) | Credentials. A restore must not bring back live sessions or sign-in links, including those of accounts deleted after the backup. |
| `staff_sessions`, `staff_challenges`, `staff_enrollments` | **never** (fixed in `backup.sh`) | Staff console credentials: sessions, WebAuthn challenges and single-use invite links. A restore must not bring back a live staff session or an invite that was spent after the backup. `staff_audit`, `staff_accounts` and `staff_passkeys` **are** backed up: the audit log is the accountability record, and staff need their accounts after a restore. |
| `abuse_counters` | **never** | Rate-limit windows keyed by IP HMACs; they expire within two windows anyway. |
| `e2e_one_time_prekeys` | **never** | A restored one-time prekey may already have been handed out and used. Bundles fall back to the last-resort prekey (in `e2e_devices`) until apps top up on launch. |
| `report_evidence` | **never** | Plaintext a reporter chose to share, on its own 30-day clock; a restore never needs it. Fixed rather than configurable, so an older `backup.env` that sets `STEXX_BACKUP_EXCLUDE_DATA` can't put it back. |
| `spam_message_features` | **never** | One row per message (sender, conversation, time, link/payment flags, a keyed MinHash) on a 48 h clock for the spam rules. 28 nightly copies would be a month of who wrote into which chat and when, outliving the expiring and view-once timers that keep `messages` out. The rules only look at the last 48 h, so a restore loses nothing useful. |
| `spam_contacts` | **never** | The spam rules' content-free ledger: who first wrote to whom in which conversation and when, on a 7-day clock. 28 nightly copies would keep a month of that contact graph. The rules only look back 7 days, so a restore loses nothing useful. |
| `taps` | **never** | Who tapped whom and when, a history with its own retention clock (`TAP_RETENTION_DAYS`, 30 days, from the taps inbox). In backups each tap would live up to 28 days longer (about 58 in all). After a restore the taps inbox starts empty, as profile views do. |
| `messages`, `media_trash`, `locations`, `travel_locations`, `profile_views` | no (default `STEXX_BACKUP_EXCLUDE_DATA`) | Expiring and view-once messages must not outlive their timer; 28 nightly snapshots of location cells and views would be exactly the history the app promises not to keep. |
| `reports` | yes, **redacted**: separate `.reports.csv.age` with `details` and `reporter_ip_hash` set to NULL | `pg_dump` can't leave out one column, so the archive keeps the table's schema but not its rows, and the rows go to the sidecar (same snapshot). Reason, priority, status, dates and the accounts involved survive; the free text and the IP hash don't. `STEXX_BACKUP_REDACT_REPORTS=0` puts them back in the archive unchanged; listing `reports` in `STEXX_BACKUP_EXCLUDE_DATA` drops them. |
| everything else (accounts, profiles, photo rows, favorites, blocks, conversations, subscriptions, moderation history, devices, E2E identity keys, ...) | yes | |

The schema of every table is always in the archive. A fixed exclusion may name a table an older schema doesn't have yet (`spam_message_features` arrives with
migration 112): `pg_dump` ignores an exclusion that matches nothing (`backup.sh` doesn't pass `--strict-names`), and `selftest.sh` checks both.

**Trade-off (owner decision, the default chosen here):** after restoring a nightly backup **everyone is signed out** (they sign in again with their passkey or an email link), conversations are
**empty**, nobody has a location until their app sends one, and **reports lose their free text and evidence** (moderators still see who reported whom, why and when).
Override `STEXX_BACKUP_EXCLUDE_DATA` in `/etc/stexx/backup.env` if you decide chat history should survive a disaster more than the ephemerality promise; the credential tables,
report evidence, spam-detection features and taps can't be put back by configuration (the backup log prints `backup note: rows of messages ARE included` while messages are in). An older `backup.env` that still sets
`STEXX_BACKUP_EXCLUDE_DATA` to the previous default keeps working: the fixed list covers what it lacks.

- **Media files are not backed up** (and are deleted on schedule). After a restore, `photos` rows whose files are gone show as broken images until users re-upload.
- **Setup:**
  ```sh
  # on the server
  sudo install -m 0644 /dev/stdin /etc/stexx/backup-recipients.txt <<< 'age1...your public key...'
  sudo cp /etc/stexx/rclone.conf.example /etc/stexx/rclone.conf   # fill account/key
  sudo chgrp stexxbackup /etc/stexx/rclone.conf && sudo chmod 0640 /etc/stexx/rclone.conf
  sudo systemctl enable --now stexx-backup.timer && sudo systemctl start stexx-backup.service
  journalctl -u stexx-backup -n 20 --no-pager ; DEPLOY_HOST=you@host ./deploy/deploy.sh --status
  ```

### Before a migration: the pre-migrate snapshot

The nightly backup can't undo a migration: it has no sessions, messages or locations. So `deploy.sh` runs `sudo stexx-backup --pre-migrate` right before `migrate.ts`, which writes
a **full** dump (no exclusions at all) to `/var/lib/stexx-premigrate/stexx-premigrate-<stamp>.dump.age`:

- encrypted to the same age recipients (the server still can't read it), `0600` in a `0700` directory, both owned by root; `pg_dump` itself runs as the read-only `stexxbackup` role;
- the directory is deliberately **not** inside `/var/lib/stexx-backup`, which `stexxbackup` owns: a user who can write the parent could swap the directory for a symlink and have root
  write through it. `backup.sh` refuses a snapshot directory that is a symlink, isn't owned by root, or sits in a directory anyone but root can write to, and creates its partial file
  with `mktemp`, so an existing name is never followed;
- **never uploaded**, and deleted after `STEXX_PREMIGRATE_TTL_HOURS` (24, the maximum) by the watchdog, with a `systemd-tmpfiles` age rule as the backstop if the watchdog isn't running;
- **bounded on disk:** the directory usually shares a filesystem with `/var/lib/postgresql`, and a full disk stops the database. Before writing, `backup.sh` estimates the snapshot
  (the newest existing one plus a quarter, or the database size if there is none) and refuses unless `STEXX_PREMIGRATE_MIN_FREE_PCT` (15, the watchdog's warning level) of the
  filesystem stays free; the deploy then stops before migrating. After a new snapshot is in place it deletes all but the newest `STEXX_PREMIGRATE_KEEP` (2), so a migration
  retried several times in a day can't stack dumps;
- a deploy refuses to migrate if the snapshot fails (`--no-backup` skips it: only for the very first deploy) or if the server still has the old `backup.sh` (run `--sync-config`).

So for up to 24 hours after a deploy, the box holds one complete encrypted copy, including messages and locations, readable only with the age private key that isn't on it.
`stexxbackup` has a connection limit of 2 and the nightly run uses both: don't deploy during the backup window (03:17 UTC + up to 15 minutes).

**Undoing a bad migration** (the box is live, so keep the API down until the restored database is safe to serve):

1. `sudo systemctl stop stexx-api`. The watchdog alerts on health while it's down; that's expected.
2. Copy the snapshot to your laptop (`ssh host sudo cat /var/lib/stexx-premigrate/<file> > <file>`; it's encrypted).
3. Export what happened after the snapshot from the old database, **before** dropping it: `SELECT * FROM blocks WHERE created_at > '<snapshot time>'`,
   `SELECT * FROM moderation_actions WHERE created_at > '<snapshot time>'`, and the ids of accounts that exist in the snapshot but not in the old database (deleted since).
4. Drop and re-create an empty `stexx` database as `postgres` (`roles.sql`), then restore: `restore-drill.sh --file <file> --restore-into stexx` (steps 4 and 8 of the
   [runbook](#disaster-recovery-runbook)). A real restore always revokes every session and deletes pending sign-in links (sessions revoked after the snapshot, by
   "sign out everywhere" or a ban, would otherwise work again), and because the snapshot is a full dump it also empties `e2e_one_time_prekeys` (prekeys handed out since the
   snapshot would otherwise be handed out a second time), `attest_challenges` and `abuse_counters`; apps upload new prekeys on launch.
5. Re-apply the exported blocks, bans (moderation CLI) and deletions against the restored database (runbook step 6). Everything else written after the snapshot is lost.
6. Only then roll the code back and start the API: `deploy.sh --rollback` (it restarts `stexx-api` and checks health).

### Restore drill

Run it **once before launch, then monthly**, from your laptop (needs the age private key, an rclone remote with a **readFiles** key, and PostgreSQL 18 client tools built with zstd,
for example PGDG's `postgresql-client-18`; Homebrew's `libpq` lacks zstd and the drill says so):

```sh
# a local scratch Postgres 18 (any server you can CREATE DATABASE on)
PGHOST=127.0.0.1 PGUSER=postgres ./deploy/restore-drill.sh --identity ~/stexx-backup.key --remote b2read:stexx-backups/db
```

It fetches the newest `stexx-*.dump.age` and its sidecar, decrypts into a private temp dir (removed on exit), creates `stexx_drill_<stamp>_<pid>`, restores schema and rows, loads the
reports, restores indexes, keys and triggers, then checks: row counts (users, photos, subscriptions, reports, conversations), `max(schema_migrations)` against the newest file in your
checkout, that the always-excluded tables are empty, and that `grants.sql` applies (for real if the role `stexx_app` exists on that server, otherwise inside a rolled-back
transaction). It drops the scratch database and prints `RESULT: PASS` or `RESULT: FAIL` (exit 0/1). `--file` takes a local file instead, `--keep` keeps the database,
`--min-users 0` accepts an empty install. `./deploy/selftest.sh` runs the same drill against any database you point it at. With `--restore-into` (a real restore) it always
revokes every restored session and deletes pending sign-in links, as `--revoke-sessions` does; there is no opt-out.

## Disaster recovery runbook

For a lost or compromised VPS. Expect about an hour. What you need: the age private key and the B2 read key (password manager), `EMAIL_PEPPER` (password manager), DNS/Cloudflare
access, and this repo.

1. **New VPS** (Ubuntu 24.04). Install PostgreSQL 18 (PGDG) and Caddy as in [First-time setup](#first-time-setup), step 2. Create your user with an ssh key.
2. **Bootstrap:** `DEPLOY_HOST=you@new-host ./deploy/deploy.sh --bootstrap`. It creates the roles, an empty `stexx` database and a fresh `/etc/stexx/stexx.env`.
3. **`EMAIL_PEPPER`:** replace the freshly generated one in `/etc/stexx/stexx.env` with the value from the password manager. **Without the old pepper every email account and every
   keyed hash (rate limits, report IPs) stops matching**: email sign-in creates new, empty accounts. Copy the other secrets you set by hand (SMTP, Apple, DeviceCheck) back too.
4. **Restore** from your laptop through an ssh tunnel, as the schema owner (password in the new box's `/etc/stexx/migrate.env`; put it in `~/.pgpass` rather than the command
   line), into the empty `stexx` database:
   ```sh
   ssh -N -L 5433:127.0.0.1:5432 you@new-host &
   PGHOST=127.0.0.1 PGPORT=5433 PGUSER=stexx_owner \
     ./deploy/restore-drill.sh --identity ~/stexx-backup.key --remote b2read:stexx-backups/db --restore-into stexx
   ```
   It refuses a database that already has tables (a half-finished attempt: drop it as `postgres`, re-run `roles.sql`, retry). `grants.sql` is applied as part of it because
   `stexx_app` exists there; the age key never touches the server.
5. **Deploy, with no traffic yet:** put the age **public** key in `/etc/stexx/backup-recipients.txt` first (the pre-migrate snapshot needs it), then
   `DEPLOY_HOST=you@new-host ./deploy/deploy.sh` (migrates forward if the backup predates the latest migration, applies grants again, starts the API). Then the firewall
   (`ufw-cloudflare.sh --apply`), backups (a new B2 **write** key on the box, `systemctl enable --now stexx-backup.timer`) and alerts (`watch.env`, `stexx-watch --test-alert`).
   DNS still points elsewhere, so nobody reaches this API yet. **If the new box has the old IP** (a reinstall), DNS already points here: run `sudo systemctl stop stexx-api`
   right after `deploy.sh` and keep it stopped until step 6 is done.
6. **Re-apply what happened after the backup, before any traffic:** a restore silently undoes everything written since, and three kinds of change are safety-critical. Until
   all three are re-applied, banned accounts are live again, blocked people can see and message each other, and deleted profiles are back (and someone who deleted their account
   and signs in again lands in the old profile), so the API must not take traffic before this step is finished:
   - **account deletions:** deleted accounts come back (profile, photo rows, last location cell for a pre-migrate snapshot, chats) and show up in nearby. Re-run the deletion
     requests received since the backup date (in-app deletions leave no trace by design; check support mail). A deletion ledger is deliberately not kept: it would be a record of who
     used the app.
   - **blocks:** a block placed after the backup is gone, so the two people can see and message each other again. Re-block.
   - **moderation bans:** a ban placed after the backup is gone and the account is live again. Re-run the ban through the moderation CLI (`bun run moderate`, on the box).
   - **staff changes** (if the console is installed): a staff member disabled after the backup can sign in again, and one invited after it is missing. Check `stexx-mod staff list --as <your admin handle>` and re-run the disables and invites.

   If the old database is still reachable (undoing a migration, or a box that is broken but readable), compare before dropping it:
   `SELECT * FROM blocks WHERE created_at > '<backup time>'` and `SELECT * FROM moderation_actions WHERE created_at > '<backup time>'`, then re-apply them and re-run deletions
   for accounts that are gone there but present in the restore. If it isn't reachable, go through the moderation queue and support mail since the backup date.
7. **DNS, only now:** point the `api` and `media` records in Cloudflare at the new IP (still proxied, Full strict). Caddy gets certificates on the first requests; `--status` and
   `curl -sI https://api.stexx.gay/healthz` should show 204. (Same IP: `sudo systemctl start stexx-api` instead.)
8. **Sessions and keys:** `--restore-into` already revoked every restored session and deleted pending sign-in links, and emptied the one-time prekeys, attestation challenges and
   rate-limit counters. Nightly backups contain none of these, so this matters for a pre-migrate snapshot or an older backup, but it happens on every real restore: a restore must
   never bring back a live login, a used prekey or a live staff session (it also deletes pending staff invite links). If the old box may be compromised, also follow "Suspected key leak" below (B2 key, age recipient, database passwords).

**What is lost:** everything after the backup (up to about a day with the nightly schedule), all **messages and chat photos**, all **media files** (profile photos show as broken until
re-uploaded), every **location** (repopulates as apps report in), profile views, **taps**, report **free text and evidence**, and every **login** (people sign in again). One-time prekeys are
gone too; apps upload new ones on launch. **Account deletions, blocks and moderation bans made after the backup are undone** until you re-apply them (step 6).

## Monitoring and alerts

`stexx-watch.timer` runs `/usr/local/sbin/stexx-watch` every 5 minutes (as root, sandboxed, no capabilities). Each run logs one line per check to the journal
(`journalctl -u stexx-watch`) and writes a summary to `/var/lib/stexx-watch/last-run`, which `deploy.sh --status` prints:

| Check | Fails when |
| --- | --- |
| `backup_age` | `/var/lib/stexx-backup/last-success` is missing or older than 30 h |
| `health_local`, `health_public` | `GET /healthz` on `127.0.0.1:8787`, and through Cloudflare, is not 204. If Cloudflare's bot protection challenges the box's own request, add a WAF skip rule for `/healthz` or set `WATCH_PUBLIC_HEALTH_URL=` |
| `disk:<path>` | free space on `/srv/stexx/media` or `/var/lib/postgresql` under 15 % (warn), under 5 % (fail) |
| `tls:<host>` | the **origin** certificate Caddy serves for `api.stexx.gay` / `media.stexx.gay` (read on `127.0.0.1:443`, not Cloudflare's edge certificate) expires within 14 days (warn), 3 days (fail) |
| `api_errors` | more than 20 `level:"error"` lines from `stexx-api` since the previous run (a journal cursor makes each line count once) |
| `premigrate_ttl` | deletes pre-migrate snapshots (and leftover partial files) older than 24 h; fails if any can't be deleted or the directory is a symlink, warns if it is readable by anyone but root |

`stexx-api.service`, `stexx-backup.service` and `stexx-watch.service` have `OnFailure=stexx-alert@%n.service`, which sends "unit failed: <name>". For the API that means it ran
out of restarts (6 in 120 s); an API that keeps restarting is caught by the health checks instead.

**Alerts are off until configured** (⚠️ owner decision: the destination). In `/etc/stexx/watch.env` (root 0600, template `watch.env.example`):

- `ALERT_EMAIL=you@example.org` sends through the API's relay (`SMTP_URL`, `MAIL_FROM` in `stexx.env`; or `ALERT_SMTP_URL` / `ALERT_MAIL_FROM`). TLS is required except for a relay on
  the box itself.
- `ALERT_WEBHOOK_URL=https://ntfy.example.org/<random topic>` (+ `ALERT_WEBHOOK_TOKEN`) POSTs the text with a `Title` header; a self-hosted ntfy works as is, and the phone app shows it.
- Both may be set. Test with `sudo stexx-watch --test-alert`.

Alert text names checks and units only (`[stexx] FAIL backup_age health_public`): no user data, no addresses, no numbers from the database, and a label (`ALERT_LABEL`) instead of the
hostname. Credentials go to curl through its stdin, never the command line. Repeats are debounced with `/var/lib/stexx-watch/alert-state`: a problem set alerts once, again when it
changes, every `ALERT_REPEAT_HOURS` (6) while it lasts, and once more when everything passes ("recovered"). Unit-failure alerts repeat at most every 6 h per unit. A run whose alert
can't be delivered exits 2, so the watchdog unit itself fails and is listed under `failed units` in `--status`.

Rehearse it all on your laptop with `./deploy/selftest.sh` (fake HTTP, SMTP, TLS and journal; prints the pass, fail, debounce and recovery output).

## Logs and what they contain

| Source | Contains | Retention |
| --- | --- | --- |
| `stexx-watch`, `stexx-alert` (journald) | check names, statuses, counts, paths and certificate dates. No user data | 7 days / 500 MB |
| `stexx-api` (journald) | method, route *pattern*, status, duration; job counters; error events without request data. No bodies, query strings, tokens, IPs, user agents, emails, coordinates or message text | 7 days / 500 MB |
| `stexx-admin` (journald) | method, route *pattern*, status, duration; error events without request data. No bodies, paths with ids, query strings, tokens, IPs, user agents, handles or form values | 7 days / 500 MB |
| Caddy | startup/warning events only. No access log, no error-request log (the console's site has none either) | 7 days |
| Postgres | connection-less, statement-less, `terse` error lines | weekly rotation (see above) |
| ufw | disabled | none |
| fail2ban | ssh attackers' IPs for the ban window | `bantime` 1 h (7 d for repeat offenders) |
| Cloudflare | Cloudflare itself sees client IPs and metadata as the proxy. That is outside this server's control; keep Logpush/Instant Logs off and say so in the privacy policy | per Cloudflare settings |

## Media

`media.stexx.gay` serves files straight from `/srv/stexx/media`; the app unlinks them (expiry job, photo delete, account delete, orphan sweep).
Responses are `Cache-Control: private, max-age=31536000, immutable`: devices keep them (the name is a random 128-bit value that is never reused) but **Cloudflare will not**.
A public/shared cache would keep serving a photo after the server deleted it, which would break the "expiring content is actually deleted" promise.
The directory is `2750 stexx:stexx` (setgid) and files are created `0640`; Caddy reads them through the `stexx` group (`bootstrap.sh` adds `caddy` to it).

Two kinds of file: `<32 hex>.jpg` (profile photos and plaintext chat photos, sanitized by the API) and `<32 hex>.bin`
(end-to-end encrypted chat photos: opaque blobs the server can't read, deleted on the same schedule).
**Before switching `E2E_MODE` to `optional`**, run `deploy.sh --sync-config` so Caddy serves `.bin` files; with an older
site file every encrypted photo URL is a 404 and recipients see "Photo no longer available".

## Photo model

Profile photo checks ([docs/security.md](../../docs/security.md#5-photo-checks-profile-photos)) use a 12 MB ONNX model in `/srv/stexx/models/nudenet-320n.onnx`.
`deploy.sh` runs `scripts/fetch-photo-model.sh /srv/stexx/models` on every deploy: it downloads the pinned file (GitHub, then PyPI as a fallback),
checks its SHA-256 and does nothing if it is already there. A failed download only warns; the API keeps running and photos stay unchecked until
the file appears (`journalctl -u stexx-api | grep photo_checks` shows `model_loaded` or `model_missing`). The unit points `PHOTO_NSFW_MODEL` at it.
`deploy.sh` also deletes the other platforms' ONNX Runtime binaries from each release (~250 MB saved per release).
To install the model by hand: `sudo sh /srv/stexx/current/scripts/fetch-photo-model.sh /srv/stexx/models`, then wait up to 5 minutes (the API retries
loading a missing model every 5 minutes) or restart. A malformed `PHOTO_HASH_BLOCKLIST` file fails the boot check before anything is switched.

## Updating things

- **App:** `deploy.sh`. Releases are immutable; five are kept. Migrations must be additive, because a rollback does not undo them.
- **Bun:** change `BUN_VERSION` and re-run `bootstrap.sh` (it verifies the release checksum), then `systemctl restart stexx-api`.
- **Dependencies:** `bun.lock` is installed with `--frozen-lockfile --ignore-scripts`; bump versions in a PR, run `bun run check`, deploy.
- **OS / Postgres minors:** unattended. Majors: manual, with a backup first.
- **Caddy site file / units / backup and watchdog scripts:** edit in the repo, `deploy.sh --sync-config` (validates the Caddy config and restores the previous site file if it is invalid or the reload fails).
- **Secrets:** `/etc/stexx/stexx.env` edits take effect on `systemctl restart stexx-api` (and `stexx-admin`, if installed: it reads the same file). `/etc/stexx/admin.env` edits: `systemctl restart stexx-admin`. Rotating a database password: `ALTER ROLE ... PASSWORD`, edit the env file, restart.
  `EMAIL_PEPPER` cannot be rotated without orphaning email accounts.

## Incident notes

- API unhealthy after a deploy: `deploy.sh` already flipped back; read `journalctl -u stexx-api -n 100`.
- A migration went wrong: [Undoing a bad migration](#before-a-migration-the-pre-migrate-snapshot). Lost box: [Disaster recovery runbook](#disaster-recovery-runbook).
- Suspected key leak: rotate the B2 key and age recipient (new `backup-recipients.txt`; old dumps stay readable only with the old private key until they age out in 30 days),
  rotate `stexx_app`/`stexx_owner` passwords, revoke all sessions (`UPDATE sessions SET revoked_at = now()` as `stexx_owner`, and `UPDATE staff_sessions SET revoked_at = now()` if the console is installed).
- Report handling lives in the `reports` table (`priority = 'high'` for under-18 reports). Moderators use the CLI over SSH; the staff console (optional, below) covers sign-in and staff management so far, not moderation pages yet.
- A staff member lost their device, or you suspect a console session: `stexx-mod staff disable <handle> --as <your admin handle> --yes` signs them out everywhere at once, or re-invite them to replace their passkey (another admin from the console, or `stexx-mod staff invite <handle> --role <role> --as <your admin handle> --yes`). If every admin is locked out, the CLI is the way back in: an admin re-invites their own handle, `stexx-mod staff invite admin-1 --role admin --as admin-1 --yes`, and opens the new link.

## App Store Server Notifications (Stexx+)

Apple tells the server about renewals, cancellations, billing problems and refunds even while the app is closed, so
`plus_expires_at` and the "renews on / ends on" line in the paywall stay right. The endpoint is
`POST /v1/subscriptions/apple/notifications` (contract in [docs/api.md](../../docs/api.md#stexx)); it is unauthenticated and
trusts only Apple's signature, checked against the same root certificates and config as `POST /v1/subscriptions/apple`.

**Manual step (owner), in App Store Connect → the app → App Information → App Store Server Notifications:**

| Field | Value |
| --- | --- |
| Production Server URL | `https://api.stexx.gay/v1/subscriptions/apple/notifications`, **Version 2** |
| Sandbox Server URL | The same path on a server running `APPLE_ENVIRONMENT=Sandbox` (e.g. a staging box), **Version 2**. Leave it empty if there is none. |

- Don't point the sandbox URL at production: a production server (`APPLE_ENVIRONMENT=Production`) answers every Sandbox
  notification with 400 by design, and a sandbox server rejects Production ones the same way.
- Needs `APPLE_ROOT_CA_DIR` (and `APPLE_APP_APPLE_ID` in Production) like the purchase endpoint. Without them, or with
  `APPLE_ENVIRONMENT=Xcode`/`LocalTesting` (unsigned data), the endpoint answers 503 and Apple retries for about three days.
- After saving, press **Request a Test Notification** (or call the App Store Server API's test endpoint): the server answers
  200 and logs `subscriptions.notification` with `type=TEST` (`journalctl -u stexx-api | grep subscriptions.notification`).
  Logs carry only the notification UUID, type, subtype, original transaction id and outcome.
- Cloudflare: Apple's servers must reach this path. Don't put a challenge (Bot Fight Mode, "I'm Under Attack", a managed
  challenge rule) on `api.stexx.gay/v1/subscriptions/*`; a WAF rate-limit rule there should allow at least 60 requests a minute.
- Nothing from Apple's payload is stored: only each notification's UUID and arrival time (`apple_notifications`, purged once
  older than 30 days, each time a notification arrives) and the subscription's auto-renew flag (`subscriptions.auto_renew`). Migration 119 adds both.
