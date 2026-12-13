#!/bin/sh
# Picks the static bundle this web container serves. The nginx image runs this
# from /docker-entrypoint.d before nginx starts, and stops the container if it
# fails. The root filesystem is read-only, so the choice goes to /tmp, which
# docker/web.conf includes; nginx refuses to start without that file.

set -eu

bundle=${HOME_GALLERY_WEB_BUNDLE:-}

case "$bundle" in
  gallery | admin) ;;
  *)
    echo "$0: ERROR: HOME_GALLERY_WEB_BUNDLE must be gallery or admin, not '$bundle'." >&2
    exit 1
    ;;
esac

printf 'root /usr/share/nginx/html/%s;\n' "$bundle" >/tmp/home-gallery-web-root.conf
echo "$0: Serving the $bundle bundle"
