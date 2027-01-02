# Production Deployment

Home Gallery ships as two `linux/amd64` application images and one isolated Docker Compose project. `home-gallery-app` carries the API server and the Telegram bot, and Compose runs it as two services, `server` and `telegram-bot`, each with its own working directory, command, container, and health check. `home-gallery-web` carries the gallery and the administration bundles behind one nginx configuration, and Compose runs it as two services, `gallery` and `admin`, whose `HOME_GALLERY_WEB_BUNDLE` setting picks the bundle each one serves. The default trusted-LAN profile exposes ports `3010` for the gallery, `3011` for the administration application, and `3012` for the API. An optional TLS profile adds Caddy 2.11.4, exposes only ports 80 and 443 beyond the host, and binds the three plain-HTTP ports to loopback. The web containers proxy API and media requests over the private Compose network, so browser administration sessions stay same-origin and no production CORS allowlist is required.

## Prerequisites

The production host needs:

- 64-bit Linux on `amd64`;
- Docker Engine with Docker Compose v2 and support for `docker compose up --wait`;
- enough persistent disk for the media library, a local backup, and temporary restore space;
- outbound HTTPS access to GHCR and the Telegram Bot API.

This guide writes the deployment host as `HOST` (an IP address or DNS name on your LAN); substitute your own value. When the host already runs other Compose projects, Home Gallery stays isolated from them: it never joins another project's network, mounts its volumes, addresses its containers, or runs `--remove-orphans`. The default host ports `3010` through `3012` are chosen to avoid the common `3000`–`3003` range and are configurable in `.env`.

## First installation

Create the deployment directory and configuration on the host:

```bash
mkdir -p "$HOME/home-gallery/infra"
cd "$HOME/home-gallery/infra"
cp .env.example .env
chmod 600 .env
```

Replace every placeholder in `.env`:

- generate a `HOME_GALLERY_INGESTION_TOKEN` value with `openssl rand -hex 32`;
- set the token returned by BotFather as `HOME_GALLERY_TELEGRAM_BOT_TOKEN`;
- keep `HOME_GALLERY_TELEGRAM_MAX_DOWNLOAD_BYTES` at or below the [upload size limit](#upload-size-limit) so the bot rejects oversized responses before buffering them for upload;
- keep the default host ports or choose unused alternatives;
- use an absolute `HOME_GALLERY_BACKUP_DIR` on production hosts.

The ingestion token must be at least 32 characters with no whitespace. It can only upload media and is used by the Telegram bot. Administration is not configured here: a new deployment starts with no administration password, and the administrator sets one from the administration application's Security panel after the first sign-in. Keep `.env`, backups, databases, uploaded media, and Caddy certificate storage out of source control.

The GHCR packages are public, so the host needs no registry login. Deploy:

```bash
bash deploy.sh
```

The deploy script validates `.env`, requires mode `600`, explicitly selects Compose project `home-gallery`, pulls the configured image tag, starts the four services, and waits for their health checks. Deployment, backup, and restore reject every project name except `home-gallery` and disposable `home-gallery-smoke-*` test projects. They never run `docker compose down` or address another project.

For a source checkout instead of GHCR images:

```bash
cp .env.example .env
# Replace every placeholder, then:
chmod 600 .env
docker compose --env-file .env up -d --build --wait
```

## Telegram setup

1. Use BotFather to create a bot and copy its token into `.env`.
2. Deploy the stack and check `docker compose --project-name home-gallery logs telegram-bot` for `Telegram bot started`.
3. Ask each contributor to write to the bot once. The first message creates a pending access request and is answered with a note that the request is waiting.
4. Open the administration application, review the request under **Contributors**, and approve or reject it. No deployment change or restart is involved.
5. Send a test image from the approved account. Confirm that it appears in the administration application and that Telegram deletes the source message only after storage succeeds.
6. Send a short test video. The bot replies that it is being processed. Confirm that the video and that reply both disappear from the chat once the administration application shows the video as converted.

Media from a contributor who is pending or rejected is never looked up or downloaded, and the server refuses it even if a client asks. A failed upload stays in the chat and receives a failure reply. Rejecting an approved contributor takes effect on their next message; media they already contributed stays in the library until it is deleted.

### Videos from Telegram

The bot accepts video messages and MP4 or QuickTime documents. It asks the server every 5 seconds how a conversion is going, and keeps asking while the server is unavailable. The video message is deleted only when the video is ready, so a failed conversion never costs the contributor the original. When Telegram does not accept the result, the bot tries up to four more times within about 13 minutes, or later if Telegram asks for that. If it still cannot delete the message of a converted video, for example because it lacks that right in a group, it tells the contributor that the video is in the gallery. If an administrator deletes a video before the bot has seen its result, the message stays in the chat and only the processing reply is removed.

The bot transfers one video at a time to limit its memory use, so a large album arrives gradually. When it is stopped in the meantime, it finishes the upload under way and asks the contributor to send the remaining videos again. This usually takes seconds; Compose, `backup.sh`, and `restore.sh` allow up to 150.

If the bot crashes, or is killed before it has finished stopping, Telegram delivers the messages it was working on again. The gallery may then show some of them twice; delete the extra copies in the administration application.

The bot remembers the conversions it follows only while it runs. If it restarts in the meantime, the server still finishes the video and it still reaches the gallery, but its Telegram message and the processing reply stay in the chat, and a failed conversion is not reported there. `backup.sh` stops the bot, so a backup during a conversion has the same effect, and so does an upgrade. Look the video up in the administration application, then delete the leftover messages by hand. Do not send a converted video again, or the gallery shows it twice.

## LAN access and first-run verification

With the default ports, open:

- `http://HOST:3010` for the unattended gallery;
- `http://HOST:3011` for administration;
- `http://HOST:3012/health` for the API health response.

A new deployment has no administration password, so the administration application opens for anyone who can reach it and says so until a password is set from its Security panel. Set one before exposing the deployment beyond a trusted network. The application then asks for that password once and exchanges it for an opaque HttpOnly browser session; it does not store the password. Browser uploads are rejected unless `HOME_GALLERY_ALLOW_ADMIN_UPLOADS=true`; leave the default in place when Telegram or another ingestion client is the only uploader, and the application hides its upload control instead of offering an action the server will refuse. For a stable local name, add a router DNS entry such as `home-gallery.lan` pointing to `HOST`; mDNS or per-device hosts-file entries are also suitable. Include the selected ports in the URLs unless the supported TLS profile or another LAN reverse proxy terminates ports 80 or 443.

When the host runs other Compose projects, verify their state and the occupied ports before and after first deployment:

```bash
docker compose --project-name OTHER_PROJECT ps
docker compose --project-name home-gallery --env-file .env ps
docker compose --project-name OTHER_PROJECT ps
```

The other project's output must remain unchanged, and Home Gallery must bind only its own configured ports.

## Upload size limit

One limit applies to every photo and video, whether it comes from the administration application, Telegram, or another client. `HOME_GALLERY_MAX_UPLOAD_BYTES` sets the default, 25 MiB unless you change it. Many phone videos are larger, so raise the limit before you upload them: open **Uploads** in the administration application and save a value from 1 to 1024 MiB. It overrides the environment variable, applies to the next upload, and needs no restart. **Use server default** removes it again.

- **Access:** anyone who can open the administration application can change the limit, so set an administration password. A saved limit stays in force after the password changes; check it if somebody else had access.
- **Telegram bot:** the bot does not read the saved limit. When you lower it below `HOME_GALLERY_TELEGRAM_MAX_DOWNLOAD_BYTES`, lower that variable too, or the bot downloads files that the server then refuses.
- **Rollback:** a release from before this setting ignores the saved limit and uses only `HOME_GALLERY_MAX_UPLOAD_BYTES`. Set the variable to the limit you want before you roll back. The saved limit applies again after the next upgrade.

Telegram bots cannot download files above 20 MB, whatever the limit is. The bundled web proxy accepts requests up to 1025 MiB, which leaves room for a file of the largest size and the form fields sent with it. If you put another reverse proxy in front of it, that proxy must accept requests slightly larger than your limit.

## Video on a kiosk display

The display browser must support 1080p H.264 playback in MP4 and AAC for clips with sound. Reload existing displays once to load the video-capable gallery. In **Playback**, videos start muted and play for up to 60 seconds by default. Change **Longest video playback** to any value from 5 to 600 seconds.

To hear audio, enable **Play video sound** and allow autoplay with sound for the gallery origin on the display. For managed Chrome kiosks, add the gallery origin to [AutoplayAllowlist](https://chromeenterprise.google/policies/#AutoplayAllowlist). On a dedicated Linux kiosk you can also close Chrome and launch it with the [autoplay flag](https://developer.chrome.com/blog/autoplay/), replacing `HOST` with the server address.

```bash
google-chrome --kiosk --autoplay-policy=no-user-gesture-required http://HOST:3010
```

The flag applies to every site in that browser instance. Reserve it for the kiosk. If the browser blocks audible playback, the gallery retries muted. If that also fails, it skips the clip.

## Gallery as a Home Screen web app

On an iPad, open the gallery in Safari and choose **Share → Add to Home Screen**. The icon opens the slideshow without browser controls; the iOS status bar stays visible above it. This works over the default plain-HTTP profile. The gallery does not keep the screen awake, so set **Settings → Display & Brightness → Auto-Lock** to **Never** on a display that should run all day. iOS keeps the status bar style from when the icon was added, so remove and re-add the icon after upgrading.

Chrome on Android installs the gallery as a full-screen app only from a secure origin. Use the [supported public TLS profile](#supported-public-tls-profile) or another HTTPS reverse proxy; over the plain-HTTP profile, **Add to Home screen** creates a shortcut that opens in a normal browser tab.

## Supported public TLS profile

Use this profile before exposing Home Gallery beyond a trusted LAN or authenticated private overlay. It requires two public DNS names that resolve to the deployment host and inbound TCP ports 80 and 443; UDP 443 enables HTTP/3. Caddy obtains and renews public certificates automatically. Do not use the example domains.

Set these values in `.env`:

```dotenv
HOME_GALLERY_TLS_ENABLED=true
HOME_GALLERY_HTTP_BIND_ADDRESS=127.0.0.1
HOME_GALLERY_TLS_GALLERY_HOST=gallery.example.com
HOME_GALLERY_TLS_ADMIN_HOST=admin.gallery.example.com
HOME_GALLERY_TLS_HTTP_PORT=80
HOME_GALLERY_TLS_HTTPS_PORT=443
```

Then deploy normally:

```bash
bash deploy.sh
```

`deploy.sh` automatically adds `docker-compose.tls.yml`, refuses TLS mode unless the direct HTTP bindings are loopback-only, validates both Compose files, and starts Caddy with the application. The gallery and administration names terminate TLS separately and proxy to their corresponding nginx containers. The API remains available through both HTTPS origins, while the direct `3010` through `3012` endpoints are reachable only from the host.

Validate this profile without issuing a certificate or starting the stack:

```bash
npm run test:tls-config
```

This check resolves the merged Compose model, asserts the loopback-only HTTP bindings and private proxy trust, and asks the pinned Caddy image to validate `docker/Caddyfile`. Certificate state is stored in a dedicated Caddy volume. Preserve that volume across routine deployments; it is operational state but does not contain gallery media or application credentials.

If Caddy runs behind another CDN or load balancer, do not automatically trust that intermediary's forwarded headers. Add only its documented egress CIDRs to Caddy and `HOME_GALLERY_TRUSTED_PROXIES`, and confirm the complete proxy chain with focused tests before relying on client-address rate limits.

## Credential scope, rotation, and throttling

The ingestion token is rotatable without a synchronized outage:

1. copy its current value into `HOME_GALLERY_INGESTION_TOKEN_PREVIOUS`;
2. generate and install a new primary value;
3. run `bash deploy.sh`;
4. update the Telegram bot and verify the new value;
5. clear `HOME_GALLERY_INGESTION_TOKEN_PREVIOUS` and deploy again;
6. verify that the retired value returns `401`.

The administration password is rotated from the administration application instead, and needs no deployment: changing it signs out every other browser immediately and keeps the one making the change signed in. `HOME_GALLERY_ALLOW_ADMIN_UPLOADS=true` is the explicit compatibility control for browser uploads and should be enabled only when that feature is needed; it lets an administration session reach the otherwise ingestion-only routes, including while no password is set. Despite the name, that is every ingestion route rather than the upload route alone: with the flag on, an administration session may also register a Telegram contributor through `POST /api/telegram/contributors`. No decision is reachable that was not already, because registration cannot propose a status or override one an administrator made, and an administration session decides contributor status anyway. Changing it does need a restart, and the administration application shows or hides its upload control to match the next time the studio loads.

### Recovering a forgotten administration password

The password lives in the gallery database, not in the deployment configuration, so recovery means clearing its row. The app image already carries the SQLite driver, so this needs no additional download. On the deployment host:

```bash
docker compose --project-name home-gallery --env-file .env run --rm --no-deps \
  --entrypoint node server --input-type=commonjs \
  -e "new (require('better-sqlite3'))(process.env.HOME_GALLERY_DATA_DIR + '/home-gallery.db').prepare('DELETE FROM admin_credentials').run()"
docker compose --project-name home-gallery --env-file .env restart server
```

The gallery is unprotected from that moment until a new password is set, so run this only from the host itself and set a new password immediately afterwards. Take a backup first if the database state matters.

Browser administration sessions live only in bounded server memory and contain no stored credential. `HOME_GALLERY_ADMIN_SESSION_TTL_MS` defaults to eight hours and accepts one minute through seven days; `HOME_GALLERY_ADMIN_SESSION_MAX` defaults to 64 and caps concurrent sessions at 10,000. A server restart, explicit logout, expiry, or capacity eviction invalidates a session. The default LAN profile uses a non-`Secure` cookie because it runs over HTTP and is appropriate only on a trusted network. The supported TLS profile overrides `HOME_GALLERY_ADMIN_SESSION_SECURE=true`; do not disable it for HTTPS deployments.

Authentication failures default to 10 attempts per client address per 60 seconds. Authenticated uploads default to 30 attempts per client address per 60 seconds. Configure the two limits independently with `HOME_GALLERY_AUTH_RATE_LIMIT_*` and `HOME_GALLERY_UPLOAD_RATE_LIMIT_*`. A blocked request returns `429` and `Retry-After`; public gallery playback remains outside both limiters. The server logs the first limit event in a window with the proxy-aware client address and scope, then suppresses repeated limit events at the default log level so an attack cannot overwhelm useful logs.

Forwarded client addresses are ignored by default. `HOME_GALLERY_TRUSTED_PROXIES` accepts only explicit IP addresses, CIDRs, or the documented `loopback`, `linklocal`, and `uniquelocal` range aliases. The supported TLS profile sets `uniquelocal` because the API is reachable only through loopback or the dedicated Compose network. Do not configure a trust-all proxy value, and do not expose the direct API port while trusting broad client-network ranges.

## Configuration validation and diagnostics

Validate interpolation without starting containers:

```bash
docker compose --env-file .env.example config --quiet
docker compose --env-file .env config --quiet
```

The checked-in example contains non-secret placeholders so the first command succeeds. Those placeholders are not usable production credentials.

Inspect service state and logs with an explicit project name:

```bash
docker compose --project-name home-gallery --env-file .env ps --all
docker compose --project-name home-gallery --env-file .env logs --tail 100 server
docker compose --project-name home-gallery --env-file .env logs --tail 100 telegram-bot
```

Startup fails early when required secrets, Telegram IDs, ports, upload and download limits, or origins are invalid. The API health endpoint returns `503` with a `degraded` body when its database probe fails, so Compose marks the server and dependent web containers unhealthy. A web container is healthy only when it can reach the API through the private network.

## Security boundaries

- Treat the default HTTP endpoints as trusted-LAN services. Enable the supported TLS profile or use an authenticated private network before crossing an untrusted network; the one-time browser password exchange and ingestion bearer requests are otherwise sent in cleartext over HTTP.
- The empty CORS allowlist is the production default because gallery and administration traffic is same-origin through nginx. Use explicit same-site origins for split-origin development; explicit origins enable credentialed CORS for the administration cookie. `*` cannot support credentialed sessions and should not be used for an exposed deployment.
- Browser administration uses a bounded, short-lived, opaque HttpOnly session cookie. SameSite strictness and the required custom header protect cookie-authenticated mutations against CSRF. The TLS profile marks the cookie `Secure`, and authorization and cookie headers are redacted from API logs.
- The administration password is stored only as a salted scrypt hash, is never logged, and is never returned by the API. A rejected password consumes the same bounded authentication limit as any other failed credential. The API rejects missing or invalid credentials before reading upload bodies. It validates multipart counts and sizes, verifies image bytes, limits decoded pixels, applies EXIF orientation, and serves only normalized WebP and converted MP4 files with server-generated names.
- Telegram authorization occurs before file lookup or download. Both declared and streamed download sizes are bounded, and secrets are redacted from bot and API error logs.
- Containers run without added Linux capabilities, with read-only root filesystems and `no-new-privileges`. The web applications send a restrictive Content Security Policy and other defensive browser headers.
- Keep `.env` at mode `600`, rotate the BotFather and ingestion credentials and the administration password after suspected disclosure, and never paste them into issue, pull request, or diagnostic output.

The complete authorization, input, dependency, recovery, and MVP review is recorded in [VALIDATION.md](VALIDATION.md).

## Persistent data

The `home-gallery-data` Compose volume contains all state:

- `home-gallery.db` plus SQLite WAL files;
- normalized WebP photos, converted MP4 videos, preview thumbnails, and display variants;
- the original of each video that still waits for its conversion, as `<id>.source`;
- temporary upload files while a request is in progress.

The server container runs as UID/GID `1000`, has a read-only root filesystem, and can write only its data volume and temporary filesystem. The bot also runs as a non-root user. Web containers use unprivileged nginx on port `8080` inside the network.

Do not edit the volume while the API server is running. Do not copy only the SQLite file: metadata and referenced media must be backed up as one coordinated unit.

The administration password hash lives in that database, so a backup carries whichever password was in force when it was taken. Restoring an older backup restores that password along with the library; if it is not the current one, sign in with the older password or clear the row as described in [Recovering a forgotten administration password](#recovering-a-forgotten-administration-password).

## Backup

Run a local backup manually:

```bash
cd "$HOME/home-gallery/infra"
bash backup.sh
```

`backup.sh` records whether the server and bot are running, stops only those writers, archives the complete data volume, validates the tar archive, writes a SHA-256 checksum, and restores the previous service state. Gallery and administration pages may be briefly unavailable while the snapshot is taken. The restarted server can come back on a different address on the private network; the web containers resolve it per request and follow it within seconds. The script finishes by confirming that every web container that was running can reach the API again, and exits non-zero if one cannot, even though the archive is already complete.

Defaults can be changed for one invocation:

```bash
HOME_GALLERY_BACKUP_RETENTION_DAYS=30 \
HOME_GALLERY_BACKUP_RSYNC_TARGET=backup@example.net:/srv/backups/home-gallery \
bash backup.sh
```

Schedule it during a quiet period, for example:

```cron
30 3 * * * cd "$HOME/home-gallery/infra" && bash backup.sh >> /var/log/home-gallery-backup.log 2>&1
```

Keep at least one copy on another machine or storage device. Monitor failed cron jobs and periodically verify both the `.tar.gz` and `.sha256` files.

## Restore test and recovery

Restore accepts archives only from `HOME_GALLERY_BACKUP_DIR`. This prevents an accidental bind mount of an unrelated host path.

```bash
cd "$HOME/home-gallery/infra"
bash restore.sh "$HOME/home-gallery/infra/backups/home-gallery-20260801T030000Z.tar.gz"
```

The restore script verifies the checksum when present, rejects unsafe archive paths, requires `home-gallery.db`, records the currently running services, stops only this Compose project, and creates a `home-gallery-pre-restore-*` safety archive before replacing the volume contents. It then restores the previous service state and waits for health checks.

After every restore test:

1. open the administration media list and settings;
2. verify that a known item is present in `/api/playlist`;
3. load that item's `/media/{id}` URL;
4. upload and delete a disposable image;
5. retain the pre-restore safety archive until the result is accepted.

The repository automates this sequence with `npm run test:compose`: it starts an isolated test project, uploads an image, restarts the stack, backs it up, deletes it, restores it, and verifies metadata and bytes. It also converts two generated videos, and reads one of them through both web proxies with a client that pauses. The test project and volume are removed on completion.

The smoke test also verifies passwordless session creation, setting an administration password, the refusal of a missing or wrong one, cookie-authenticated reads, CSRF enforcement, logout, restart invalidation, ingestion and administration scope separation, visibility through both web proxies, an unauthenticated rejection, and a clean server exit after `SIGTERM`. Set `HOME_GALLERY_SMOKE_REPORT_RESOURCES=1` to include an idle CPU and memory snapshot in its output.

## Upgrade and rollback

The default-branch workflow publishes `latest` and immutable `sha-<12-character-commit>` tags. Pin the tag you want in the host `.env` before calling `deploy.sh`.

**Upgrading past the release that removed `HOME_GALLERY_ADMIN_TOKEN` leaves the administration application unprotected.** Compose no longer passes the variable, the server starts without it, and a panel that was credential-protected before the upgrade is open to the whole network afterwards; the only runtime signal is a `warn` line in the server log. Immediately after that upgrade, open the administration application, set a password from its Security panel, and delete the now-unused `HOME_GALLERY_ADMIN_TOKEN` and `HOME_GALLERY_ADMIN_TOKEN_PREVIOUS` lines from `.env`.

For a manual upgrade:

```bash
bash backup.sh
# Set HOME_GALLERY_IMAGE_TAG to latest or a selected sha-* tag in .env.
bash deploy.sh
```

For an application rollback, choose a previously published tag without modifying the volume:

```bash
# In .env:
HOME_GALLERY_IMAGE_TAG=sha-0123456789ab

bash deploy.sh
```

Always take a backup before upgrading. A future release may include a database migration that older application code cannot read. In that case, restore the backup made immediately before the upgrade as well as pinning the older image tag.

### Upgrading to the release that stores videos

- **Displays:** this release stores, converts, and serves videos, but its gallery does not play them yet; that comes with [issue #130](https://github.com/mateuszsikora/home-gallery/issues/130). Reload each display once after upgrading to a release that includes it. Until then, a gallery page keeps showing photos, including new ones, but no videos.
- **Rollback:** an older image cannot read video records. Before you pin an older tag, delete every video in the administration application, or restore the backup made before the upgrade.
- **Restarts and backups:** a conversion that is interrupted by a restart, an upgrade, or `backup.sh` starts over afterwards, as often as needed. Only a server that dies three times while converting the same video, for example because it runs out of memory, gives that video up.

A video whose preview file is missing gets a new one at the next start, like a photograph does. To have all previews made again, stop the server and remove `*.thumb.webp`.

### Background work after an upgrade

The first start after upgrading past the release that introduced administration previews generates a preview derivative for every photograph already stored. The pass runs in the background, one photograph at a time, so the server answers requests throughout it and logs `Administration thumbnail backfill finished` when it is done. Until a photograph has its derivative, its administration card loads the full image as before. An interrupted pass resumes on the next start. Ten failures in a row — a full volume, an unwritable media directory — abandon the pass with `Giving up on administration thumbnails after repeated failures` rather than logging one line per photograph; fix the storage and restart.

Display images use a separate background worker, with one encode at a time for both startup backfill and newly uploaded photos. It generates up to three derivatives per photograph, with longest edges of 1280, 1920, and 2560 pixels; bounds equal to or larger than the source are skipped. The full-resolution normalized image is retained. Startup snapshots the library, each missing size is attempted once, and completed files are reused. An encoding/storage failure stops work on that photograph; ten consecutive failed photographs suspend generation until restart. Fix storage errors before restarting. Upload acceptance and playback do not depend on generation success, and no request triggers resizing.

Files named `<id>.display-v1-<edge>.webp` live alongside the normalized images in `media/`. Backup and restore already archive that complete directory, including these files. Deleting a media item removes its variants; a concurrent encode checks for deletion before and after publication. Missing derivatives are regenerated on restart without re-uploading. To reclaim derivative storage, stop the server before removing only `*.display-v1-*.webp`; startup will recreate them. Do not modify variant bytes in place: the URL and immutable ETag identify the v1 recipe, which future recipe changes must version. Failed deletion is logged for operator cleanup. Capacity planning must include up to three additional WebP files per photo (at most about 11.9 million extra pixels for a square source, fewer for other aspect ratios); actual compressed bytes depend on content. See [policy and measurements](DISPLAY_VARIANTS.md).

### Upgrading to the two-image release

Releases before the one that closed [#112](https://github.com/mateuszsikora/home-gallery/issues/112) were published as four images: `home-gallery-server`, `home-gallery-telegram-bot`, `home-gallery-gallery`, and `home-gallery-admin`. From that release on, only `home-gallery-app` and `home-gallery-web` receive new tags. Both still carry the same `sha-<12-character-commit>` and `latest` tags, so one `HOME_GALLERY_IMAGE_TAG` still pins the whole stack. The old packages keep the tags they already have and are not deleted, so earlier releases stay available for rollback.

The image names live in `docker-compose.yml`, not in `.env`, so raising the tag alone does not cross this boundary: with the old Compose file, a newer tag points at old image names that never receive it, and the pull fails. Replace the deployment directory's `docker-compose.yml` with the one from the release you deploy. If you maintain your own copy of the Compose file instead, make these changes to it:

| Service        | Image                                            | Also set                                                                   |
| -------------- | ------------------------------------------------ | -------------------------------------------------------------------------- |
| `server`       | `home-gallery-server` → `home-gallery-app`       | `working_dir: /app/apps/server`, `command: ['node', 'dist/main.js']`       |
| `telegram-bot` | `home-gallery-telegram-bot` → `home-gallery-app` | `working_dir: /app/apps/telegram-bot`, `command: ['node', 'dist/main.js']` |
| `gallery`      | `home-gallery-gallery` → `home-gallery-web`      | `environment: HOME_GALLERY_WEB_BUNDLE: gallery`                            |
| `admin`        | `home-gallery-admin` → `home-gallery-web`        | `environment: HOME_GALLERY_WEB_BUNDLE: admin`                              |

Service names, ports, the volume, the network, health checks, and container hardening are unchanged, so the TLS profile, `backup.sh`, and `restore.sh` need nothing. A `build:` section that names `target: server`, `telegram-bot`, `gallery`, or `admin` must name `target: app` or `target: web` instead. Without `HOME_GALLERY_WEB_BUNDLE`, a web container refuses to start and logs `HOME_GALLERY_WEB_BUNDLE must be gallery or admin`. The `working_dir` and `command` entries match the image's defaults for the server; set them for both services anyway, because without them the bot container runs the API server instead of the bot.

A tag from before the two-image release exists only under the four old image names. To roll back across that boundary, restore the `docker-compose.yml` that the older release shipped with as well as setting its tag: the current Compose file asks for `home-gallery-app` and `home-gallery-web`, which never received that tag. Rolling forward again means putting the current Compose file back.

## Continuous integration

On every successful push to `main`, CI:

1. runs formatting, linting, type checking, unit tests, builds, and the Compose smoke test;
2. publishes the two GHCR images, `home-gallery-app` and `home-gallery-web`, for `linux/amd64` as `latest` and `sha-*`.

Image publishing uses the job-scoped `GITHUB_TOKEN`, so it needs no additional secrets.

CI does not deliver those images to a host. Deployment is a separate, operator-driven step: pull the chosen tag on the deployment host and run `deploy.sh` as described in [First installation](#first-installation) and [Upgrade and rollback](#upgrade-and-rollback).

## Capacity and routine operations

Each photo occupies two files: the normalized WebP image the gallery plays, and a preview derivative of at most 480 pixels on its longest edge that the administration panel lists. Normalized images are often smaller than camera originals, but capacity depends heavily on resolution and content; the derivative adds roughly 20–60 KB per photo, which is a small fraction of the image it belongs to. `HOME_GALLERY_MAX_STORED_FILES` counts photographs and videos rather than files on disk, and includes videos that are waiting for conversion or have failed it.

Videos need far more space than photos. The bitrate is capped at about 6 Mbit/s, so a 10-minute video at that ceiling takes about 450 MB. Every daily backup contains it again: with backups kept for the default 14 days, that one video adds over 6 GB. While a video is being converted, its original and the unfinished result exist side by side; the original is removed afterwards. Lower `HOME_GALLERY_BACKUP_RETENTION_DAYS` if the backup disk is small. Establish a baseline after importing a representative batch:

```bash
docker system df -v
docker volume inspect home-gallery_home-gallery-data
du -sh "$HOME/home-gallery/infra/backups"
```

Reserve enough space for the live volume, at least one full local backup, temporary restore staging, container images, and normal filesystem headroom. A practical minimum is more than twice the measured live data size plus image storage; add alerting before the filesystem reaches 80% utilization. Adjust `HOME_GALLERY_MAX_STORED_FILES` and the [upload size limit](#upload-size-limit) to the host's budget.

Routine checks should cover:

- `GET /health` and all four Compose health states;
- backup age and checksum verification;
- free disk and inode capacity;
- repeated bot/API errors in logs;
- availability of a known immutable rollback tag;
- a scheduled restore exercise on an isolated host.

## Troubleshooting

- **Compose reports a missing variable:** replace every credential placeholder and re-run `docker compose ... config --quiet`.
- **The deploy script rejects `.env`:** run `chmod 600 .env`.
- **The gallery or admin is unhealthy:** check the server health and the private `home-gallery` network first; both web health endpoints proxy the API. The web containers resolve `server` through Docker's DNS on every request, caching the answer for 10 seconds, so a server that came back on a new address is picked up without restarting them. They also set `ndots:1`, which makes Docker answer an unknown bare `server` itself instead of forwarding it to your LAN's DNS while the server container is absent. A web log may name the old `upstream` address for those few seconds after a move. If it keeps doing so, check the image with `docker exec <web-container> grep -n 'resolver 127.0.0.11' /etc/nginx/conf.d/default.conf`; no match means the image predates that behavior, so upgrade it.
- **A web container exits at start with `HOME_GALLERY_WEB_BUNDLE must be gallery or admin`:** its Compose service does not say which bundle to serve. Use the repository's `docker-compose.yml`, or add the setting as described in [Upgrading to the two-image release](#upgrading-to-the-two-image-release).
- **An upload is refused with `413`:** if the answer is JSON with the code `payload_too_large`, the file is above the [upload size limit](#upload-size-limit), and the message names the limit in force. Any other `413` comes from a proxy in front of the server, so raise the request size limit of that proxy; the administration application says which of the two it was. A value saved in the administration application overrides `HOME_GALLERY_MAX_UPLOAD_BYTES`, so changing only the variable has no effect until you restore the server default there.
- **A video never appears:** read its status in `GET /api/media`, and search the server log for `Could not convert a video`. One that is still `processing` waits for its turn or for a slow host; [VALIDATION.md](VALIDATION.md#video-conversion-time) shows how to measure yours.
- **A Telegram video stays in the chat as being processed:** if the administration application shows it as converted or failed, the bot restarted during the conversion; see [Videos from Telegram](#videos-from-telegram).
- **The server cannot write data:** inspect volume ownership and confirm the container still runs as UID/GID `1000`.
- **The bot exits:** validate the BotFather token and the ingestion credential, then inspect bot logs.
- **A contributor is stuck waiting:** confirm their request is listed under **Contributors** in the administration application and approve it there; the bot reports every contact it could not register.
- **An image pull fails:** the packages are public and need no login, so confirm the host's outbound HTTPS access to `ghcr.io` and that the requested `HOME_GALLERY_IMAGE_TAG` exists.
- **A deployment fails:** leave any other Compose project untouched, inspect `docker compose --project-name home-gallery ... ps --all`, correct the cause, and rerun `deploy.sh`.
- **A restore fails health checks:** inspect server logs, keep the automatically generated pre-restore archive, and restore the last known-good archive.
