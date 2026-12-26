#!/usr/bin/env bash

set -Eeuo pipefail

REPOSITORY_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
TEMP_DIR=$(mktemp -d)
PROJECT_NAME="home-gallery-smoke-$RANDOM"
INGESTION_TOKEN=compose-smoke-ingestion-token-0123456789abcd
ADMIN_PASSWORD=compose-smoke-administration-password

export HOME_GALLERY_INGESTION_TOKEN=$INGESTION_TOKEN
export HOME_GALLERY_TELEGRAM_BOT_TOKEN=123456789:compose_smoke_token_1234567890
export HOME_GALLERY_GALLERY_PORT=${HOME_GALLERY_SMOKE_GALLERY_PORT:-33110}
export HOME_GALLERY_ADMIN_PORT=${HOME_GALLERY_SMOKE_ADMIN_PORT:-33111}
export HOME_GALLERY_API_PORT=${HOME_GALLERY_SMOKE_API_PORT:-33112}
export HOME_GALLERY_BACKUP_DIR=$TEMP_DIR/backups
# .env.example allows 25 MiB, which the large video below exceeds.
export HOME_GALLERY_MAX_UPLOAD_BYTES=134217728
export HOME_GALLERY_COMPOSE_PROJECT=$PROJECT_NAME
export HOME_GALLERY_ENV_FILE=$REPOSITORY_ROOT/.env.example

dc() {
  docker compose \
    --project-name "$PROJECT_NAME" \
    --env-file "$REPOSITORY_ROOT/.env.example" \
    --file "$REPOSITORY_ROOT/docker-compose.yml" \
    "$@"
}

# Containers started outside Compose to hold network addresses; they have to go
# before `down` can remove the network.
ADDRESS_PLACEHOLDERS=()
remove_address_placeholders() {
  if ((${#ADDRESS_PLACEHOLDERS[@]} > 0)); then
    docker rm --force "${ADDRESS_PLACEHOLDERS[@]}" >/dev/null 2>&1 || true
    ADDRESS_PLACEHOLDERS=()
  fi
}

cleanup() {
  local status=$?

  remove_address_placeholders
  if ((status != 0)); then
    dc ps --all || true
    dc logs --tail 100 server gallery admin 2>&1 || true
  fi

  dc down --volumes --timeout 10 >/dev/null 2>&1 || true
  rm -rf -- "$TEMP_DIR"
  exit "$status"
}

trap cleanup EXIT

mkdir -p "$HOME_GALLERY_BACKUP_DIR"

PROJECT_GUARD_OUTPUT=$(
  HOME_GALLERY_COMPOSE_PROJECT=unrelated-project \
    "$REPOSITORY_ROOT/infra/deploy.sh" 2>&1 || true
)
if ! grep -q 'Refusing to address non-Home-Gallery Compose project: unrelated-project' \
  <<<"$PROJECT_GUARD_OUTPUT"; then
  echo "ERROR: Deployment project isolation guard did not reject a foreign project." >&2
  exit 1
fi

dc config --quiet
UP_OPTIONS=(-d --wait --wait-timeout 180)
if [[ "${HOME_GALLERY_SMOKE_SKIP_BUILD:-0}" != "1" ]]; then
  UP_OPTIONS+=(--build)
fi
dc up "${UP_OPTIONS[@]}" server gallery admin

# The Telegram bot shares the server's image but cannot connect here without a
# real BotFather token. Run the service exactly as Compose defines it, with its
# own working directory and command, and a token that fails validation: the
# bot's own configuration error proves the container started the bot, with
# every module it imports, rather than the server or nothing at all.
if BOT_OUTPUT=$(dc run --rm --no-deps \
  --env HOME_GALLERY_TELEGRAM_BOT_TOKEN=invalid telegram-bot 2>&1); then
  echo "ERROR: The Telegram bot accepted an invalid token: $BOT_OUTPUT" >&2
  exit 1
fi
if ! grep -q 'Invalid Home Gallery Telegram bot configuration' <<<"$BOT_OUTPUT" ||
  ! grep -q 'HOME_GALLERY_TELEGRAM_BOT_TOKEN: Must be a valid Telegram bot token' \
    <<<"$BOT_OUTPUT"; then
  echo "ERROR: The telegram-bot service did not run the bot: $BOT_OUTPUT" >&2
  exit 1
fi

# Both web services run the same image; a missing or unknown bundle name must
# stop the container instead of serving an empty or wrong application.
for bundle in '' unknown; do
  if BUNDLE_OUTPUT=$(dc run --rm --no-deps \
    --env "HOME_GALLERY_WEB_BUNDLE=$bundle" gallery nginx -t 2>&1); then
    echo "ERROR: The web image accepted HOME_GALLERY_WEB_BUNDLE='$bundle'." >&2
    exit 1
  fi
  if ! grep -q 'HOME_GALLERY_WEB_BUNDLE must be gallery or admin' <<<"$BUNDLE_OUTPUT"; then
    echo "ERROR: The web image did not explain its refusal: $BUNDLE_OUTPUT" >&2
    exit 1
  fi
done

curl --fail --silent --show-error "http://127.0.0.1:$HOME_GALLERY_API_PORT/health" |
  grep -q '"status":"ok"'
curl --fail --silent --show-error "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/" |
  grep -q '<title>Home Gallery</title>'
curl --fail --silent --show-error --head \
  "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/" |
  grep -qi '^content-security-policy:'
curl --fail --silent --show-error "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/" |
  grep -q '<title>Home Gallery Admin</title>'

open_admin_session() {
  # Usage: open_admin_session <cookie-jar> [password]
  local jar=$1
  local password=${2:-}
  local payload='{}'

  if [[ -n "$password" ]]; then
    payload="{\"password\":\"$password\"}"
  fi

  curl --silent --show-error --output "$TEMP_DIR/session-body.json" \
    --write-out '%{http_code}' \
    --cookie-jar "$jar" \
    --request POST \
    --header 'X-Home-Gallery-CSRF: 1' \
    --header 'Content-Type: application/json' \
    --data "$payload" \
    "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/admin/session"
}

AUTH_STATUS_RESPONSE=$(curl --fail --silent --show-error \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/admin/auth")
if ! grep -q '"passwordConfigured":false' <<<"$AUTH_STATUS_RESPONSE"; then
  echo "ERROR: A fresh gallery reported a configured password: $AUTH_STATUS_RESPONSE" >&2
  exit 1
fi
# The Compose default leaves browser uploads off, and the administration app
# hides its upload control on the strength of this field alone.
if ! grep -q '"administrationUploadsEnabled":false' <<<"$AUTH_STATUS_RESPONSE"; then
  echo "ERROR: The default deployment advertised browser uploads: $AUTH_STATUS_RESPONSE" >&2
  exit 1
fi

SESSION_COOKIE_JAR=$TEMP_DIR/admin-session.cookies
SESSION_STATUS=$(open_admin_session "$SESSION_COOKIE_JAR")
if [[ "$SESSION_STATUS" != "201" ]]; then
  echo "ERROR: Passwordless administration session received $SESSION_STATUS." >&2
  exit 1
fi
if ! grep -q '"expiresAt"' "$TEMP_DIR/session-body.json"; then
  echo "ERROR: Administration session response has no expiry." >&2
  exit 1
fi
if ! grep -q 'home_gallery_admin_session' "$SESSION_COOKIE_JAR"; then
  echo "ERROR: Administration session cookie was not stored." >&2
  exit 1
fi

MISSING_SESSION_CSRF_STATUS=$(curl --silent --output /dev/null \
  --write-out '%{http_code}' \
  --request POST \
  --header 'Content-Type: application/json' \
  --data '{}' \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/admin/session")
if [[ "$MISSING_SESSION_CSRF_STATUS" != "403" ]]; then
  echo "ERROR: Session creation without CSRF received $MISSING_SESSION_CSRF_STATUS." >&2
  exit 1
fi

curl --fail --silent --show-error \
  --cookie "$SESSION_COOKIE_JAR" \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media" |
  grep -q '"items"'
MISSING_CSRF_STATUS=$(curl --silent --output /dev/null --write-out '%{http_code}' \
  --cookie "$SESSION_COOKIE_JAR" \
  --request PATCH \
  --header 'Content-Type: application/json' \
  --data '{"slideDurationMs":3000}' \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/settings")
if [[ "$MISSING_CSRF_STATUS" != "403" ]]; then
  echo "ERROR: Cookie mutation without CSRF header received $MISSING_CSRF_STATUS." >&2
  exit 1
fi
curl --fail --silent --show-error \
  --cookie "$SESSION_COOKIE_JAR" \
  --request PATCH \
  --header 'X-Home-Gallery-CSRF: 1' \
  --header 'Content-Type: application/json' \
  --data '{"slideDurationMs":3000}' \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/settings" |
  grep -q '"slideDurationMs":3000'
curl --fail --silent --show-error \
  --cookie "$SESSION_COOKIE_JAR" \
  --cookie-jar "$SESSION_COOKIE_JAR" \
  --request DELETE \
  --header 'X-Home-Gallery-CSRF: 1' \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/admin/session"
LOGGED_OUT_STATUS=$(curl --silent --output /dev/null --write-out '%{http_code}' \
  --cookie "$SESSION_COOKIE_JAR" \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media")
if [[ "$LOGGED_OUT_STATUS" != "401" ]]; then
  echo "ERROR: Logged-out administration session received $LOGGED_OUT_STATUS." >&2
  exit 1
fi

# From here on the gallery is password protected, which is the state a finished
# installation is expected to be left in.
SESSION_STATUS=$(open_admin_session "$SESSION_COOKIE_JAR")
if [[ "$SESSION_STATUS" != "201" ]]; then
  echo "ERROR: Reopening a passwordless session received $SESSION_STATUS." >&2
  exit 1
fi
curl --fail --silent --show-error --output /dev/null \
  --cookie "$SESSION_COOKIE_JAR" \
  --request PUT \
  --header 'X-Home-Gallery-CSRF: 1' \
  --header 'Content-Type: application/json' \
  --data "{\"newPassword\":\"$ADMIN_PASSWORD\"}" \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/admin/password"

AUTH_STATUS_RESPONSE=$(curl --fail --silent --show-error \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/admin/auth")
if ! grep -q '"passwordConfigured":true' <<<"$AUTH_STATUS_RESPONSE"; then
  echo "ERROR: The configured password was not published: $AUTH_STATUS_RESPONSE" >&2
  exit 1
fi

NO_PASSWORD_STATUS=$(open_admin_session "$TEMP_DIR/rejected.cookies")
if [[ "$NO_PASSWORD_STATUS" != "401" ]]; then
  echo "ERROR: A session without the password received $NO_PASSWORD_STATUS." >&2
  exit 1
fi
WRONG_PASSWORD_STATUS=$(open_admin_session "$TEMP_DIR/rejected.cookies" 'not-the-password')
if [[ "$WRONG_PASSWORD_STATUS" != "401" ]]; then
  echo "ERROR: A wrong password received $WRONG_PASSWORD_STATUS." >&2
  exit 1
fi
SESSION_STATUS=$(open_admin_session "$SESSION_COOKIE_JAR" "$ADMIN_PASSWORD")
if [[ "$SESSION_STATUS" != "201" ]]; then
  echo "ERROR: The correct password received $SESSION_STATUS." >&2
  exit 1
fi
if grep -q "$ADMIN_PASSWORD" "$TEMP_DIR/session-body.json"; then
  echo "ERROR: The administration password was echoed by the API." >&2
  exit 1
fi
if grep -q "$ADMIN_PASSWORD" "$SESSION_COOKIE_JAR"; then
  echo "ERROR: The administration password leaked into the cookie jar." >&2
  exit 1
fi

REMOVE_MISSING_STATUS=$(curl --silent --output /dev/null --write-out '%{http_code}' \
  --cookie "$SESSION_COOKIE_JAR" \
  --request DELETE \
  --header 'X-Home-Gallery-CSRF: 1' \
  --header 'Content-Type: application/json' \
  --data '{"currentPassword":"not-the-password"}' \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/admin/password")
if [[ "$REMOVE_MISSING_STATUS" != "403" ]]; then
  echo "ERROR: Removing with a wrong password received $REMOVE_MISSING_STATUS." >&2
  exit 1
fi

printf '%s' 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' |
  openssl base64 -d -A >"$TEMP_DIR/smoke.png"

ADMIN_UPLOAD_STATUS=$(curl --silent --output /dev/null --write-out '%{http_code}' \
  --cookie "$SESSION_COOKIE_JAR" \
  --header 'X-Home-Gallery-CSRF: 1' \
  --form "file=@$TEMP_DIR/smoke.png;type=image/png" \
  --form 'originalFilename=smoke.png' \
  --form 'source=admin' \
  "http://127.0.0.1:$HOME_GALLERY_API_PORT/api/media")
# 403, never 401: the session is valid, and 401 is what tells the
# administration app that a session expired.
if [[ "$ADMIN_UPLOAD_STATUS" != "403" ]]; then
  echo "ERROR: Administration session received $ADMIN_UPLOAD_STATUS from the ingestion-only route." >&2
  exit 1
fi

UPLOAD_RESPONSE=$(curl --fail --silent --show-error \
  --header "Authorization: Bearer $INGESTION_TOKEN" \
  --form "file=@$TEMP_DIR/smoke.png;type=image/png" \
  --form 'originalFilename=smoke.png' \
  --form 'source=api' \
  "http://127.0.0.1:$HOME_GALLERY_API_PORT/api/media")
MEDIA_ID=$(printf '%s' "$UPLOAD_RESPONSE" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')

if [[ -z "$MEDIA_ID" ]]; then
  echo "ERROR: Upload response did not contain a media ID: $UPLOAD_RESPONSE" >&2
  exit 1
fi

curl --fail --silent --show-error \
  "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/api/playlist" |
  grep -q "$MEDIA_ID"
ADMIN_MEDIA_RESPONSE=$(curl --fail --silent --show-error \
  --cookie "$SESSION_COOKIE_JAR" \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media")
if ! grep -q "$MEDIA_ID" <<<"$ADMIN_MEDIA_RESPONSE"; then
  echo "ERROR: Uploaded media was not visible through the admin API proxy." >&2
  exit 1
fi
INGESTION_ADMIN_STATUS=$(curl --silent --output /dev/null --write-out '%{http_code}' \
  --header "Authorization: Bearer $INGESTION_TOKEN" \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media")
if [[ "$INGESTION_ADMIN_STATUS" != "401" ]]; then
  echo "ERROR: Ingestion credential received $INGESTION_ADMIN_STATUS from an administration route." >&2
  exit 1
fi
UNAUTHORIZED_STATUS=$(curl --silent --output /dev/null --write-out '%{http_code}' \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media")
if [[ "$UNAUTHORIZED_STATUS" != "401" ]]; then
  echo "ERROR: Admin API proxy returned $UNAUTHORIZED_STATUS without a session." >&2
  exit 1
fi
curl --fail --silent --show-error \
  --cookie "$SESSION_COOKIE_JAR" \
  --request PATCH \
  --header 'X-Home-Gallery-CSRF: 1' \
  --header 'Content-Type: application/json' \
  --data '{"slideDurationMs":2500}' \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/settings" |
  grep -q '"slideDurationMs":2500'
curl --fail --silent --show-error \
  "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/api/playlist" |
  grep -q '"slideDurationMs":2500'
curl --fail --silent --show-error \
  --output /dev/null \
  "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/media/$MEDIA_ID"

# The administration cards load previews through this route, so the proxy has to
# pass both it and the validator the browser revalidates with.
THUMBNAIL_HEADERS=$(curl --fail --silent --show-error \
  --dump-header - --output /dev/null \
  --cookie "$SESSION_COOKIE_JAR" \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media/$MEDIA_ID/thumbnail")
if ! grep -qi '^cache-control: *private, no-cache' <<<"$THUMBNAIL_HEADERS"; then
  echo "ERROR: Administration preview was not marked private and revalidated." >&2
  exit 1
fi
THUMBNAIL_ETAG=$( (grep -i '^etag:' <<<"$THUMBNAIL_HEADERS" || true) | tr -d '\r' | cut -d' ' -f2)
if [[ -z "$THUMBNAIL_ETAG" ]]; then
  echo "ERROR: Administration preview carried no ETag to revalidate with." >&2
  exit 1
fi
REVALIDATED_STATUS=$(curl --silent --output /dev/null --write-out '%{http_code}' \
  --cookie "$SESSION_COOKIE_JAR" \
  --header "If-None-Match: $THUMBNAIL_ETAG" \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media/$MEDIA_ID/thumbnail")
if [[ "$REVALIDATED_STATUS" != "304" ]]; then
  echo "ERROR: Administration preview answered $REVALIDATED_STATUS instead of revalidating." >&2
  exit 1
fi
# 404, never 401: a preview route tells an unauthenticated caller nothing about
# which identifiers exist.
ANONYMOUS_THUMBNAIL_STATUS=$(curl --silent --output /dev/null --write-out '%{http_code}' \
  --header "If-None-Match: $THUMBNAIL_ETAG" \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media/$MEDIA_ID/thumbnail")
if [[ "$ANONYMOUS_THUMBNAIL_STATUS" != "404" ]]; then
  echo "ERROR: Administration preview answered $ANONYMOUS_THUMBNAIL_STATUS without a session." >&2
  exit 1
fi

# Videos. The server image brings ffmpeg, so it also generates the clips. They go
# through the data volume, because /tmp in the container is too small for them.
create_clip() {
  # Usage: create_clip <file> <ffmpeg argument>...
  local target=$1
  shift

  dc exec -T server ffmpeg -v error -nostdin -y -f lavfi "$@" \
    -c:v libx264 -preset ultrafast -pix_fmt yuv420p \
    /var/lib/home-gallery/smoke-clip.mp4
  dc exec -T server cat /var/lib/home-gallery/smoke-clip.mp4 >"$target"
  dc exec -T server rm /var/lib/home-gallery/smoke-clip.mp4
}

upload_clip() {
  # Usage: upload_clip <file>; prints the media ID
  local status id

  status=$(curl --silent --show-error --output "$TEMP_DIR/video-body.json" \
    --write-out '%{http_code}' \
    --header "Authorization: Bearer $INGESTION_TOKEN" \
    --form "file=@$1;type=video/mp4" \
    --form 'originalFilename=smoke.mp4' \
    --form 'source=api' \
    "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media")
  id=$(sed -n 's/.*"id":"\([^"]*\)".*/\1/p' "$TEMP_DIR/video-body.json")
  if [[ "$status" != "202" || -z "$id" ]]; then
    echo "ERROR: Video upload received $status: $(cat "$TEMP_DIR/video-body.json")" >&2
    return 1
  fi
  printf '%s' "$id"
}

wait_for_video() {
  # Usage: wait_for_video <media-id>
  local deadline=$((SECONDS + 600)) response

  while ((SECONDS < deadline)); do
    response=$(curl --fail --silent --show-error \
      --header "Authorization: Bearer $INGESTION_TOKEN" \
      "http://127.0.0.1:$HOME_GALLERY_API_PORT/api/media/$1/status")
    case $response in
      *'"status":"ready"'*) return 0 ;;
      *'"status":"processing"'*) sleep 1 ;;
      *) break ;;
    esac
  done

  echo "ERROR: The video was not converted: $response" >&2
  return 1
}

create_clip "$TEMP_DIR/clip.mp4" -i 'testsrc2=s=320x180:r=10:d=2'
VIDEO_ID=$(upload_clip "$TEMP_DIR/clip.mp4")
wait_for_video "$VIDEO_ID"

RANGE_HEADERS=$(curl --fail --silent --show-error \
  --dump-header - --output "$TEMP_DIR/range.bin" \
  --header 'Range: bytes=0-99' \
  "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/media/$VIDEO_ID")
if ! grep -q '^HTTP/1.1 206' <<<"$RANGE_HEADERS" ||
  ! grep -qi '^content-range: bytes 0-99/' <<<"$RANGE_HEADERS" ||
  [[ "$(wc -c <"$TEMP_DIR/range.bin" | tr -d ' ')" != "100" ]]; then
  echo "ERROR: The gallery proxy did not pass a byte range: $RANGE_HEADERS" >&2
  exit 1
fi
curl --fail --silent --show-error --output /dev/null \
  "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/media/$VIDEO_ID/poster"
PLAYLIST_WITHOUT_VIDEO=$(curl --fail --silent --show-error \
  "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/api/playlist")
if grep -q "$VIDEO_ID" <<<"$PLAYLIST_WITHOUT_VIDEO"; then
  echo "ERROR: The playlist offered a video to a gallery that did not ask." >&2
  exit 1
fi
curl --fail --silent --show-error \
  "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/api/playlist?include=video" |
  grep -q "$VIDEO_ID"

# A player that pauses must still receive the whole file. With buffering on,
# nginx reads ahead into its 16 MB /tmp and drops the connection when that is
# full. Network buffers hold several megabytes on top, so only a much larger
# file shows it, and only noise stays large when converted.
MINIMUM_LARGE_VIDEO_BYTES=$((40 * 1024 * 1024))
create_clip "$TEMP_DIR/noise.mp4" \
  -i 'color=gray:s=640x360:r=30:d=70,noise=alls=100:allf=t+u' -b:v 8M
LARGE_VIDEO_ID=$(upload_clip "$TEMP_DIR/noise.mp4")
wait_for_video "$LARGE_VIDEO_ID"
LARGE_VIDEO_BYTES=$(dc exec -T server \
  stat -c %s "/var/lib/home-gallery/media/$LARGE_VIDEO_ID.mp4" | tr -d '\r')
if ((LARGE_VIDEO_BYTES < MINIMUM_LARGE_VIDEO_BYTES)); then
  echo "ERROR: Test precondition failed: the large video has only $LARGE_VIDEO_BYTES bytes." >&2
  exit 1
fi

open_admin_session "$SESSION_COOKIE_JAR" "$ADMIN_PASSWORD" >/dev/null
for url in \
  "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/media/$LARGE_VIDEO_ID" \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media/$LARGE_VIDEO_ID/content"; do
  # Nothing reads the pipe while `sleep` runs, so curl stops reading as well.
  RECEIVED_BYTES=$( (curl --silent --no-buffer --cookie "$SESSION_COOKIE_JAR" "$url" || true) |
    (sleep 8 && wc -c) | tr -d ' ')
  if [[ "$RECEIVED_BYTES" != "$LARGE_VIDEO_BYTES" ]]; then
    echo "ERROR: A paused client received $RECEIVED_BYTES of $LARGE_VIDEO_BYTES bytes from $url." >&2
    exit 1
  fi
done

# Keeps the backup below small.
curl --fail --silent --show-error \
  --cookie "$SESSION_COOKIE_JAR" \
  --request DELETE \
  --header 'X-Home-Gallery-CSRF: 1' \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media/$LARGE_VIDEO_ID"
STORED_FILES=$(dc exec -T server ls /var/lib/home-gallery/media)
if grep -q "$LARGE_VIDEO_ID" <<<"$STORED_FILES"; then
  echo "ERROR: Deleting a video left files behind." >&2
  exit 1
fi

if [[ "${HOME_GALLERY_SMOKE_REPORT_RESOURCES:-0}" == "1" ]]; then
  echo "Idle container resource snapshot:"
  RESOURCE_CONTAINERS=($(dc ps --quiet server gallery admin))
  docker stats --no-stream \
    --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' \
    "${RESOURCE_CONTAINERS[@]}"
fi

open_admin_session "$SESSION_COOKIE_JAR" "$ADMIN_PASSWORD" >/dev/null

dc stop --timeout 15 server
SERVER_CONTAINER_ID=$(dc ps --all --quiet server)
SERVER_EXIT_CODE=$(docker inspect --format '{{.State.ExitCode}}' "$SERVER_CONTAINER_ID")
if [[ "$SERVER_EXIT_CODE" != "0" ]]; then
  echo "ERROR: Server exited with $SERVER_EXIT_CODE after SIGTERM." >&2
  exit 1
fi
dc up -d --wait --wait-timeout 120 server
curl --fail --silent --show-error \
  "http://127.0.0.1:$HOME_GALLERY_API_PORT/api/playlist" |
  grep -q "$MEDIA_ID"
RESTARTED_SESSION_STATUS=$(curl --silent --output /dev/null --write-out '%{http_code}' \
  --cookie "$SESSION_COOKIE_JAR" \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media")
if [[ "$RESTARTED_SESSION_STATUS" != "401" ]]; then
  echo "ERROR: Administration session survived a server restart." >&2
  exit 1
fi

# A restarted server can come back on a different address: Docker hands a
# starting container the lowest free address on the network. The web
# containers must follow it without being restarted themselves.
container_address() {
  docker inspect --format \
    '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"
}

wait_for_proxied_health() {
  # Usage: wait_for_proxied_health <port> <name>
  for _ in $(seq 1 30); do
    if curl --fail --silent --max-time 5 --output /dev/null \
      "http://127.0.0.1:$1/health"; then
      return 0
    fi
    sleep 1
  done

  echo "ERROR: $2 did not reach the API after the server changed address." >&2
  return 1
}

SERVER_CONTAINER_ID=$(dc ps --quiet server)
SERVER_NETWORK=$(docker inspect --format \
  '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}' \
  "$SERVER_CONTAINER_ID")
OLD_SERVER_ADDRESS=$(container_address "$SERVER_CONTAINER_ID")
read -r -a WEB_CONTAINER_IDS <<<"$(dc ps --quiet gallery admin | tr '\n' ' ')"
WEB_CONTAINERS_BEFORE=$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' \
  "${WEB_CONTAINER_IDS[@]}" | sort)
# Without an explicit ndots option, Docker forwards the bare name `server` to
# the host's resolvers whenever the server container is absent. This checks the
# option is in effect; proving Docker then keeps the name local would need a
# fake upstream DNS, which was verified by hand (see pull request #111).
for service in gallery admin; do
  if ! dc exec -T "$service" grep -Eq '^options( .*)? ndots:1( |$)' /etc/resolv.conf; then
    echo "ERROR: $service may forward the server's name to external DNS." >&2
    exit 1
  fi
done

dc stop --timeout 15 server

# The static application keeps loading while the API is gone.
curl --fail --silent --show-error "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/" |
  grep -q '<title>Home Gallery</title>'

# Occupy the freed address so the server cannot get it back. Run more than one
# placeholder if a lower address was free.
for _ in $(seq 1 8); do
  PLACEHOLDER_ID=$(docker run --detach --rm --platform linux/amd64 \
    --network "$SERVER_NETWORK" alpine:3.23 sleep 600)
  ADDRESS_PLACEHOLDERS+=("$PLACEHOLDER_ID")
  if [[ "$(container_address "$PLACEHOLDER_ID")" == "$OLD_SERVER_ADDRESS" ]]; then
    break
  fi
done

dc up -d --wait --wait-timeout 120 server
NEW_SERVER_ADDRESS=$(container_address "$(dc ps --quiet server)")
if [[ "$NEW_SERVER_ADDRESS" == "$OLD_SERVER_ADDRESS" ]]; then
  echo "ERROR: Test precondition failed: the server kept $OLD_SERVER_ADDRESS." >&2
  exit 1
fi
echo "Server moved from $OLD_SERVER_ADDRESS to $NEW_SERVER_ADDRESS."

wait_for_proxied_health "$HOME_GALLERY_GALLERY_PORT" 'The gallery'
wait_for_proxied_health "$HOME_GALLERY_ADMIN_PORT" 'The administration application'
curl --fail --silent --show-error \
  "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/api/playlist" |
  grep -q "$MEDIA_ID"
curl --fail --silent --show-error \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/admin/auth" |
  grep -q '"passwordConfigured":true'

read -r -a WEB_CONTAINER_IDS <<<"$(dc ps --quiet gallery admin | tr '\n' ' ')"
WEB_CONTAINERS_AFTER=$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' \
  "${WEB_CONTAINER_IDS[@]}" | sort)
if [[ "$WEB_CONTAINERS_AFTER" != "$WEB_CONTAINERS_BEFORE" ]]; then
  echo "ERROR: A web container was restarted or recreated during the test." >&2
  exit 1
fi
remove_address_placeholders

"$REPOSITORY_ROOT/infra/backup.sh"
BACKUP_PATH=$(find "$HOME_GALLERY_BACKUP_DIR" -maxdepth 1 \
  -name 'home-gallery-*.tar.gz' ! -name '*pre-restore*' | head -n 1)

open_admin_session "$SESSION_COOKIE_JAR" "$ADMIN_PASSWORD" >/dev/null
curl --fail --silent --show-error \
  --cookie "$SESSION_COOKIE_JAR" \
  --request DELETE \
  --header 'X-Home-Gallery-CSRF: 1' \
  "http://127.0.0.1:$HOME_GALLERY_API_PORT/api/media/$MEDIA_ID"

"$REPOSITORY_ROOT/infra/restore.sh" "$BACKUP_PATH"
curl --fail --silent --show-error \
  "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/api/playlist" |
  grep -q "$MEDIA_ID"
curl --fail --silent --show-error \
  --output /dev/null \
  "http://127.0.0.1:$HOME_GALLERY_GALLERY_PORT/media/$MEDIA_ID"
# The restore restarts the server, so the studio has to sign in again with the
# password the backup carries.
open_admin_session "$SESSION_COOKIE_JAR" "$ADMIN_PASSWORD" >/dev/null
curl --fail --silent --show-error \
  --cookie "$SESSION_COOKIE_JAR" \
  "http://127.0.0.1:$HOME_GALLERY_ADMIN_PORT/api/media" |
  grep -q "$MEDIA_ID"

echo "Compose MVP integration, graceful shutdown, persistence, backup, and restore smoke test passed."
