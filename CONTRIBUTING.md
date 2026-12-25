# Contributing

Issues and pull requests are welcome.

```bash
npm install
npm run build
npm test
node scripts/check-public.mjs     # no keys, tokens or secret files in what you are about to publish
```

- Climber is a generic harness: models, MCP servers and the model-switch hook are configuration
  (`config.example.jsonc`, `relay/relay.config.example.jsonc`), never hard-coded. Use
  `example.com` and documentation addresses in examples.
- `scripts/check-public.mjs` also reads your own private words (domain, IPs, user and host
  names) from `~/.climber/public-blocklist` or `.git/info/public-blocklist`, one regular
  expression per line. To run it on every push, add `.git/hooks/pre-push`:

  ```sh
  #!/bin/sh
  exec node "$(git rev-parse --show-toplevel)/scripts/check-public.mjs" --pre-push "$1"
  ```

  Add `--only-branches main --release-tags` to let only `main` and release tags `vX.Y.Z` on it go out.
- The wire protocol is described in `docs/PROTOCOL.md`; open items are in `docs/GAPS.md`.

## Versions and releases

The whole repository has one version ([SemVer](https://semver.org/); before 1.0 a minor version
may change behaviour or the protocol). `npm test` checks that every place holding it agrees;
never edit the numbers by hand.

- Choosing the step: `patch` for fixes only; `minor` for new features, changed behaviour or a new
  protocol number; `major` for 1.0 and, after it, for breaking changes.
- `main` always carries the version of the next release, so every build that gets installed says
  what it is. The first change after a release raises it, in the same commit:
  `node scripts/release.mjs next <patch|minor|major>` sets the last release raised by that step,
  and never lowers it (a feature after a fix: 0.4.1 → 0.5.0; another fix after a feature: stays
  0.5.0). `npm test` fails when code changed since the last release tag but the version did not.
- Pushes to `main` are not releases. A release is a tag `vX.Y.Z`, made by
  `node scripts/release.mjs release` on a clean `main`: it adds a `CHANGELOG.md` section from the
  commit subjects since the last tag (try `--dry-run` first), commits `Release vX.Y.Z` and tags
  the version `main` carries. It pushes nothing. (`release.mjs <patch|minor|major>` does `next`
  and `release` in one go.)
- `git push origin main vX.Y.Z` then lets CI (`.github/workflows/release.yml`) build and test the
  tag, package the extension (`climber-vscode-vX.Y.Z.vsix`) and create the GitHub Release.
- Separate from the version: the protocol number (`docs/PROTOCOL.md`) decides which parts can talk
  to each other, and the sidecar build ID (`<time>-<hash>`) tells builds apart between releases.
  `/version` shows all of them.
