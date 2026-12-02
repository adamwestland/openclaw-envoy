import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import { resolveMainSessionKeyFromConfig } from "openclaw/plugin-sdk/system-event-runtime";
import { registerEnvoy } from "./plugin.js";

export default definePluginEntry({
  id: "envoy",
  name: "Envoy",
  description: "Send an AI envoy to chat with a business for you, with an approval and strict guardrails.",
  register(api) {
    registerEnvoy(api, {
      async send({ channel, accountId, to, text }) {
        const result: any = await sendDurableMessageBatch({
          cfg: api.runtime.config.current({ clone: true }),
          channel,
          accountId,
          to,
          payloads: [{ text }],
        } as any);
        if (result?.status === "sent") return { ok: true };
        return { ok: false, error: `${result?.status ?? "unknown"}${result?.error ? `: ${String(result.error)}` : ""}` };
      },
      mainSessionKey: () => resolveMainSessionKeyFromConfig(),
    });
  },
});
