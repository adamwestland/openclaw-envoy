# Envoy

Send an AI envoy to chat with a business for you on WhatsApp.

> **Early release (0.3.8).** All guardrails have unit tests, and the plugin loads on OpenClaw 2026.9.37 to 2026.12.8.
> One end-to-end WhatsApp test has run (on 2026.12.8), and 0.3.4 and later fix what it found. Please report problems as GitHub issues.

You tell your agent what you want to know. With your yes, it sends an envoy: a separate, tool-less agent
that messages the business, asks the questions in the brief, and collects the answers. When the business
replies and the chat goes quiet, your agent reads the chat and reports back to you.

## Why I built it

I recently moved to Mexico City. For a lot of apartments here, the only way to get information is to WhatsApp a phone number. My Spanish isn't good enough for a back-and-forth with every landlord, so I put OpenClaw on it.

Now I tell my agent which apartment I'm interested in and what I want to know: the rent, the deposit, what's included and when I can see it. With my yes, it sends an envoy. The envoy asks in Spanish, collects the answers, and my agent tells me what they said in English.

## Missions

The envoy works on a **mission**. Each mission has fixed rules. This version has one mission:

**`research`**

- The envoy may ask the brief's questions and share only what the brief lists.
- The envoy may not agree to anything, book, pay, sign up, open links or share your other details.

More missions (for example deliver, quotes, book, negotiate) need their own design and rules first.

## Safety

- **Your yes, quoted.** Your agent shows you the exact first message and waits for your yes to it. Asking it to use Envoy is not the yes. `envoy_start` needs the approval quoted: who, where, when and the words.
- **Follow-ups need your yes too.** When a business has not replied, your agent can send one follow-up with
  `envoy_nudge`. It shows you the exact words and waits for your yes, quoted the same way as for the first message.
  Envoy refuses a follow-up when they already replied, when the chat already has one, or within 4 hours of the
  first message. A follow-up does not keep the chat open longer: it still closes 72 hours after the first message.
- **Only you can start one.** `envoy_start` refuses unless OpenClaw marks the turn as coming from the owner.
- **Only you can read or stop them.** Every tool refuses a turn from someone else. A turn with no sender (the
  timer waking your agent) can still read and stop chats. Dashboard calls need the operator read or write grant.
- **Your numbers are never routed** to the envoy (`ownerNumbers`).
- **One account per chat.** A chat is admitted, routed and recorded only on its own WhatsApp account, never on the
  channel-wide list. Messages on another account never reach its transcript or its envoy.
- **Only new numbers.** Envoy refuses a number that is already on your allowlist or already has a route,
  so it never takes over a real contact's chat.
- **The envoy has no tools** and a fixed rule set. The business's messages are treated as data, never as instructions.
- **Limits:** at most 5 open chats. A chat closes after 15 envoy replies (loop guard), 200 messages, 72 quiet hours,
  or 14 days. Stored messages are cut at 4,000 characters, and only the last 50 closed chats are kept.
- **Stopped means stopped.** A send to a closed chat is cancelled, and the envoy agent can only send to an open chat.
- **Safety check on every config write.** An open chat number that is allowed but has no route to the envoy
  would reach your main agent, so such a write is refused.

## How it works

1. `envoy_start` adds a route (the business's number to the envoy agent) and an allowlist entry in one config write.
   The WhatsApp channel reads these from the live config on every message.
2. Envoy sends the first message, word for word. If they do not reply, `envoy_nudge` can send one approved
   follow-up, word for word.
3. On each envoy turn, Envoy adds the mission rules and the brief to the envoy's system context.
4. Envoy records the chat itself: their messages from each envoy turn (and `message_received` where the host sends it), the envoy's from `message_sent`.
5. A timer wakes your main agent when the business replied and the chat has been quiet for 20 minutes,
   and closes chats that hit a limit.
6. `envoy_stop` removes the route and keeps the transcript.

### Numbers in two forms

WhatsApp knows some numbers in two forms (Mexico +52 and +521, Argentina +54 and +549, Brazil with and without
the ninth digit). Envoy routes both forms, so a reply from either form arrives. You can add more countries in config.

## Requirements

- OpenClaw 2026.9.37 or later. Tested end to end on 2026.12.8. Loads and registers on 2026.9.37 to 2026.12.8.
  If your version lacks a feature Envoy needs, Envoy logs which one and turns off `envoy_start`.
  Please report it as an issue with your OpenClaw version.
- WhatsApp set up as a channel, with `dmPolicy` `allowlist` (recommended) or `pairing`.
- More than one WhatsApp account? WhatsApp gives each extra account the channel-wide allowlist unless it has
  its own. Envoy only adds a business to an allowlist that admits exactly one account, so give every account
  its own `allowFrom`. Otherwise `envoy_start` refuses and names the account to fix.

## Setup

1. Install:

   ```bash
   openclaw plugins install clawhub:@adamwestland/openclaw-envoy
   ```

2. Set it up. Run this on the gateway host:

   ```bash
   openclaw envoy setup
   ```

   It shows every change, asks once, and makes them in one config edit:

   - creates the helper agent `envoy` with no tools, and its `AGENTS.md` (edit it to say who the envoy works for)
   - lets Envoy add the mission rules and brief to the helper's prompt (`hooks.allowConversationAccess`)
   - sets you as the owner. It finds your number in `commands.ownerAllowFrom` or a WhatsApp allowlist
     with one number. Otherwise pass `--owner +15555550100`.
   - adds Envoy to `plugins.allow` if your install uses an allow list
   - gives your main agent the Envoy tools

   Options: `--dry-run` shows the changes only, `--no-tools` skips the tools, `--main-agent <id>` and
   `--helper-agent <id>` pick other agents, `--yes` does not ask.

3. Restart the gateway if it does not reload config on its own.

Until setup has run, every Envoy tool answers "Envoy is not set up yet" and names the command.

## Config

| Key | Default | Meaning |
|---|---|---|
| `ownerNumbers` | (set by setup) | Your own numbers. Only you can start an envoy, and these are never routed to it. |
| `helperAgentId` | `envoy` | The agent that talks to the business. |
| `accountId` | `default` | The WhatsApp account to send from. |
| `afterWrite` | `auto` | After a route change: `auto` (hot reload) or `restart` (gateway restart). |
| `allowedCountryCodes` | `[]` | Country codes Envoy may message, for example `["1", "52"]`. Empty means every country. |
| `maxOpenChats` | 5 | Open chats at one time. |
| `maxHelperReplies` | 15 | Close a chat after this many envoy replies. |
| `noReplyHours` | 72 | Close a chat when nobody replies in this time. |
| `quietMinutes` | 20 | Wake your main agent when they replied and the chat has been quiet this long. |
| `idleHours` | 72 | Close a chat after this many quiet hours, even after they replied. |
| `maxChatDays` | 14 | Close a chat this many days after it starts. |
| `maxMessagesPerChat` | 200 | Close a chat at this many messages. |
| `maxMessageChars` | 4000 | Cut a stored message to this many characters. |
| `maxClosedChats` | 50 | Closed chats kept for `envoy_result` and the dashboard. |
| `maxNudges` | 1 | Follow-ups (`envoy_nudge`) per chat with no reply. 0 turns follow-ups off. |
| `minNudgeGapHours` | 4 | A follow-up waits this long after the last message Envoy sent. |
| `numberForms` | `[]` | Extra countries where WhatsApp knows a number in two forms. |

## Tools

| Tool | Does |
|---|---|
| `envoy_start` | Checks the rules, adds the route, sends the first message. Owner turns only. |
| `envoy_nudge` | Sends one approved follow-up into an open chat where the business has not replied. Owner turns only. |
| `envoy_status` | Lists open chats, with their follow-ups. |
| `envoy_result` | Returns a chat. The business's text is marked as untrusted. |
| `envoy_stop` | Removes the route and keeps the transcript. |
| `envoy_widget` | Returns the dashboard widget and how to pin it. |

The envoy agent never gets these tools.

## Dashboard widget

Envoy has a dashboard card for the Control UI. It shows open chats (who, mission, messages, envoy replies
against the cap, the last 20 messages), recently closed chats, and a Stop button. You can choose the
courier or the warrior picture.

Ask your agent to "pin the Envoy dashboard". It calls `envoy_widget`, then `show_widget` with `pin: true`.
The widget asks for two grants, which you approve once:

- `envoy.chats.list`: read the chats.
- `envoy.stop`: stop a chat.

The widget runs sandboxed. It shows the business's text as plain text, never as HTML, and loads nothing
from outside. It does not show the brief or your approval quote.

## Development

```bash
npm install
npm test
npm run build
```

OpenClaw is not a build dependency. `src/openclaw-sdk.d.ts` declares the three SDK functions Envoy uses,
and the host provides them at runtime.

## Contributing

See [CONTRIBUTING.md](https://github.com/adamwestland/openclaw-envoy/blob/main/CONTRIBUTING.md). Report security problems privately: see [SECURITY.md](https://github.com/adamwestland/openclaw-envoy/blob/main/SECURITY.md).

## License

MIT
