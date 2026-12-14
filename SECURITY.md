# Security policy

Envoy sends WhatsApp messages and changes your OpenClaw routing config, so security reports matter.

## Report a problem

Please report a vulnerability privately with GitHub's **Report a vulnerability** button on the
[Security tab](https://github.com/adamwestland/openclaw-envoy/security). Do not open a public issue.

Include:

- the Envoy version and your OpenClaw version
- what an attacker can do, and the steps to reproduce it
- your config, with phone numbers and tokens removed

This is a personal project, so a reply may take a while.

## What counts

For example: a way for someone other than the owner to start, read or stop an envoy chat; a business's
message that makes the envoy break its mission rules; a number admitted without a route to the envoy agent;
a send to a closed chat.

## The install warning about `globalThis`

On OpenClaw 2026.12.8, the install shows a `host-patch` runtime compatibility warning for `globalThis.*`.
OpenClaw can load more than one copy of a plugin in one gateway. Envoy keeps three maps on `globalThis` so its
copies share one state-file write queue, one count of sends in progress, and one lock for starting, stopping and
closing chats. Each map uses its own `Symbol.for("openclaw-envoy.*")` key. Envoy adds these keys only. It does not
replace or change any built-in, global function or Node module. The scan flags every write to a computed
`globalThis` key, so it cannot tell these apart from a patch. OpenClaw has no public SDK API for state shared
across plugin copies.

## Supported versions

Only the latest release gets fixes.
