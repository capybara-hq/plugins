# push-apns

A `push-provider@1` extension for Apple Push Notification service (APNs): the kernel hands it the
notifications for iOS devices registered with `provider: "push-apns"`, and its push broker sends
each one with token-based authentication over HTTP/2. Delivery is brokered only: the kernel holds
the signing key, and the extension never reads it.

## Deployment config (super admin)

| Field | What |
|---|---|
| `key` (secret) | The content of the `.p8` signing key file, BEGIN and END lines included |
| `keyId` | The key's 10-character Key ID |
| `teamId` | The 10-character Team ID of the Apple Developer team |
| `bundles` | Each app build to reach: `bundleId` and `environment` (`production`, or `sandbox` for development builds) |

`apps()` lists the bundle ids. The setup guide on the extension's platform page walks through
creating the key. It has no check: the extension cannot use the key, so a wrong key, key ID or team
ID shows up as a failed `auth` delivery (APNs `403`, see the answers below).

## Behavior

- Reviewed delivery endpoints (`permissions.pushDelivery` ids `production` and `sandbox`): `POST
  /3/device/<token>` to `api.push.apple.com` or `api.sandbox.push.apple.com` (by the registration's
  bundle), token in the path, credential `apns-provider-token` from `key` / `teamId` / `keyId`.
- `brokered.template` returns the request without credentials or device token: headers
  `apns-topic`, `apns-push-type: alert`, `apns-priority: 10`, `apns-expiration` (one day) and
  `apns-collapse-id` (the event id, so a resend replaces the notification); body
  `{ aps: { alert: { title, body }, thread-id, sound, badge? }, path, origin }`. The kernel signs the
  ES256 provider token (cached per replica, at most 40 minutes), places the token, sends over a
  reused HTTP/2 connection and returns the sanitized answer.
- `brokered.classify`: 200 delivered; 410, 400 `BadDeviceToken` / `Unregistered` unregistered; 403
  (`InvalidProviderToken` and others), 400 `DeviceTokenNotForTopic` / `TopicDisallowed` /
  `BadTopic` / `MissingTopic` auth; 403 `ExpiredProviderToken` transient (if it repeats right after
  signing, the platform's clock is off: check NTP); 429 rate limited; 5xx transient. No retries
  inside the extension: the kernel's queue retries. Messages carry the status and the APNs reason
  code, never a device token or the key.
- The SDK's required `send` refuses: a kernel that calls it does not broker push for this
  revision, so the job is retried until the platform does.

## Tests

`pnpm exec vitest run plugins/push-apns` runs the brokered, answer mapping, provider and guide
tests and the kernel test. There is no live test: the extension sends nothing itself.
