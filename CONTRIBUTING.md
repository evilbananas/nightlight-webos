# Contributing

This covers what's in scope for NightLight and how to build, test and release it. For installing and using the app,
see the [README](README.md).

## Scope

NightLight does one thing: it turns Eye Comfort Mode on and off on a schedule. Changes that make it work better at
that are welcome. Features that change other picture settings, such as color temperature, backlight or picture mode,
are out of scope, since they would make it a picture settings app.

For a bug fix, go ahead and open a pull request. For anything else, please open an issue first so we can agree on it
before you spend time on the code.

## Project layout

- `app/` is the web app shown on the TV.
- `service/` is the background service that switches Eye Comfort Mode on schedule. `service/data/places.tsv.gz` is
  the list of places the search uses. It's generated, so don't edit it by hand (see
  [Updating the places list](#updating-the-places-list)).
- `test/` has the tests for the scheduling code and the place search, run with Node's built-in test runner.
- `tools/` has scripts for versioning, the Homebrew Channel repo and the places list, plus `icon.svg`, the source for
  `app/icon.png` (80x80) and `app/largeIcon.png` (130x130).

## Setup

You need Node.js 22, which is what CI uses. Install the dependencies:

```sh
npm ci
```

This also installs the webOS TV CLI (`ares-*` commands) locally, so the npm scripts below work without a global
install. To run the CLI directly, use `npx`, for example `npx ares-setup-device`.

## Testing

```sh
npm test
```

CI runs the tests and builds the package on every push to `main` and on pull requests.

To work on the UI without a TV, open `app/index.html` in a desktop browser. When there's no Luna bus, the app uses
the stand-in in `app/js/mock.js`, which `npm run package` leaves out of the `.ipk`.

## Building and installing on a TV

Register your TV once with `npx ares-setup-device`. See LG's
[CLI guide](https://webostv.developer.lge.com/develop/tools/cli-dev-guide) for details. Then:

```sh
npm run package   # builds dist/org.nightlightwebos.app_<version>_all.ipk
npm run deploy    # installs the .ipk for the current version on the TV
npm run launch    # opens the app on the TV
```

## Updating the places list

`service/data/places.tsv.gz` comes from two [GeoNames](https://download.geonames.org/export/dump/) files:
`cities500.zip` (every place with 500 or more people) and `admin1CodesASCII.txt` (the names of states and regions).
Download both, unzip `cities500.zip`, then run:

```sh
node tools/make-places.js cities500.txt admin1CodesASCII.txt
```

This rewrites `service/data/places.tsv.gz`. Commit it along with any change to `tools/make-places.js`. GeoNames data
is CC BY 4.0, so keep the credit in the README and LICENSE.

## Releasing

Commit everything first, then set the new version:

```sh
npm version <x.y.z>
```

You can also use `npm version patch`, `minor` or `major` to bump from the current version. The command:

1. Stops if `PRERELEASE` in `app/js/app.js` isn't empty, then runs the tests and stops if any fail.
2. Sets the version in `package.json`, `package-lock.json`, `app/appinfo.json` and `service/package.json`.
3. Commits the change as `Bump version to v<x.y.z>` and creates the tag `v<x.y.z>`.
4. Pushes the commit and the tag to GitHub.

If the version was already set, for example with `node tools/set-version.js` on a branch before it was merged,
`npm version` stops with "Version not changed". Tag the release from `main` instead:

```sh
git checkout main
git pull
npm run release
```

`npm run release` stops without tagging if you aren't on an up-to-date `main` with everything committed, if the
version files don't all match, if `PRERELEASE` in `app/js/app.js` isn't empty, or if the tag already exists.
Otherwise it runs the tests, creates the tag `v<x.y.z>` and pushes it. Add `-- --dry-run` to run the checks and tests
without tagging.

The tag starts the [release workflow](.github/workflows/release.yml), which:

- checks that the tag matches the version in `app/appinfo.json`
- runs the tests and builds the `.ipk`
- creates a GitHub release with the `.ipk` attached
- rebuilds `repo.json` and `icon.png` on the `gh-pages` branch, which is the repository Homebrew Channel reads
