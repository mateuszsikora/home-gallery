# MVP API Contracts

The shared runtime schemas and TypeScript types live in `@home-gallery/shared-types`. Browser applications and the Telegram bot should call the API through `@home-gallery/api-client` instead of duplicating request logic.

## Conventions

- Administration routes require the browser session cookie created by the session endpoint. Ingestion routes require `Authorization: Bearer <token>`; the ingestion token is never accepted in a URL. The two scopes are independent, and neither credential is accepted on the other's routes. A valid administration session offered on an ingestion route is refused with `403` and error code `administration_ingestion_disabled`, so it is never confused with the `401` that means the session expired.
- Cookie-authenticated `POST`, `PATCH`, and `DELETE` requests require `X-Home-Gallery-CSRF: 1`; a request without it is refused with `403` and error code `csrf_required`. Ingestion bearer clients do not need this header.
- JSON requests use `Content-Type: application/json` and JSON responses use `Content-Type: application/json`.
- Timestamps are ISO 8601 UTC strings.
- Media IDs are UUIDs. Pagination cursors are opaque and clients must return them unchanged.
- Normalized photos are served as `image/webp` and videos as `video/mp4`.
- A successful deletion returns `204 No Content`.
- JSON responses are sent with `Cache-Control: no-store`; normalized media bytes are immutable and are sent with a long-lived `Cache-Control` and an `ETag`.
- Rate-limited requests return HTTP `429`, error code `rate_limited`, and a `Retry-After` header in seconds. Public health, playlist, and content requests do not consume authentication or upload limits.

Every non-successful response uses this shape:

```json
{
  "error": {
    "code": "validation_failed",
    "message": "Invalid request",
    "issues": [
      {
        "path": "slideDurationMs",
        "message": "Must be at least 1000"
      }
    ]
  }
}
```

`issues` is optional. Consumers should branch on `error.code`; `message` is intended for people and may change. A status may carry more than one code. Every `403` this API raises names its cause — `invalid_password`, `administration_ingestion_disabled`, `csrf_required`, or `contributor_not_approved` — and a bare `forbidden` is left for a refusal the contract does not name. A consumer that acts on a specific cause must match its code, because the status alone does not identify one, and must treat an unrecognized code as a refusal it cannot explain. Codes are added over time, and `@home-gallery/api-client` validates the body against the code list it was built with, so a client older than the server discards the whole error body — message included — rather than reporting an unknown code. Ship the client and the server together.

## Routes

| Method   | Path                                          | Access        | Request                             | Successful response                  |
| -------- | --------------------------------------------- | ------------- | ----------------------------------- | ------------------------------------ |
| `GET`    | `/api/admin/auth`                             | Public        | None                                | Password state and upload capability |
| `POST`   | `/api/admin/session`                          | Password      | CSRF header, optional password      | Session expiry                       |
| `GET`    | `/api/admin/session`                          | Admin session | None                                | Session expiry                       |
| `DELETE` | `/api/admin/session`                          | Admin session | CSRF header                         | `204 No Content`                     |
| `PUT`    | `/api/admin/password`                         | Admin session | CSRF header, password change        | `204 No Content`                     |
| `DELETE` | `/api/admin/password`                         | Admin session | CSRF header, current password       | `204 No Content`                     |
| `GET`    | `/health`                                     | Public        | None                                | Health status                        |
| `POST`   | `/api/media`                                  | Ingest        | Multipart file and attribution      | Media record                         |
| `GET`    | `/api/media`                                  | Admin         | Optional `cursor` and `limit` query | Paginated media list                 |
| `GET`    | `/api/media/{id}`                             | Admin         | None                                | Media record                         |
| `GET`    | `/api/media/{id}/status`                      | Ingest        | None                                | Conversion status                    |
| `PATCH`  | `/api/media/{id}`                             | Admin         | Non-empty media update              | Updated media record                 |
| `DELETE` | `/api/media/{id}`                             | Admin         | None                                | `204 No Content`                     |
| `GET`    | `/api/media/{id}/content`                     | Admin         | Optional byte range                 | Normalized media bytes               |
| `GET`    | `/api/media/{id}/thumbnail`                   | Admin         | None                                | Preview image bytes                  |
| `GET`    | `/api/playlist`                               | Public        | Optional `include=video` query      | Enabled media and gallery settings   |
| `GET`    | `/media/{id}`                                 | Public        | Optional byte range                 | Normalized media bytes               |
| `GET`    | `/media/{id}/poster`                          | Public        | None                                | Still image of a video               |
| `GET`    | `/api/settings`                               | Admin         | None                                | Gallery settings                     |
| `PATCH`  | `/api/settings`                               | Admin         | Non-empty settings update           | Updated gallery settings             |
| `POST`   | `/api/telegram/contributors`                  | Ingest        | Telegram identity                   | Contributor record                   |
| `GET`    | `/api/telegram/contributors`                  | Admin         | None                                | Contributor list                     |
| `PATCH`  | `/api/telegram/contributors/{telegramUserId}` | Admin         | Approval decision                   | Updated contributor record           |

### Administration password

A fresh installation has no administration password, and anyone who can reach the server can open the studio. `GET /api/admin/auth` is public and reports the current state so the administration app knows which sign-in screen to render and which controls the deployment accepts:

```json
{
  "administrationUploadsEnabled": false,
  "passwordConfigured": false
}
```

`administrationUploadsEnabled` mirrors `HOME_GALLERY_ALLOW_ADMIN_UPLOADS`. The administration app hides its upload control when it is false, rather than offering an action the server will refuse.

`PUT /api/admin/password` sets or changes the password. It needs an administration session, `X-Home-Gallery-CSRF: 1`, and a body of:

```json
{
  "currentPassword": "the-password-in-use",
  "newPassword": "the-password-to-use"
}
```

`currentPassword` is required exactly when a password is already configured. `DELETE /api/admin/password` takes the same session, the same CSRF header, and a body with only `currentPassword`; it returns the installation to the unprotected default, and answers `409` with error code `conflict` when there is no password to remove. Both routes return `204 No Content` on success, invalidate every other administration session, and keep the calling session valid.

A password is 8 to 128 characters and may not contain control characters. A wrong `currentPassword` is answered with `403` and error code `invalid_password`, which distinguishes it from the `401` that an expired session produces and from every other refusal that shares the `403`. That code belongs to these two routes: sign-in reports a rejected password as `401 unauthorized`, because no session exists there to keep valid. Passwords are stored only as salted scrypt hashes, are never logged, and are never returned by the API.

### Browser administration session

`POST /api/admin/session` returns `201 Created` while setting an opaque `home_gallery_admin_session` cookie. The cookie is `HttpOnly`, `SameSite=Strict`, scoped to `/`, and marked `Secure` in the supported TLS profile. The request requires `X-Home-Gallery-CSRF: 1`, so a cross-origin page cannot open a session without passing a preflight. When a password is configured the body must carry it; otherwise the body is empty:

```json
{
  "password": "the-password-in-use"
}
```

The response exposes only the server-side expiry:

```json
{
  "expiresAt": "2026-08-02T12:00:00.000Z"
}
```

`GET /api/admin/session` restores a valid cookie session. `DELETE /api/admin/session` requires `X-Home-Gallery-CSRF: 1`, removes the server-side session, clears the cookie, and returns `204 No Content`. Sessions are held only in bounded process memory: the default lifetime is eight hours, the default capacity is 64, the oldest live session is evicted at capacity, and every server restart invalidates all sessions.

A rejected password consumes the same authentication rate limit as any other failed credential. A client that has already exhausted that limit is answered `429` before its password is checked at all, so repeated attempts cannot keep the server deriving password hashes.

### Health

```json
{
  "status": "ok",
  "version": "0.1.0",
  "uptimeSeconds": 3600
}
```

The healthy response uses HTTP `200`. If the database readiness probe fails, the route returns HTTP `503` with `status` set to `degraded`; clients should use both the status code and response body for diagnostics.

### Upload media

`POST /api/media` uses `multipart/form-data` with these fields:

The ingestion credential is required. An administration session is accepted only when the operator explicitly enables administration uploads; otherwise a valid session is answered `403` with error code `administration_ingestion_disabled`, never the `401` that means an expired session. That code names the deployment setting as the cause, so a client can tell it apart from the other refusals this route answers with `403`. The same code answers every ingestion route, so it says that this session may not ingest, not that this particular route is closed.

| Field              | Required | Description                                                                           |
| ------------------ | -------- | ------------------------------------------------------------------------------------- |
| `file`             | Yes      | JPEG, PNG, WebP, HEIC, HEIF, MP4, or QuickTime bytes; the server verifies the content |
| `originalFilename` | Yes      | Original client filename, treated as untrusted input                                  |
| `source`           | Yes      | `telegram`, `admin`, or `api`                                                         |
| `sourceId`         | No       | Source-specific contributor identifier, such as a Telegram user ID                    |
| `authorName`       | No       | Display name supplied by the trusted client                                           |

A successful photo upload returns `201 Created` with an administrative media record:

```json
{
  "id": "70f16fba-e1c2-40c6-a8c8-9f1acbe4155d",
  "storedFilename": "70f16fba-e1c2-40c6-a8c8-9f1acbe4155d.webp",
  "originalFilename": "summer.jpg",
  "mediaType": "image",
  "mimeType": "image/webp",
  "status": "ready",
  "uploadedAt": "2026-07-31T10:15:30.000Z",
  "source": "telegram",
  "sourceId": "123456",
  "authorName": "Gallery contributor",
  "enabled": true,
  "sortOrder": 4,
  "width": 1920,
  "height": 1080
}
```

A video must be an MP4 or QuickTime file with H.264, HEVC, or MPEG-4 video, last at most 10 minutes, and measure at most 4096 pixels on either side. The server checks this during the request, stores the original, and answers `202 Accepted` with the record while the conversion waits in a queue. Videos are converted one at a time, in upload order:

```json
{
  "id": "0b0f6a52-6d0c-4f0e-9d0a-6a1f0f1f5c11",
  "storedFilename": "0b0f6a52-6d0c-4f0e-9d0a-6a1f0f1f5c11.mp4",
  "originalFilename": "beach.mov",
  "mediaType": "video",
  "mimeType": "video/mp4",
  "status": "processing",
  "uploadedAt": "2026-12-27T10:15:30.000Z",
  "source": "telegram",
  "sourceId": "123456",
  "enabled": true,
  "sortOrder": 5,
  "width": 2160,
  "height": 3840,
  "durationMs": 14200
}
```

| Field         | Present     | Meaning                                                                                  |
| ------------- | ----------- | ---------------------------------------------------------------------------------------- |
| `status`      | Always      | `processing`, `ready`, or `failed`; a photo is always `ready`                            |
| `failureCode` | Failed only | Why the conversion failed; see below                                                     |
| `durationMs`  | Videos only | Length in milliseconds                                                                   |
| `width`       | Always      | As displayed; for a video, the size of the original until it is `ready`, then of the MP4 |
| `height`      | Always      | The same                                                                                 |

| Failure code  | Meaning                                                                               |
| ------------- | ------------------------------------------------------------------------------------- |
| `unreadable`  | The file passed the first check but could not be decoded                              |
| `timeout`     | The conversion stopped making progress; one that is merely slow is never given up     |
| `interrupted` | The server stopped unexpectedly three times during it; ordinary restarts do not count |
| `internal`    | The server's fault, such as a full disk; its log has the details                      |

A failed video is not retried, its original is removed, and its record stays until an administrator deletes it. Media in every state counts toward `HOME_GALLERY_MAX_STORED_FILES`.

Refused files are answered as follows, and the message names the reason so that it can be shown to the sender:

| Status | Code                     | Cause                                                                                       |
| ------ | ------------------------ | ------------------------------------------------------------------------------------------- |
| `413`  | `payload_too_large`      | Larger than the upload limit in force, which the message names; see [Settings](#settings)   |
| `415`  | `unsupported_media_type` | An image format, video format, or codec the server does not accept, or a file without video |
| `422`  | `validation_failed`      | An unreadable file, a video that is too long, or a frame that is too large                  |

### Media status

`GET /api/media/{id}/status` lets an ingestion client follow a conversion. It takes the same credential as an upload and returns nothing else about the record, which stays limited to administrators:

```json
{
  "id": "0b0f6a52-6d0c-4f0e-9d0a-6a1f0f1f5c11",
  "status": "failed",
  "failureCode": "timeout"
}
```

`failureCode` is present only when `status` is `failed`. An unknown, malformed, or deleted identifier returns `404`.

### List and mutate media

`GET /api/media?limit=50&cursor=<opaque-cursor>` returns:

```json
{
  "items": [],
  "nextCursor": null
}
```

`limit` is optional and must be between 1 and 100. `nextCursor` is `null` when no further page exists.

`PATCH /api/media/{id}` accepts at least one mutable field:

```json
{
  "enabled": false,
  "sortOrder": 8
}
```

The response is the complete updated media record. `GET /api/media/{id}` returns the same representation.

`sortOrder` is a position in the playlist rather than a free-form weight. The server keeps positions contiguous from `0`, so writing a position moves the record there and shifts the others, a position beyond the last one moves the record to the end, and deleting a record closes the gap it leaves. Repeating the same update therefore produces the same playlist.

An unknown or malformed media identifier is reported as `not_found`.

`DELETE /api/media/{id}` works in every state. Deleting a video that is being converted stops the conversion first.

### Playlist and content

`GET /api/playlist` exposes only enabled media. It omits internal storage metadata, and it omits contributor metadata unless the `showAuthor` setting is on:

```json
{
  "items": [
    {
      "id": "70f16fba-e1c2-40c6-a8c8-9f1acbe4155d",
      "contentUrl": "/media/70f16fba-e1c2-40c6-a8c8-9f1acbe4155d",
      "mimeType": "image/webp",
      "width": 1920,
      "height": 1080
    }
  ],
  "settings": {
    "slideDurationMs": 8000,
    "fadeDurationMs": 1000,
    "playbackMode": "sequential",
    "imageFit": "blur"
  }
}
```

Videos are left out of this response, because a gallery page that predates them rejects a playlist that contains one, and a wall display can keep such a page open for weeks. A gallery that can play them asks with `GET /api/playlist?include=video`; other values of `include` are ignored. The response then contains converted videos in playlist order as well, and a top-level `video` object. `settings` keeps exactly the keys shown above:

```json
{
  "items": [
    {
      "id": "0b0f6a52-6d0c-4f0e-9d0a-6a1f0f1f5c11",
      "contentUrl": "/media/0b0f6a52-6d0c-4f0e-9d0a-6a1f0f1f5c11",
      "posterUrl": "/media/0b0f6a52-6d0c-4f0e-9d0a-6a1f0f1f5c11/poster",
      "mimeType": "video/mp4",
      "width": 1080,
      "height": 1920,
      "durationMs": 14200
    }
  ],
  "settings": {
    "slideDurationMs": 8000,
    "fadeDurationMs": 1000,
    "playbackMode": "sequential",
    "imageFit": "blur"
  },
  "video": {
    "sound": false,
    "maxDurationMs": 60000
  }
}
```

`video.sound` says whether to play videos with sound, and `video.maxDurationMs` when to leave a longer one. These values come from `videoSound` and `maxVideoDurationMs` respectively. The gallery applies changes on its next refresh. In the typed client the option is `getPlaylist({ includeVideo: true })`.

While the `showAuthor` setting is `true`, an item whose media record has an `authorName` carries it as `authorName`, and the gallery shows it over the photo or video. Administration uploads never carry one. The playlist's `settings` leave `showAuthor` out, because `authorName` already tells the gallery what to show and galleries opened before the setting existed reject unknown keys.

Items are listed in playlist order. `settings.playbackMode` tells the client whether to play them in that order or to shuffle them, so the response itself stays deterministic. `width` and `height` describe the stored image after its EXIF orientation has been applied, which is what lets the client resolve `settings.imageFit` per photo.

`GET /media/{id}` returns the normalized bytes of an enabled item. Missing, disabled, unconverted, or unavailable content uses the structured error response, and all of these cases answer identically so an unauthenticated caller cannot tell them apart. Successful responses are immutable and carry an ETag, because stored bytes never change.

This route and `GET /api/media/{id}/content` announce `Accept-Ranges: bytes` and honor a single byte range, which Safari requires to play a video. `bytes=0-99`, `bytes=100-`, and `bytes=-100` are answered with `206 Partial Content` and `Content-Range`. A range that starts past the end is answered with `416`, error code `range_not_satisfiable`, and the size of the file in `Content-Range: bytes */<size>`. `If-Range` is compared with the ETag of the public route. A request for several ranges, a malformed one, or one whose `If-Range` does not match gets the whole file with `200`.

`GET /media/{id}/poster` returns a still of an enabled, converted video as WebP, at most 480 pixels on its longest edge. It is sent as `public, no-cache` with an ETag, because the still can be made again under the same URL. A photo, and a video that has no still yet, answer `404`; a gallery should play such a video without it.

Playlist items may additionally contain `variants`, an array of up to three `{ "contentUrl": "/media/{id}/display/v1/1280", "width": 1280, "height": 853 }` objects describing available display images. It is optional for compatibility with existing servers and clients. The item-level `width`, `height`, and `contentUrl` always retain their full-resolution meaning. The typed client's `getPlaylist()` preserves this optional field. Clients should use a variant adequate for their rendered size and pixel density, retaining `contentUrl` as fallback.

`GET /media/{id}/display/v1/{edge}` accepts only `1280`, `1920`, or `2560`. It serves an enabled photo's WebP derivative with a version/size-specific ETag and the same immutable cache policy as full-size media. Hidden and unknown media return the same `404`, including conditional requests. A missing or unreadable derivative serves the full-size image with its full-size ETag and `no-store`, so it cannot permanently cache a fallback at a variant URL. GET, HEAD, and conditional requests are supported; requesting a size never generates a file. See [display variant policy and validation](DISPLAY_VARIANTS.md).

`GET /api/media/{id}/content` returns the same bytes for a disabled item as well, at full resolution. A video that is not converted has none, and answers `404` here too. It accepts the session cookie, so a plain `<img>` element authenticates itself, and it answers `no-store` because visibility is mutable state. A caller without a valid credential gets the same `not_found` response as one asking for an identifier that does not exist. The bundled administration application no longer calls it — its cards use the thumbnail route below — so it stands as the way any administrative client reaches the full bytes of a photo it has hidden.

`GET /api/media/{id}/thumbnail` answers the same way but with a small WebP derivative whose longest edge is at most 480 pixels, so listing a whole library costs bytes proportional to what an administration card shows rather than to the camera's resolution. The derivative is written next to the normalized image during upload and backfilled in the background after a restart, so a record may not have one yet; the full image is served in its place instead of failing the preview. A video has no such stand-in: until its still exists, this route answers `404`. Authentication and visibility behave exactly as on the content route.

Its caching does not. The response is `private, no-cache` with an ETag rather than `no-store`: the route answers a hidden and a visible photo identically, so nothing in the response depends on the mutable state that `no-store` protects on the content route, while `no-cache` still forces an authenticated request before a stored copy is used. A reload of the administration panel therefore revalidates instead of transferring the library again. A revalidation without a valid session is refused like any other unauthenticated request; it never answers `304`.

The ETag names which file answered and how large it is, so it changes both when the backfill replaces the fallback with a derivative and when an operator deletes the derivatives to have them regenerated at a different size or quality. `Vary: Cookie` states the dependency on the session for any caching proxy an operator puts in front of the API. Both content routes and this one accept a validator as a list, as a weak validator, and as `*`.

### Telegram contributors

Telegram contributors are approved by an administrator instead of being listed in deployment configuration. Their identifiers are exchanged as digit strings because a Telegram user ID may exceed the safe integer range.

`POST /api/telegram/contributors` uses the ingestion credential and is how the bot reports a contact:

```json
{
  "telegramUserId": "123456",
  "firstName": "Ada",
  "lastName": "Lovelace",
  "username": "ada"
}
```

Only `telegramUserId` is required, and the caller cannot propose a status. The route is an upsert: the first call records a pending access request, and every later call refreshes the identity Telegram reports without changing a decision an administrator already made. It answers `200` with the current record:

```json
{
  "telegramUserId": "123456",
  "status": "pending",
  "firstName": "Ada",
  "lastName": "Lovelace",
  "username": "ada",
  "requestedAt": "2026-08-01T10:00:00.000Z",
  "updatedAt": "2026-08-01T10:00:00.000Z"
}
```

`status` is `pending`, `approved`, or `rejected`. `requestedAt` is the first contact and never moves; `updatedAt` changes when the identity or the status really changes.

`GET /api/telegram/contributors` returns every contributor to an administrator, pending requests first and the newest request first within a status. The list is deliberately not paginated:

```json
{
  "items": []
}
```

`PATCH /api/telegram/contributors/{telegramUserId}` accepts only a decided status and returns the complete updated record:

```json
{
  "status": "approved"
}
```

`pending` is rejected as a decision, and an unknown or malformed identifier is reported as `not_found`.

`POST /api/media` with `source` set to `telegram` requires `sourceId` to name an approved contributor. Unidentified, unknown, pending, and rejected senders all receive the same `403` and error code `contributor_not_approved`, so the caller learns nothing about the review queue beyond the fact that this sender may not submit.

### Settings

`GET /api/settings` returns every setting. Only the first four appear in the public playlist’s `settings` object. `PATCH /api/settings` accepts at least one of these fields:

```json
{
  "slideDurationMs": 10000,
  "fadeDurationMs": 1500,
  "playbackMode": "shuffle",
  "imageFit": "blur",
  "showAuthor": true,
  "videoSound": false,
  "maxVideoDurationMs": 60000,
  "maxUploadBytes": 209715200
}
```

`videoSound` is a boolean and defaults to `false`. `maxVideoDurationMs` is an integer from 5,000 to 600,000 milliseconds inclusive and defaults to 60,000. The limit affects playback only. Increasing it lets the gallery play more of an existing video without another upload.

`maxUploadBytes` limits the size of every uploaded photo and video, whichever client sends it. It is an integer from 1,048,576 (1 MiB) to 1,073,741,824 (1 GiB), or `null`, the default, to use `HOME_GALLERY_MAX_UPLOAD_BYTES`. A change applies to the next upload, without a restart. Both `GET` and `PATCH` also return the read-only `effectiveMaxUploadBytes`, the limit now in force. It can be below 1 MiB, because the environment variable accepts values from 1,024 bytes. The public playlist contains neither field.

Slide duration must be between 1,000 and 3,600,000 milliseconds. Fade duration must be between 0 and 10,000 milliseconds. Playback mode is `sequential` or `shuffle`. `showAuthor` is a boolean that defaults to `false`, so contributor names stay out of the public playlist until an administrator turns it on.

Image fit decides what the gallery does when a photo does not match the shape of the display, which is what a portrait photo on a landscape wall tablet always does:

| Value     | Behavior                                                                                       |
| --------- | ---------------------------------------------------------------------------------------------- |
| `blur`    | Show the whole photo and fill the remaining area with a blurred, scaled copy of the same image |
| `auto`    | Crop to fill while the mismatch stays small, and fall back to the blurred backdrop otherwise   |
| `contain` | Never crop and never blur, leaving black bars                                                  |

`blur` is the default. The decision is made per photo from its stored dimensions and the current viewport, so a photo that already matches the display is rendered as a single image either way.
