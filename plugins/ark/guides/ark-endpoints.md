# Check Ark endpoint discovery

Choose a region and enter the inference API key to list models through `/models`.

To discover `ep-` inference endpoints, enter the access key ID and secret access key of an IAM
sub-user with read-only Ark access, such as `ArkReadOnlyAccess`. The kernel signs the
`ListEndpoints` request in both execution modes. The check requests only the first page.
If it reports `management_access_denied`, check that the sub-user can list endpoints in the
selected region.

::check ark-endpoints Check access to ListEndpoints
