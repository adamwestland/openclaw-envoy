# Changelog

## 0.3.9 (2026-12-20)

- Fix: on OpenClaw 2026.12.8, the main agent could not read a chat after a closed or quiet notice. OpenClaw marks
  those automatic turns as not from the owner, with no sender, and Envoy refused them. `envoy_status`,
  `envoy_result`, `envoy_stop` and the dashboard now allow a turn with no sender, so the main agent can read a chat
  and stop it as the quiet notice asks. Stopping only removes access. A turn from a known sender who is not an owner
  is still refused. `envoy_start` and `envoy_nudge` stay owner-only.
- The closed and quiet notices now give the outcome: how many messages they sent, and their last message cut to one
  line and marked as untrusted data. When they sent nothing, the notice says there is nothing to read.

## 0.3.8 (2026-12-17)

- New: `envoy_nudge` sends one follow-up message into an open chat where the business has not replied. Like the
  first message, it is sent word for word and needs the owner's quoted yes to those exact words. It refuses when there
  is no open chat for the number, when the business already sent any message, when the chat already has its
  follow-up (`maxNudges`, default 1, 0 turns follow-ups off), or within `minNudgeGapHours` (default 4) of the last
  message Envoy sent. Owner turns only.
- A follow-up does not restart the no-reply window: a chat with no reply still closes `noReplyHours` (72) after the
  first message. A follow-up does not count as an envoy reply.
- The follow-up is saved on the chat before it is sent, so two follow-ups at the same moment cannot both pass the
  limit. If the send fails, it is taken back and the chat stays open.
- `envoy_status`, `envoy_result` and the dashboard data show follow-ups. The envoy is told about a follow-up on its
  next turn.
- Existing installs: run `openclaw envoy setup` again to give your main agent `envoy_nudge`.
- Docs: SECURITY.md explains the `host-patch` install warning for `globalThis.*` (three shared maps under Envoy's
  own keys; nothing patched).

## 0.3.7 (2026-12-12)

- Change: a new chat with a business Envoy has written to before may use the earlier chat as context, so a
  follow-up does not ask again what they already answered. The envoy follows only the new chat's brief and shares
  only what that brief allows. (0.3.6 told it to ignore earlier chats.)

## 0.3.6 (2026-12-12)

Fixes from the second WhatsApp test, on OpenClaw 2026.12.8.

- Fix: Envoy still saved none of the business's replies. OpenClaw 12.8's WhatsApp channel sends message_received to
  plugins only when `channels.whatsapp.pluginHooks.messageReceived` is on, and it is off by default. Envoy now
  records their message from the envoy's own turn, which runs for every message routed to it. A rebuilt turn, or a
  message message_received already recorded, is not counted twice. Envoy does not turn on the WhatsApp setting,
  because that would send every WhatsApp message to every plugin.
- Fix: the envoy remembered an earlier chat with the same number ("Hi again"). OpenClaw keeps one conversation per
  number. The envoy is now told when its chat started, and to ignore and not mention anything from before.

## 0.3.5 (2026-12-12)

- Fix: two chats started at the same moment could overwrite each other's saved state, leaving a business number
  allowed and routed to the envoy with no chat tracking it (ClawScan, CWE-362). Start, stop, limit closes, the timer
  pass and the gateway-start check now run one at a time across every plugin copy. Each one checks the rules, writes
  the config and saves the state together, against the latest state.
- Fix: if the chat cannot be saved after its route was added, Envoy removes the route again.
- At gateway start, Envoy removes any route to the envoy agent that no open chat owns, with its allowlist entry.
- README: tested end to end on OpenClaw 2026.12.8.

## 0.3.4 (2026-12-12)

Fixes from the first end-to-end WhatsApp test, on OpenClaw 2026.12.8.

- Fix: Envoy saved none of the business's replies. OpenClaw 12.8 can load several copies of a plugin in one
  gateway, and the copy that receives incoming messages kept the state it loaded at startup, before the chat
  existed. Every copy now rereads the state file when another copy changed it, and updates to the file run one at a
  time across copies. Sends in flight are counted across copies too, so the reply cap is not reached early.
- Fix: the gateway's reply prefix (for example "[Nell]") reached the business on the envoy's replies and gave away
  the assistant's name. Envoy now removes the configured prefix from the envoy's messages. Replies to the owner keep it.
- The `envoy_start` description now tells the agent to show the owner the exact first message and wait for a yes to
  it. A request to use Envoy is not the yes.

## 0.3.3 (2026-12-03)

- Fix: limits are enforced at once, not only by the 60-second timer (ClawScan MCP05). The reply cap is exact
  (with a cap of 15, the 16th envoy reply is blocked). The send guard blocks envoy sends to a chat at its reply cap,
  message cap or maximum age, and counts sends still in flight so parallel sends cannot pass the cap. A chat closes
  the moment it reaches a limit, and the envoy gets NO_REPLY for it. The timer stays as cleanup.

## 0.3.2 (2026-12-02)

- Fix: `openclaw envoy setup` now edits only the saved config. Before, it wrote back OpenClaw's runtime view, which
  pinned about 15 default settings (for example `messages.queue` and `agents.defaults`) into `openclaw.json`. If you
  ran setup with 0.3.0 or 0.3.1, compare your config with a backup and remove keys you did not set. (Adding any agent
  makes OpenClaw itself write a few keys such as `agents.ownership` and `bindings`; those are expected.)

## 0.3.1 (2026-12-02)

- Fix: 0.3.0 failed to load when installed from ClawHub ("Cannot find package 'typebox'"), because ClawHub
  installs do not install npm dependencies. The plugin is now one bundled file with no runtime dependencies,
  and CI checks that it stays that way.

## 0.3.0 (2026-12-02)

- New: `openclaw envoy setup` sets Envoy up in one config edit (helper agent, hook access, owner, allow list,
  tools), with `--dry-run`, `--no-tools`, `--owner`, `--main-agent`, `--helper-agent` and `--yes`.
- New: until setup has run, every tool says "Envoy is not set up yet" and names the command.
- New: labels for the plugin settings form.
- Fix: Envoy's config edits now reach OpenClaw. OpenClaw writes the draft it passes to a config edit and
  ignores the returned config, so in 0.2.x and earlier `envoy_start` sent the first message without adding
  the route or the allowlist entry, and replies were dropped. Upgrade from any earlier version.
- Fix: no `api.runtime` access while OpenClaw only reads the plugin's CLI commands.

## 0.2.4 (2026-12-02)

- README: the research mission is a list instead of a narrow table, number forms have their own heading,
  and the contributing and security links point to GitHub so they work on ClawHub.

## 0.2.3 (2026-12-02)

- Fix: Envoy only adds a business to an allowlist that admits exactly one WhatsApp account. A default-account
  chat needs every other account to have its own `allowFrom`, and a chat on another account needs that account
  to have its own `allowFrom` already. Otherwise `envoy_start` refuses, and at gateway start an affected chat is
  closed instead of re-admitted (ClawScan MCP07: shared admission across accounts).
- Fix: opening a chat on an account with no allowlist of its own no longer creates one that would replace the
  list it inherits.

## 0.2.2 (2026-12-02)

- Fix: messages, envoy replies, the brief and the send guard match a chat only on its own WhatsApp account.
  An event with no account counts as the default account (ClawScan finding: cross-account transcript).
- Fix: transcripts are bounded. Stored messages are cut at 4,000 characters, a chat closes at 200 messages,
  after 72 quiet hours (even after they replied) or after 14 days, and only the last 50 closed chats are kept.
  All limits are settings (ClawScan MCP05).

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
