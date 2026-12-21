# Releasing plugin-inspector

The [Release workflow](../.github/workflows/release.yml) publishes the npm
package and the GitHub release from a signed, annotated tag. Get explicit
owner approval before tagging or publishing. A manual run defaults to
verification only.

## Prepare the release

Run these from the plugin-inspector checkout on Node.js 24.

```bash
npm ci
npm run release:local
npm run release:notes
npm run release:plan
```

The local check runs the offline suite and inspects the file list from
`npm pack --dry-run --json`. The notes and plan commands read the Unreleased
section and preview the next patch without editing files.

Move the Unreleased notes to a dated section such as
`## 0.5.0 - 2026-12-05`. Keep the version in `package.json` and the lockfile
in sync. Merge the release preparation and identify the exact commit to tag.

## Verify Crabpot

Set `pluginInspectorRef` in Crabpot's `scripts/plugin-inspector-source.mjs`
to that commit. With both checkouts side by side, run the following from
plugin-inspector at the release commit.

```bash
npm run release:readiness
(cd ../crabpot && CRABPOT_PLUGIN_INSPECTOR_CLI=source npm run plugin-inspector:smoke)
```

The checklist compares the source ref and prints the smoke commands.
The source smoke uses the sibling checkout when available. Set
`CRABPOT_PLUGIN_INSPECTOR_DIR` to its absolute path for a different layout.

## Verify the workflow

Dispatch `release.yml` on `main` with `tag_name` set to `v` followed by the
package version and `dry_run=true`. Check that the run used the intended
commit. It validates the version, tests, package contents, npm client and
versioned notes. It creates no tag and publishes nothing.

After approval and a successful dry run, push the signed, annotated tag for
that exact commit. The workflow reads the matching changelog section for
the release body. Release Drafter runs separately on manual dispatch.
A manual Release run with `dry_run=false` publishes from an existing tag
and requires the same approval.

## Verify publication

Check that the GitHub release matches the versioned notes and that npm serves
the intended version and tarball. Update Crabpot's `pluginInspectorPackage`
to the published version, then check the pins and both smoke modes.

```bash
npm run release:crabpot -- --crabpot ../crabpot --published
(cd ../crabpot && CRABPOT_PLUGIN_INSPECTOR_CLI=source npm run plugin-inspector:smoke)
(cd ../crabpot && npm run plugin-inspector:smoke)
```

Verify Crabpot CI on the pin update before marking the release complete.

## Trusted publishing

npm uses GitHub Actions OIDC. For `ENEEDAUTH` or a misleading package-not-found
error, check that the trusted publisher for `@openclaw/plugin-inspector`
names `openclaw/plugin-inspector`, workflow `release.yml`, with no environment.
The package repository URL must be
`git+https://github.com/openclaw/plugin-inspector.git`. The workflow needs
`id-token: write` and npm 11.5.1 or later.
