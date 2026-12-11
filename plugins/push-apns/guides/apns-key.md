# Connect Apple Push Notification service

{{pluginName}} sends notifications to the Capybara iOS app through Apple Push Notification service
(APNs) with a token-based signing key. One key covers every app of your Apple Developer team.

## 1. Create a signing key

In the Apple Developer portal open **Certificates, Identifiers & Profiles → Keys**, add a key,
enable **Apple Push Notifications service (APNs)** and download the `.p8` file. Apple lets you
download it only once; keep it somewhere safe. Note the **Key ID** shown with the key and your
**Team ID** (top right of the portal, or **Membership details**).

## 2. Fill in the deployment config

Save these fields on this page:

```yaml title="Deployment config (push-apns)"
key: |              # the whole content of AuthKey_<KEY ID>.p8, BEGIN and END lines included
  -----BEGIN PRIVATE KEY-----
  ...
  -----END PRIVATE KEY-----
keyId: ABC123DEFG   # 10 characters
teamId: TEAM123456  # 10 characters
bundles:
  - bundleId: com.example.capybara   # the bundle id of your iOS app build
    environment: production          # sandbox for development builds from Xcode
```

List every app build that should receive notifications. A build signed for development registers
sandbox tokens, which only `environment: sandbox` reaches.

The platform sends through its push broker, which signs the provider token with the key and reuses
one HTTP/2 connection per APNs host. The extension never reads the key.

## 3. Check the key

The platform checks the key when it delivers. A wrong key, key ID or team ID shows as an `auth`
failure of that delivery (APNs answers `403`, for example `InvalidProviderToken`), with the APNs
reason in the message. Send a test notification to a registered device after saving the key.
