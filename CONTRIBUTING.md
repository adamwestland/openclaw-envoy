# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Before you start

- For a new mission type (for example quotes or booking), open an issue first. Each mission needs its own
  rules for what the envoy may share and agree to.
- Report security problems privately. See [SECURITY.md](SECURITY.md).

## Development

```bash
npm install
npm test
npm run typecheck
npm run build
```

- Write the test first and see it fail, then make it pass.
- Keep guardrails in the core (`src/envoy.ts`, `src/config-edit.ts`, `src/chats.ts`), not only in the tool layer.
- Use made-up numbers in tests (for example `+1 416 555 01xx`). Never commit real phone numbers, tokens or chats.

## Bug reports

Please include your Envoy version, your OpenClaw version (`openclaw --version`) and the channel.
