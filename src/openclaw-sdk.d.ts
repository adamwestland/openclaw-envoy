/**
 * Types for the three OpenClaw SDK exports Envoy uses. The host provides the real modules at runtime,
 * so the package does not need OpenClaw installed to build. Checked against OpenClaw 2026.11.3.
 */
declare module "openclaw/plugin-sdk/plugin-entry" {
  export function definePluginEntry(options: {
    id: string;
    name: string;
    description: string;
    register(api: any): void;
  }): unknown;
}

declare module "openclaw/plugin-sdk/channel-outbound" {
  export function sendDurableMessageBatch(params: {
    cfg: unknown;
    channel: string;
    to: string;
    accountId?: string;
    payloads: { text: string }[];
  }): Promise<{ status: "sent" | "suppressed" | "partial_failed" | "failed"; error?: unknown }>;
}

declare module "openclaw/plugin-sdk/system-event-runtime" {
  export function resolveMainSessionKeyFromConfig(): string;
}
