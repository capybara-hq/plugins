# @capybara-hq/plugin-push-fcm

Firebase Cloud Messaging push provider for Capybara (`push-provider@1`): the kernel hands it the
notifications owed to a person's Android devices (an approval waiting, a reply finished, a task
done) and its push broker sends each one through the
[FCM HTTP v1 API](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages/send).
Delivery is brokered only: the kernel holds the service account, and the extension never reads it.

## Configuration (platform only)

A super admin sets it up on the extension's platform page, guided by the setup guide
`fcm-service-account`. There is no org config and no setup check: the extension cannot use the
service account, so a refused key shows up as a failed `auth` delivery (see the mapping below).

| Field | What |
|---|---|
| `serviceAccount` (secret) | The whole service account key file (JSON) from Firebase console → Project settings → Service accounts → Generate new private key. It must carry `project_id`, `client_email` and `private_key`; a refusal names the missing field, never a value |
| `applicationIds` | The Android application ids the key covers (`apps()`), at least one |

Env example: `CAPYBARA_EXTENSION_CONFIG__PUSH_FCM__APPLICATION_IDS='["com.example.app"]'`.

## How it sends

The manifest declares one reviewed delivery endpoint (`permissions.pushDelivery` id `messages`):
`POST https://fcm.googleapis.com/v1/projects/<project>/messages:send` with the device token at
`/message/token` and the `google-service-account` credential from `serviceAccount`, exchanged at
`https://oauth2.googleapis.com/token` for the `firebase.messaging` scope.

For each registration, the provider's `brokered.template` returns the request body with
placeholders and no credentials:

```json
{
  "message": {
    "token": "__CAPYBARA_PUSH_TOKEN__",
    "notification": { "title": "…", "body": "…" },
    "data": { "path": "/chat/…", "origin": "https://…", "threadId": "…" },
    "android": {
      "priority": "HIGH",
      "ttl": "86400s",
      "collapse_key": "<collapseId>",
      "notification": { "tag": "<threadId>", "notification_count": 3 }
    }
  }
}
```

The kernel signs the RS256 JWT bearer assertion, exchanges and caches the access token, fills the
project id and the device token, and sends. It hands back the sanitized answer, which
`brokered.classify` maps with the table below. `collapse_key` carries the message's `collapseId`
(the same for every resend of one event, so a resend replaces the notification); `tag` groups a
conversation's notifications. `notification_count` is present only when the message has a badge.
There are no retries inside the plugin: the kernel's push queue retries.

`apps()` reads only the public `applicationIds`. The in-process `send` refuses: it only runs on a
kernel that does not broker push delivery for extensions running in process, which needs a
platform upgrade.

## Result mapping

| FCM answer | Result |
|---|---|
| 200 | `delivered` |
| 404 `UNREGISTERED`; 400 `INVALID_ARGUMENT` naming `message.token` | `unregistered` (the kernel deletes the registration) |
| 401; 403 (`SENDER_ID_MISMATCH` and others); `THIRD_PARTY_AUTH_ERROR`; a 404 that is not `UNREGISTERED` (wrong `project_id`) | failed `auth` |
| 429 (`QUOTA_EXCEEDED`) | failed `rate_limited`, `Retry-After` (seconds or a date, capped at one hour) → `retryAfterMs` |
| any other 4xx, 5xx, a body that is not JSON | failed `transient` |

Result messages name HTTP statuses and FCM error codes only: never a device token, an access
token or any part of the service account.

## Tests

- `test/brokered.test.ts`: the delivery endpoint, the template, the result mapping, setup without
  the service account in `ctx.config`, the refusing `send`, and no setup check or `kv`.
- `test/config.test.ts`, `test/guides.test.ts`.
- `test/kernel.http.test.ts`: a real kernel loads the plugin; a device registration is admitted
  only for a configured application id. An end-to-end in-process send needs a kernel that brokers
  in-process push delivery.
