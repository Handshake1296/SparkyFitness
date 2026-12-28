# Fork GitHub Actions

This fork keeps one upstream build/test workflow, one workflow-security check,
and three fork-owned release workflows. Upstream release, translation,
publisher, maintainer-bot, schema-backup, Helm, Umbrel, Nix, iOS, and Android
workflows are intentionally absent.

## Branch model

- `main` is the fast-forward mirror of `CodeWithCJ/SparkyFitness:main`.
- `fork` is the deployment branch and should be the repository's default
  branch. Scheduled workflows only run from the default branch.
- New fork functionality belongs on `fork`; never push fork-only commits back
  to the `main` mirror.

## Active workflows

### `ci-tests.yml`

Runs the existing package validation and test matrix for pulls, pushes, and
manual dispatches on both `main` and `fork`.

- Shared: typecheck, user-string audit, Prettier
- Frontend: validate and Jest CI
- Mobile: validate and Jest CI
- Server: validate, Vitest CI, and fresh/upgrade migration checks
- Garmin: Python tests when present

A manual dispatch runs every package and both migration checks, so the
upstream-sync workflow can force CI even if its pull request was created with
the built-in `GITHUB_TOKEN`.

### `zizmor.yml`

Runs the pinned Zizmor binary against workflow YAML, including PR drafts and
changes in `.github/actions/` or `.github/scripts/zizmor.test.cjs`. It is
read-only and compares the PR merge commit with its first parent.

Reproduce the local checks after installing the root dependencies and Zizmor
1.33.1:

```sh
git ls-files -z '.github/workflows/*.yml' '.github/workflows/*.yaml' |
  xargs -0 zizmor --offline --no-config --no-ignores --strict-collection --persona auditor --
node --test .github/scripts/zizmor.test.cjs
```

### `fork-upstream-sync.yml`

Runs daily at 04:17 UTC or manually.

1. Fast-forwards the fork's `main` mirror to `upstream/main`.
2. Resolves either the latest upstream release or `upstream/main`.
3. Merges that target into a `sync/upstream-*` branch from `fork`.
4. Keeps the known removed upstream automation files deleted and accepts the
   upstream `db_schema_backup.sql`.
5. Opens or updates a PR to `fork`; real source conflicts become one
   `upstream-sync-conflict` issue instead.

`FORK_SYNC_TOKEN` is optional but recommended. A fine-grained token scoped only
to this repository needs Contents, Pull requests, Actions, and Issues write
access. When it is absent, the workflow uses `GITHUB_TOKEN` and explicitly
dispatches `ci-tests.yml`, because GitHub does not run pull-request workflows
for PRs opened by its own token.

Before enabling `auto_merge`, make Auto-merge available in repository settings
and protect `fork` with the CI checks you require.

### `fork-docker-build.yml`

Builds only the changed fork images from `fork` and publishes:

- `ghcr.io/handshake1296/sparkyfitness-server`
- `ghcr.io/handshake1296/sparkyfitness-frontend`
- `ghcr.io/handshake1296/sparkyfitness-garmin`

Every push receives `fork-latest`, a short immutable `sha-*` tag, and a
version/date/SHA tag. Manual dispatch can select one service, target a single
platform or both `amd64`/`arm64`, and add a custom tag.

The build uses the repository's `GITHUB_TOKEN` with `packages: write`; no
Docker Hub username/password or external GHCR PAT is required. Set the
optional repository variable `FORK_IMAGE_PLATFORMS` to the normal host target
when the automatic default of `linux/amd64` is not correct.

The validation gate runs the relevant shared/server/frontend/mobile/Garmin
checks and a fresh database migration when migration files changed. No image
is pushed if that gate fails.

### `fork-android-build.yml`

Builds a release-signed Android APK from `fork` after shared and mobile
validation. Pushes create `android-v<version>-b<run>` releases, which Obtainium
can monitor without Play Store or an Expo/EAS subscription. Wear OS output is
optional.

Required repository secrets:

- `ANDROID_KEYSTORE_BASE64`
- `ANDROID_RELEASE_KEY_ALIAS`
- `ANDROID_RELEASE_STORE_PASSWORD`
- `ANDROID_RELEASE_KEY_PASSWORD`

Optional secret: `GOOGLE_MAPS_ANDROID_API_KEY` (without it the app uses the
non-Google Maps fallback).

Generate the signing key once and back it up securely. Android will reject an
in-place update if the signing key changes. The workflow removes its decoded
keystore in an `always()` cleanup step.

## Action policy

All third-party actions are pinned to a full 40-character commit SHA and
checkouts disable credential persistence. New workflow files must pass
`zizmor.yml`; do not reintroduce tag-only action references or broad write
permissions.

## Host rollout

Use the two compose files together:

```sh
docker compose \
  -f docker/docker-compose.prod.yml \
  -f docker/docker-compose.fork.yml \
  up -d --wait
```

For upgrades, prefer `scripts/host-update.sh`. It refuses to pull without a
successful PostgreSQL dump, updates only the server/frontend services, and
keeps the previous dumps under `backup/`:

```sh
bash scripts/host-update.sh
```

Set `SPARKY_FITNESS_BACKUP_DIR`,
`SPARKY_FITNESS_BACKUP_KEEP_COUNT`, `SPARKY_FITNESS_ENV_FILE`, or
`SKIP_DATABASE_BACKUP=1` only when the matching host setup deliberately
requires it. `SKIP_DATABASE_BACKUP=1` is intended for first deployment or
restore testing, not normal upgrades.
