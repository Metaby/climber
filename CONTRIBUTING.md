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
- The check also reports long random strings (hex from 32 characters, base64 and the like from 24),
  since a key may have no known format. If one is harmless test data, add the comment
  `check-public: allow` to its line.
- The wire protocol is described in `docs/PROTOCOL.md`; open items are in `docs/GAPS.md`.

## Versions and releases

The whole repository has one version ([SemVer](https://semver.org/); before 1.0 a minor version
may change behaviour or the protocol). `npm test` checks that every place holding it agrees;
never edit the numbers by hand.

- Every change gets its own version, so every build that gets installed says what it is: raise the
  last digit in the same commit with `node scripts/release.mjs next patch` (0.5.1 → 0.5.2), for
  fixes and features alike. `npm test` fails when code changed since the version was last set.
  What ships nowhere keeps the version: Markdown, the workflows in `.github/` and `scripts/`.
- The middle digit (`next minor`) and the first (`next major`, for 1.0) change only by the
  maintainer's decision.
- Pushes to `main` are not releases. A release is a tag `vX.Y.Z`, made by
  `node scripts/release.mjs release` on a clean `main`: it adds a `CHANGELOG.md` section from the
  commit subjects since the last tag (try `--dry-run` first), commits `Release vX.Y.Z` and tags
  the version `main` carries. It pushes nothing. (`release.mjs <patch|minor|major>` does `next`
  and `release` in one go.)
- `git push origin main vX.Y.Z` then lets CI (`.github/workflows/release.yml`) build and test the
  tag, package the extension (`climber-vscode-vX.Y.Z.vsix`) and create the GitHub Release.
- Separate from the version: the protocol number (`docs/PROTOCOL.md`) decides which parts can talk
  to each other, and the sidecar build ID (`<time>-<hash>`) lets VS Code replace an older running sidecar.
  `/version` shows the versions and protocols.
