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
- The wire protocol is described in `docs/PROTOCOL.md`; open items are in `docs/GAPS.md`.
