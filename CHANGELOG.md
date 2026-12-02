# Changelog

## 0.2.1 (2026-12-02)

- Fix: each chat is admitted and routed only on its own WhatsApp account. Gateway start no longer puts
  numbers on the channel-wide allowlist (ClawScan MCP07).
- Fix: every tool refuses a turn from someone other than the owner. A turn with no sender (a timer wake-up)
  can still read and stop chats (ClawScan MCP07).
- OpenClaw is no longer a build dependency.

## 0.2.0 (2026-12-02)

- Dashboard widget: open and recently closed chats, a Stop button, and a courier or warrior picture.
- Plugin icon.
- Works on OpenClaw 2026.9.37 to 2026.12.1, with a self-check that turns off `envoy_start` when a needed
  host feature is missing.
- Wakes the main agent with the new session event call on OpenClaw 2026.12.1.

## 0.1.0 (2026-12-02)

- First release: the research mission on WhatsApp, with an approval and strict guardrails.
