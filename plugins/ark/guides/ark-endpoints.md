# Check Ark endpoint discovery

Choose a region and enter the inference API key to list models through `/models`.

To discover `ep-` inference endpoints, enter the access key ID and secret access key of an IAM
sub-user with read-only Ark access, such as `ArkReadOnlyAccess`. The kernel signs the
`ListEndpoints` request in both execution modes. The check requests only the first page.

- `management_credentials_invalid` — Replace both management fields with the access key ID and
  secret access key from the same active IAM sub-user key pair. Leave the inference API key unchanged.
- `management_access_denied` — Grant the IAM sub-user read-only Ark access in the selected region
  with a policy such as `ArkReadOnlyAccess`.

Run the check again after making the change.

::check ark-endpoints Check access to ListEndpoints
