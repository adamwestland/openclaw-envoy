import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSettings, registerEnvoy, TOOL_NAMES, type PluginDeps } from "../src/plugin.js";

const OWNER = "+14165550100";
const BIZ = "+525512345678";

function fakeApi(pluginConfig: Record<string, unknown> = { ownerNumbers: [OWNER] }) {
  let config: any = {
    agents: { entries: { main: {}, envoy: {} } },
    channels: { whatsapp: { dmPolicy: "allowlist", allowFrom: [OWNER] } },
    bindings: [],
  };
  const tools: { factory: any; opts: any }[] = [];
  const hooks: Record<string, Function> = {};
  const services: any[] = [];
  const events: { text: string; opts: any }[] = [];
  const heartbeats: any[] = [];
  const writes: any[] = [];
  const methods: Record<string, { handler: Function; opts: any }> = {};
  const api: any = {
    id: "envoy",
    pluginConfig,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    runtime: {
      config: {
        current: () => structuredClone(config),
        // Same rule as OpenClaw 2026.11.3 (configMutationTransform): the mutated draft is written,
        // and whatever mutate returns is only passed back as `result`.
        mutateConfigFile: async (params: any) => {
          const draft = structuredClone(config);
          const result = await params.mutate(draft, {});
          config = draft;
          writes.push(params.afterWrite);
          return { result };
        },
      },
      system: {
        enqueueSystemEvent: (text: string, opts: any) => {
          events.push({ text, opts });
          return true;
        },
        requestHeartbeat: (opts: any) => heartbeats.push(opts),
      },
      state: { resolveStateDir: () => mkdtempSync(join(tmpdir(), "envoy-plugin-")) },
    },
    registerTool: (factory: any, opts: any) => tools.push({ factory, opts }),
    on: (name: string, handler: Function) => {
      hooks[name] = handler;
    },
    registerService: (service: any) => services.push(service),
    registerGatewayMethod: (name: string, handler: Function, opts: any) => {
      methods[name] = { handler, opts };
    },
  };
  return {
    api,
    tools,
    hooks,
    services,
    events,
    heartbeats,
    writes,
    methods,
    get config() {
      return config;
    },
  };
}

function fakeDeps(): PluginDeps & { sent: any[] } {
  const sent: any[] = [];
  return {
    sent,
    send: async (message) => {
      sent.push(message);
      return { ok: true };
    },
    mainSessionKey: () => "agent:main:main",
  };
}

function tool(f: ReturnType<typeof fakeApi>, name: string, ctx: any = { agentId: "main", senderIsOwner: true }) {
  const entry = f.tools.find((t) => t.opts.name === name)!;
  return entry.factory(ctx);
}

const startParams = {
  number: BIZ,
  label: "lab tests",
  mission: "research",
  brief: "Ask whether they offer a full blood panel, the price, and if an appointment is needed.",
  firstMessage: "Hola, tengo unas preguntas.",
  approved: "Owner on WhatsApp, 2026-12-02 11:58: 'yes send it'",
};

async function ready(f: ReturnType<typeof fakeApi>) {
  await f.services[0].start({ stateDir: "/unused", logger: f.api.logger });
}

describe("waking the main agent on newer OpenClaw (2026.12.1 and later)", () => {
  it("uses enqueueSessionEvent with the main agent id when the host has it, and no heartbeat call", async () => {
    const f = fakeApi();
    const sessionEvents: { text: string; opts: any }[] = [];
    delete f.api.runtime.system.requestHeartbeat;
    f.api.runtime.system.enqueueSessionEvent = (text: string, opts: any) => {
      sessionEvents.push({ text, opts });
      return { accepted: Promise.resolve({ ok: true }), settled: Promise.resolve({ status: "completed" }) };
    };
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    await tool(f, "envoy_start").execute("id", startParams);
    await f.hooks.message_received({ from: BIZ, content: "Sí" }, { channelId: "whatsapp" });
    await f.services[0].tickAt(new Date(Date.now() + 30 * 60_000));
    expect(sessionEvents).toHaveLength(1);
    expect(sessionEvents[0]!.text).toContain("envoy_result");
    expect(sessionEvents[0]!.opts).toMatchObject({ agentId: "main", sessionKey: "agent:main:main" });
    expect(f.events).toHaveLength(0);
  });

  it("falls back to a queued system event when the new call is refused", async () => {
    const f = fakeApi();
    delete f.api.runtime.system.requestHeartbeat;
    f.api.runtime.system.enqueueSessionEvent = () => ({
      accepted: Promise.resolve({ ok: false, error: "busy" }),
      settled: Promise.resolve({ status: "cancelled" }),
    });
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    await tool(f, "envoy_start").execute("id", startParams);
    await f.hooks.message_received({ from: BIZ, content: "Sí" }, { channelId: "whatsapp" });
    await f.services[0].tickAt(new Date(Date.now() + 30 * 60_000));
    expect(f.events).toHaveLength(1);
    expect(f.events[0]!.opts).toMatchObject({ agentId: "main", sessionKey: "agent:main:main" });
  });
});

describe("host self-check", () => {
  it("refuses envoy_start and names the missing feature when the host cannot write config", async () => {
    const f = fakeApi();
    delete f.api.runtime.config.mutateConfigFile;
    const warnings: string[] = [];
    f.api.logger.warn = (m: string) => warnings.push(m);
    const deps = fakeDeps();
    registerEnvoy(f.api, deps);
    await ready(f);
    const result = await tool(f, "envoy_start").execute("id", startParams);
    expect(result.content[0].text).toMatch(/runtime\.config\.mutateConfigFile/);
    expect(deps.sent).toEqual([]);
    expect(warnings.join("\n")).toMatch(/mutateConfigFile/);
  });

  it("refuses envoy_start when the host has no way to wake the main agent", async () => {
    const f = fakeApi();
    delete f.api.runtime.system.requestHeartbeat;
    const result = await (async () => {
      registerEnvoy(f.api, fakeDeps());
      await ready(f);
      return tool(f, "envoy_start").execute("id", startParams);
    })();
    expect(result.content[0].text).toMatch(/wake/i);
  });

  it("still lets envoy_stop and envoy_status work, so open chats can be closed", async () => {
    const f = fakeApi();
    delete f.api.runtime.system.requestHeartbeat;
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    const result = await tool(f, "envoy_status").execute("id", {});
    expect(result.content[0].text).toMatch(/no open envoy chats/i);
  });
});

describe("parseSettings", () => {
  it("needs at least one owner number", () => {
    expect(() => parseSettings({})).toThrow(/not set up yet.*openclaw envoy setup/);
  });

  it("fills in defaults", () => {
    const s = parseSettings({ ownerNumbers: ["+1 416 555 0100"] });
    expect(s.owners).toEqual([OWNER]);
    expect(s.helperAgentId).toBe("envoy");
    expect(s.accountId).toBe("default");
    expect(s.afterWrite).toBe("auto");
    expect(s.allowedCountryCodes).toEqual([]);
    expect(s.limits.maxOpenChats).toBe(5);
  });

  it("takes the operator's limits", () => {
    const s = parseSettings({ ownerNumbers: [OWNER], maxOpenChats: 2, afterWrite: "restart", helperAgentId: "scout" });
    expect(s.limits.maxOpenChats).toBe(2);
    expect(s.afterWrite).toBe("restart");
    expect(s.helperAgentId).toBe("scout");
  });
});

describe("registerEnvoy", () => {
  it("registers the tools as optional, plus the hooks and the timer service", () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    expect(f.tools.map((t) => t.opts.name).sort()).toEqual([...TOOL_NAMES].sort());
    expect(f.tools.every((t) => t.opts.optional === true)).toBe(true);
    expect(f.tools.every((t) => t.opts.workspaceAccess === false)).toBe(true);
    expect(Object.keys(f.hooks).sort()).toEqual(
      ["before_prompt_build", "gateway_start", "message_received", "message_sending", "message_sent"].sort(),
    );
    expect(f.services).toHaveLength(1);
  });

  it("tells the agent to show the first message and wait for the owner's yes to it (live test, 2026-12-12)", () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    const start = tool(f, "envoy_start", { agentId: "main", senderIsOwner: true });
    expect(start.description).toMatch(/show the owner the exact first message/i);
    expect(start.description).toMatch(/request to use Envoy is not the yes/i);
  });

  it("tells the agent to show the exact follow-up text and wait for the owner's yes to it", () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    const nudge = tool(f, "envoy_nudge", { agentId: "main", senderIsOwner: true });
    expect(nudge.description).toMatch(/show the owner the exact follow-up text/i);
    expect(nudge.description).toMatch(/request to nudge or follow up is not the yes/i);
    expect(nudge.description).toMatch(/At most 1 per chat, at least 4 hours/);
    expect(nudge.description).toMatch(/still closes 72 hours after the first message/);
  });

  it("refuses envoy_nudge from a turn that is not the owner's, and too soon from the owner", async () => {
    const f = fakeApi();
    const deps = fakeDeps();
    registerEnvoy(f.api, deps);
    await ready(f);
    await tool(f, "envoy_start").execute("id", startParams);
    const nudgeParams = { number: BIZ, text: "Hola de nuevo.", approved: "Owner on WhatsApp: 'yes send the follow-up'" };
    const stranger = await tool(f, "envoy_nudge", { agentId: "main", senderIsOwner: false }).execute("id", nudgeParams);
    expect(stranger.content[0].text).toMatch(/^Refused: only the owner/);
    const owner = await tool(f, "envoy_nudge").execute("id", nudgeParams);
    expect(owner.content[0].text).toMatch(/too soon/i);
    expect(deps.sent).toHaveLength(1);
    const status = await tool(f, "envoy_status").execute("id", {});
    expect(status.content[0].text).toMatch(/0 follow-ups \(nudges\)/);
  });

  it("never gives the tools to the helper agent", () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    for (const name of TOOL_NAMES) expect(tool(f, name, { agentId: "envoy", senderIsOwner: true })).toBeNull();
  });

  it("registers tools that refuse to work when the config is missing owner numbers", async () => {
    const f = fakeApi({});
    registerEnvoy(f.api, fakeDeps());
    await ready(f).catch(() => undefined);
    const result = await tool(f, "envoy_status").execute("id", {});
    expect(result.content[0].text).toMatch(/not set up yet.*openclaw envoy setup/i);
  });

  it("runs a whole chat: start, inbound, helper context, quiet wake, result, stop", async () => {
    const f = fakeApi();
    const deps = fakeDeps();
    registerEnvoy(f.api, deps);
    await ready(f);

    const started = await tool(f, "envoy_start").execute("id", startParams);
    expect(started.content[0].text).toMatch(/started/i);
    expect(deps.sent).toEqual([{ channel: "whatsapp", accountId: "default", to: BIZ, text: startParams.firstMessage }]);
    expect(f.config.channels.whatsapp.allowFrom).toContain(BIZ);

    await f.hooks.message_received(
      { from: "+5215512345678", content: "Sí, 900 pesos.", metadata: { senderE164: "+5215512345678" } },
      { channelId: "whatsapp", accountId: "default" },
    );

    const prompt = await f.hooks.before_prompt_build(
      { prompt: "x" },
      { agentId: "envoy", channel: "whatsapp", senderId: "+5215512345678" },
    );
    expect(prompt.appendSystemContext).toContain("full blood panel");
    expect(prompt.toolsAllow).toEqual([]);

    expect(await f.hooks.before_prompt_build({ prompt: "x" }, { agentId: "main", channel: "whatsapp", senderId: OWNER })).toBeUndefined();

    const result = await tool(f, "envoy_result").execute("id", { number: BIZ });
    expect(result.content[0].text).toContain("Sí, 900 pesos.");

    const stopped = await tool(f, "envoy_stop", { agentId: "main" }).execute("id", { number: BIZ });
    expect(stopped.content[0].text).toMatch(/stopped/i);
    expect(f.config.channels.whatsapp.allowFrom).toEqual([OWNER]);

    const cancel = await f.hooks.message_sending({ to: BIZ, content: "late" }, { channelId: "whatsapp", sessionKey: "agent:main:main" });
    expect(cancel).toEqual({ cancel: true, cancelReason: expect.stringMatching(/envoy/i) });
  });

  it("removes the gateway's reply prefix from the envoy's messages to the business", async () => {
    const f = fakeApi();
    f.config.messages = { ...(f.config.messages ?? {}), responsePrefix: "[Bot]" };
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    await tool(f, "envoy_start").execute("id", startParams);
    const helper = { channelId: "whatsapp", sessionKey: "agent:envoy:whatsapp:direct:" + BIZ };
    expect(await f.hooks.message_sending({ to: BIZ, content: "[Bot] ¿Precio?" }, helper)).toEqual({ content: "¿Precio?" });
    expect(await f.hooks.message_sending({ to: BIZ, content: "¿Precio?" }, helper)).toBeUndefined();
  });

  it("records the business's message from the envoy's turn, without message_received", async () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    await tool(f, "envoy_start").execute("id", startParams);
    await f.hooks.before_prompt_build(
      { prompt: "wrapped", currentUserMessage: "Son 50 pesos la visita.", currentUserMessageId: "m1", messages: [] },
      { agentId: "envoy", channel: "whatsapp", senderId: BIZ },
    );
    const result = await tool(f, "envoy_result").execute("id", { number: BIZ });
    expect(result.content[0].text).toContain("Son 50 pesos la visita.");
  });

  it("refuses envoy_start from a turn that is not the owner's", async () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    const result = await tool(f, "envoy_start", { agentId: "main", senderIsOwner: false }).execute("id", startParams);
    expect(result.content[0].text).toMatch(/refused/i);
    expect(f.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
  });

  it("wakes the main session through a system event and a heartbeat", async () => {
    const f = fakeApi();
    const deps = fakeDeps();
    registerEnvoy(f.api, deps);
    await ready(f);
    await tool(f, "envoy_start").execute("id", startParams);
    await f.hooks.message_received({ from: BIZ, content: "Sí" }, { channelId: "whatsapp" });
    // Run the timer as if 30 minutes passed.
    const service = f.services[0];
    await service.tickAt(new Date(Date.now() + 30 * 60_000));
    expect(f.events[0]!.text).toContain("envoy_result");
    expect(f.events[0]!.opts.sessionKey).toBe("agent:main:main");
    expect(f.heartbeats[0]).toMatchObject({ intent: "immediate", sessionKey: "agent:main:main" });
  });
});

async function call(f: ReturnType<typeof fakeApi>, method: string, params: any = {}) {
  let out: { ok: boolean; payload: any; error?: any } | undefined;
  await f.methods[method]!.handler({ params, client: {}, respond: (ok: boolean, payload: any, error?: any) => (out = { ok, payload, error }) });
  return out!;
}

describe("dashboard methods", () => {
  it("registers a read method for the chat list and a write method for stop", () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    expect(f.methods["envoy.chats.list"]!.opts).toMatchObject({ scope: "operator.read" });
    expect(f.methods["envoy.chats.stop"]!.opts).toMatchObject({ scope: "operator.write" });
  });

  it("lists chats and stops one", async () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    await tool(f, "envoy_start").execute("id", startParams);
    const list = await call(f, "envoy.chats.list");
    expect(list.ok).toBe(true);
    expect(list.payload.open[0].number).toBe(BIZ);
    const stopped = await call(f, "envoy.chats.stop", { number: BIZ });
    expect(stopped.ok).toBe(true);
    expect(f.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
  });

  it("answers a bad stop request with an error, not a crash", async () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    const res = await call(f, "envoy.chats.stop", {});
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe("INVALID_REQUEST");
  });

  it("matches the manifest's dashboard bindings and action verbs", async () => {
    const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    expect(manifest.dashboard.dataBindings).toEqual([
      expect.objectContaining({ id: "chats.list", method: "envoy.chats.list" }),
    ]);
    expect(manifest.dashboard.actionVerbs).toEqual([
      expect.objectContaining({ id: "stop", method: "envoy.chats.stop" }),
    ]);
  });
});

describe("envoy_widget", () => {
  it("returns the widget page and how to pin it with the two grants", async () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    const res = await tool(f, "envoy_widget").execute("id", {});
    const text = res.content[0].text;
    expect(text).toContain("show_widget");
    expect(text).toContain("envoy.chats.list");
    expect(text).toContain("envoy.stop");
    expect(res.details.widget_code).toMatch(/<div|<section|<main/);
  });
});

describe("tools pass the trusted caller to every operation", () => {
  const stranger = { agentId: "main", senderIsOwner: false, requesterSenderId: "+14165550199" };

  it("refuses status, result, stop and widget for a turn from someone else, and changes nothing", async () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    await tool(f, "envoy_start").execute("id", startParams);
    const before = structuredClone(f.config);
    for (const [name, params] of [
      ["envoy_status", {}],
      ["envoy_result", { number: BIZ }],
      ["envoy_stop", { number: BIZ }],
      ["envoy_widget", {}],
    ] as const) {
      const res = await tool(f, name, stranger).execute("id", params);
      expect(res.content[0].text, name).toMatch(/refused/i);
    }
    expect(f.config).toEqual(before);
  });

  it("lets a system turn marked not-owner with no sender read and stop chats (OpenClaw 12.8, nell 2026-12-20)", async () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    await tool(f, "envoy_start").execute("id", startParams);
    const system = { agentId: "main", senderIsOwner: false };
    expect((await tool(f, "envoy_result", system).execute("id", { number: BIZ })).content[0].text).toContain("lab tests");
    expect((await tool(f, "envoy_status", system).execute("id", {})).content[0].text).not.toMatch(/refused/i);
    expect((await tool(f, "envoy_widget", system).execute("id", {})).content[0].text).not.toMatch(/refused/i);
    expect((await tool(f, "envoy_stop", system).execute("id", { number: BIZ })).content[0].text).toMatch(/stopped/i);
  });

  it("lets a turn with no sender (a timer wake-up) read and stop chats", async () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    await tool(f, "envoy_start").execute("id", startParams);
    expect((await tool(f, "envoy_result", { agentId: "main" }).execute("id", { number: BIZ })).content[0].text).toContain("lab tests");
    expect((await tool(f, "envoy_stop", { agentId: "main" }).execute("id", { number: BIZ })).content[0].text).toMatch(/stopped/i);
  });
});

describe("hooks pass the account", () => {
  it("does not record a message that arrives on another account", async () => {
    const f = fakeApi();
    registerEnvoy(f.api, fakeDeps());
    await ready(f);
    await tool(f, "envoy_start").execute("id", startParams);
    await f.hooks.message_received({ from: BIZ, content: "other account" }, { channelId: "whatsapp", accountId: "work" });
    const res = await tool(f, "envoy_result").execute("id", { number: BIZ });
    expect(res.content[0].text).not.toContain("other account");
  });

  it("takes the nudge limits, and maxNudges 0 turns nudges off", () => {
    expect(parseSettings({ ownerNumbers: [OWNER] }).limits).toMatchObject({ maxNudges: 1, minNudgeGapHours: 4 });
    expect(parseSettings({ ownerNumbers: [OWNER], maxNudges: 0, minNudgeGapHours: 8 }).limits).toMatchObject({ maxNudges: 0, minNudgeGapHours: 8 });
    expect(parseSettings({ ownerNumbers: [OWNER], maxNudges: -1 }).limits.maxNudges).toBe(1);
  });

  it("accepts the new limits in config", () => {
    const s = parseSettings({ ownerNumbers: [OWNER], maxMessagesPerChat: 50, idleHours: 24, maxChatDays: 7, maxMessageChars: 1000, maxClosedChats: 10 });
    expect(s.limits).toMatchObject({ maxMessagesPerChat: 50, idleHours: 24, maxChatDays: 7, maxMessageChars: 1000, maxClosedChats: 10 });
  });
});

describe("setup command", () => {
  it("registers the envoy CLI command with a descriptor", () => {
    const f = fakeApi();
    const cli: any[] = [];
    f.api.registerCli = (registrar: any, opts: any) => cli.push({ registrar, opts });
    registerEnvoy(f.api, fakeDeps());
    expect(cli[0].opts.descriptors).toEqual([expect.objectContaining({ name: "envoy", hasSubcommands: true })]);
  });

  it("is in the manifest, and owner numbers are no longer required there", () => {
    const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    expect(manifest.cliCommands).toEqual([expect.objectContaining({ name: "envoy", hasSubcommands: true })]);
    expect(manifest.configSchema.required ?? []).not.toContain("ownerNumbers");
    expect(manifest.uiHints.ownerNumbers.label).toBeDefined();
  });
});

describe("CLI metadata registration", () => {
  it("does not touch api.runtime during cli-metadata registration, and still registers the command", () => {
    const f = fakeApi();
    const cli: any[] = [];
    f.api.registerCli = (registrar: any, opts: any) => cli.push(opts);
    f.api.registrationMode = "cli-metadata";
    Object.defineProperty(f.api, "runtime", {
      get() {
        throw new Error("runtime is intentionally unavailable during cli-metadata registration");
      },
    });
    const warnings: string[] = [];
    f.api.logger.warn = (m: string) => warnings.push(m);
    expect(() => registerEnvoy(f.api, fakeDeps())).not.toThrow();
    expect(cli).toHaveLength(1);
    expect(warnings).toEqual([]);
  });
});
