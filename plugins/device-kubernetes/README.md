# Kubernetes devices

This private development package registers `device-provider@2` for the Kubernetes broker.
The kernel must recognize `device-kubernetes` as isolated. Reject a review that requires
full access. The extension reports device information and acknowledges the two disabled
consent switches. Only the kernel has cluster credentials and performs device operations.

Platform settings are `deniedCidrs` (up to 64 IPv4 or IPv6 networks), `refuseOpenNetwork`
(default false) and an optional `sandboxImage` mirror with the same manifest digest.
The kernel validates the effective values. Workspaces survive pod replacement on a PVC.
Services, private hosts and direct access to the host are unavailable.

## Image contract

Build with `image/` as the context on each native Linux runner. The Dockerfile extends the
pinned rc.47 sandbox. The build checks both base files before applying the Kubernetes
changes, validates the 16 service accounts and checks Python socket support. Service
directories remain dynamically managed by the original runtime.

The root init command reads the agent digest from argv and verifies the agent tree before
preparing the PVC. A wrong owner, mode or link requires operator investigation. Use block
storage that allows root ownership. The first settle creates an incarnation. Later frames
must carry it, including repeat settles. Version reports the kernel seccomp mode. Dropped
processes inherit a soft and hard process limit of 1024.

Run from this plugin directory with the pinned rc.47 agent sources available for the offline test.

```sh
pnpm test:offline
```

On a dedicated native Docker runner, `python3 -I test/native.py "$CONFIG_ID"` checks the
loaded image using a disposable volume, read-only root and the pod capability set.
It tests layout twice, malformed layouts, stale frames, hardening, version, file access
and a command that checks the effective process limits.

## Private acceptance archives

The source checkout intentionally has no release pins. Its private flag excludes it from
automatic marketplace generation and publishing. A source-only pack cannot activate.
Never publish an acceptance archive.

Obtain the sandbox index digest and source revision independently from the reviewed
image workflow. Save raw index, platform manifests and configs under
`$EVIDENCE/{capybara-sandbox,capybara-sandbox-egress,capybara-sandbox-kubernetes}/`,
each file named by its SHA-256 hex digest. The first two indices are fixed in `image/pins.py`.
Load the target platform image locally. The verifier checks the descriptor chains and OCI
source labels against the supplied release facts. Labels alone cannot authenticate a build.

```sh
python3 -I image/pins.py --arch "$ARCH" --evidence "$EVIDENCE" --out "$OUT" \
  --index "$SANDBOX_INDEX" --revision "$REVIEWED_COMMIT" --version "$IMAGE_VERSION"
```

For an unpublished native OCI export only, add `--local`. Supply the digest of its
single-platform OCI index and the same source labels. This mode writes a localhost
sandbox reference. The verifier measures the installed agent in a networkless container
selected by verified config ID. Both image references in the resulting `images.json`
use platform manifest digests for the same architecture. Configure the admission policy
with these exact values. A runtime reporting a different image ID fails readiness.

Stage under a fresh workspace directory with access to the plugin's SDK and Zod dependencies.
Use the matching core plugin toolchain to check and pack
`$OUT/$ARCH/plugins/device-kubernetes`. The staging script refuses to replace an existing
directory and assigns a distinct acceptance version derived from architecture and content.
The registry workflow, distribution of platform versions and public release are pending.

## Archive acceptance

The offline command generates two temporary OCI fixture sets, simulates only host
architecture and Docker measurement, and packs both targets with the installed CLI.
The fixture records deliberately list platforms in different orders. The archives are
discarded after validation and must never be installed. Their digests identify test
outputs only.

For the integration run set `DK2_PACK` to the absolute path of the matching CLI executable
and `DK2_BROKER` to a trusted external ESM adapter before running `pnpm test:offline`.
The adapter re-exports the integration build's `reviewedPackageFiles`,
`extractExtensionPackage` and `reviewedKubernetesImages`. No kernel dependency ships with
the plugin. The verifier compares the actual archive SHA-256 with the packer's result,
derives the file hash map from those bytes, extracts the archive and checks all three
pins through DK1. It also tests altered archive bytes, missing review evidence and
a modified file in the unpacked cache.

For a native acceptance run, use the stage generated from measured image evidence
above, with SDK and Zod available to the packer. Both arguments are mandatory here.

```sh
python3 -I image/acceptance.py "$OUT/$ARCH/plugins/device-kubernetes" "$OUT/$ARCH/archives" \
  --pack "$DK2_PACK" --broker "$DK2_BROKER"
```

Record the source revision, native architecture, OCI index, config ID, measured
agent digest, staged pins, archive SHA-256 and verifier output together.
