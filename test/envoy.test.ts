import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../src/chats.js";
import { Envoy, type Host, type Settings } from "../src/envoy.js";
import { StateStore } from "../src/store.js";

const OWNER = "+14165550100";
const BIZ = "+525512345678";
const BIZ_OLD = "+5215512345678";
const OWNER_CALL = { senderIsOwner: true };

class FakeHost implements Host {
  clock = new Date("2026-12-02T12:00:00Z");
  config: any = {
    agents: { entries: { main: {}, envoy: {} } },
    channels: { whatsapp: { dmPolicy: "allowlist", allowFrom: [OWNER] } },
    bindings: [],
  };
  sent: { channel: string; accountId: string; to: string; text: string }[] = [];
  woken: string[] = [];
  writes: string[] = [];
  sendResult: { ok: boolean; error?: string } = { ok: true };
  failNextWrite = false;

  now() {
    return this.clock;
  }
  readConfig() {
    return structuredClone(this.config);
  }
  writeDelayMs = 0;
  async mutateConfig(mutate: (cfg: any) => any, afterWrite: "auto" | "restart") {
    if (this.writeDelayMs) await new Promise((r) => setTimeout(r, this.writeDelayMs));
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error("Invalid config");
    }
    this.config = mutate(structuredClone(this.config));
    this.writes.push(afterWrite);
  }
  async send(message: { channel: string; accountId: string; to: string; text: string }) {
    this.sent.push(message);
    return this.sendResult;
  }
  wake(text: string) {
    this.woken.push(text);
  }
  log = { info: () => {}, warn: () => {} };
  advance(minutes: number) {
    this.clock = new Date(this.clock.getTime() + minutes * 60_000);
  }
}

const settings: Settings = {
  owners: [OWNER],
  helperAgentId: "envoy",
  accountId: "default",
  limits: DEFAULT_LIMITS,
  afterWrite: "auto",
  allowedCountryCodes: [],
};

const startArgs = {
  number: "+52 55 1234 5678",
  label: "lab tests",
  mission: "research",
  brief: "Ask whether they offer a full blood panel, the price, and if an appointment is needed.",
  firstMessage: "Hola, tengo unas preguntas sobre estudios de laboratorio.",
  approved: "Owner on WhatsApp, 2026-12-02 11:58: 'yes send it'",
};

let host: FakeHost;
let envoy: Envoy;

beforeEach(async () => {
  host = new FakeHost();
  envoy = new Envoy(host, new StateStore(mkdtempSync(join(tmpdir(), "envoy-"))), settings);
  await envoy.init();
});

describe("start", () => {
  it("opens the route for both number forms, sends the first message and records it", async () => {
    const result = await envoy.start(startArgs, OWNER_CALL);
    expect(result.number).toBe(BIZ);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER, BIZ, BIZ_OLD]);
    expect(host.config.bindings.map((b: any) => b.match.peer.id)).toEqual([BIZ, BIZ_OLD]);
    expect(host.sent).toEqual([{ channel: "whatsapp", accountId: "default", to: BIZ, text: startArgs.firstMessage }]);
    expect(host.writes).toEqual(["auto"]);
    const status = await envoy.status();
    expect(status.open[0]!.firstSentAt).toBeDefined();
  });

  it("refuses when the caller is not the owner, and changes nothing", async () => {
    await expect(envoy.start(startArgs, { senderIsOwner: false })).rejects.toThrow(/owner/i);
    await expect(envoy.start(startArgs, {})).rejects.toThrow(/owner/i);
    expect(host.sent).toEqual([]);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
  });

  it("accepts an owner caller identified by sender number when the owner flag is missing", async () => {
    await expect(envoy.start(startArgs, { senderId: OWNER })).resolves.toBeDefined();
  });

  it("refuses the owner's own number", async () => {
    await expect(envoy.start({ ...startArgs, number: OWNER }, OWNER_CALL)).rejects.toThrow(/owner/i);
    expect(host.sent).toEqual([]);
  });

  it("refuses a country outside the allowlist when the operator set one", async () => {
    const narrow = new Envoy(host, new StateStore(mkdtempSync(join(tmpdir(), "envoy-"))), {
      ...settings,
      allowedCountryCodes: ["1"],
    });
    await narrow.init();
    await expect(narrow.start(startArgs, OWNER_CALL)).rejects.toThrow(/country/i);
  });

  it("changes nothing when the config write fails", async () => {
    host.failNextWrite = true;
    await expect(envoy.start(startArgs, OWNER_CALL)).rejects.toThrow(/invalid config/i);
    expect(host.sent).toEqual([]);
    expect((await envoy.status()).open).toEqual([]);
  });

  it("undoes the route and closes the chat when the first send fails", async () => {
    host.sendResult = { ok: false, error: "not connected" };
    await expect(envoy.start(startArgs, OWNER_CALL)).rejects.toThrow(/not connected/i);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
    expect(host.config.bindings).toEqual([]);
    expect((await envoy.status()).open).toEqual([]);
  });

  it("uses a restart after the write when the operator asks for it", async () => {
    const restart = new Envoy(host, new StateStore(mkdtempSync(join(tmpdir(), "envoy-"))), {
      ...settings,
      afterWrite: "restart",
    });
    await restart.init();
    await restart.start(startArgs, OWNER_CALL);
    expect(host.writes).toEqual(["restart"]);
  });
});

describe("messages and the helper", () => {
  beforeEach(async () => {
    await envoy.start(startArgs, OWNER_CALL);
  });

  it("records their message from either number form", async () => {
    await envoy.onInbound({ channel: "whatsapp", from: BIZ_OLD, text: "Sí, 900 pesos." });
    const text = await envoy.result(BIZ);
    expect(text).toContain("Sí, 900 pesos.");
  });

  it("counts the helper's replies but not the echo of the first message", async () => {
    await envoy.onOutboundSent({ channel: "whatsapp", to: BIZ, text: startArgs.firstMessage, success: true });
    await envoy.onOutboundSent({ channel: "whatsapp", to: BIZ, text: "¿Necesito cita?", success: true });
    const chat = (await envoy.status()).open[0]!;
    expect(chat.helperReplies).toBe(1);
    expect(chat.messages.filter((m) => m.from === "envoy")).toHaveLength(2);
  });

  it("ignores failed sends", async () => {
    await envoy.onOutboundSent({ channel: "whatsapp", to: BIZ, text: "x", success: false });
    expect((await envoy.status()).open[0]!.helperReplies).toBe(0);
  });

  it("gives the helper its brief only for an open chat's sender", () => {
    expect(envoy.helperContextFor({ agentId: "envoy", channel: "whatsapp", senderId: BIZ_OLD })).toContain(
      "full blood panel",
    );
    expect(envoy.helperContextFor({ agentId: "main", channel: "whatsapp", senderId: BIZ })).toBeUndefined();
  });

  it("tells the helper to reply NO_REPLY when it runs for a number with no open chat", () => {
    expect(envoy.helperContextFor({ agentId: "envoy", channel: "whatsapp", senderId: "+447700900123" })).toMatch(
      /NO_REPLY/,
    );
  });
});

describe("send guard", () => {
  it("cancels helper sends to numbers without an open chat", async () => {
    expect(envoy.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: "agent:envoy:whatsapp:direct:x" })).toBe(
      true,
    );
  });

  it("allows helper sends to an open chat in either number form", async () => {
    await envoy.start(startArgs, OWNER_CALL);
    expect(envoy.shouldCancelSend({ channel: "whatsapp", to: BIZ_OLD, sessionKey: "agent:envoy:x" })).toBe(false);
  });

  it("cancels any send to a closed chat's number, whoever sends it", async () => {
    await envoy.start(startArgs, OWNER_CALL);
    await envoy.stop(BIZ);
    expect(envoy.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: "agent:main:main" })).toBe(true);
  });

  it("leaves the main agent's other sends alone", () => {
    expect(envoy.shouldCancelSend({ channel: "whatsapp", to: OWNER, sessionKey: "agent:main:main" })).toBe(false);
  });
});

describe("stop", () => {
  it("removes the route and keeps the transcript, from any main-agent turn (stopping only reduces access)", async () => {
    await envoy.start(startArgs, OWNER_CALL);
    await envoy.stop(BIZ_OLD);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
    expect(host.config.bindings).toEqual([]);
    expect(await envoy.result(BIZ)).toContain("closed");
  });
});

describe("tick", () => {
  beforeEach(async () => {
    await envoy.start(startArgs, OWNER_CALL);
  });

  it("wakes the main agent once when they replied and went quiet", async () => {
    await envoy.onInbound({ channel: "whatsapp", from: BIZ, text: "Sí" });
    host.advance(21);
    await envoy.tick();
    await envoy.tick();
    expect(host.woken).toHaveLength(1);
    expect(host.woken[0]).toContain("envoy_result");
  });

  it("closes a chat with no reply after 72 hours and removes the route", async () => {
    host.advance(72 * 60 + 1);
    await envoy.tick();
    expect((await envoy.status()).open).toEqual([]);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
    expect(host.woken[0]).toMatch(/72 hours/);
  });
});

describe("reconcile at gateway start", () => {
  it("puts back allowFrom entries for open chats when the host removed them at boot", async () => {
    await envoy.start(startArgs, OWNER_CALL);
    host.config.channels.whatsapp.allowFrom = [OWNER];
    await envoy.reconcile();
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER, BIZ, BIZ_OLD]);
  });

  it("does not write when nothing is missing", async () => {
    await envoy.start(startArgs, OWNER_CALL);
    const writes = host.writes.length;
    await envoy.reconcile();
    expect(host.writes.length).toBe(writes);
  });

  it("closes an open chat whose route is gone, instead of admitting a number with no route", async () => {
    await envoy.start(startArgs, OWNER_CALL);
    host.config.bindings = [];
    host.config.channels.whatsapp.allowFrom = [OWNER];
    await envoy.reconcile();
    expect((await envoy.status()).open).toEqual([]);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
    expect(host.woken[0]).toMatch(/route/i);
  });
});

describe("dashboard view", () => {
  it("lists open chats with counts, limits and recent messages, and recent closed chats", async () => {
    await envoy.start(startArgs, OWNER_CALL);
    await envoy.onInbound({ channel: "whatsapp", from: BIZ, text: "Sí, 900 pesos." });
    await envoy.onOutboundSent({ channel: "whatsapp", to: BIZ, text: "¿Necesito cita?", success: true });
    const view = await envoy.dashboardView();
    expect(view.open).toHaveLength(1);
    expect(view.open[0]).toMatchObject({
      number: BIZ,
      label: "lab tests",
      mission: "research",
      status: "open",
      theirMessages: 1,
      envoyReplies: 1,
      maxEnvoyReplies: 15,
    });
    expect(view.open[0]!.lastActivity).toBeDefined();
    expect(view.open[0]!.messages.map((m) => m.from)).toEqual(["envoy", "them", "envoy"]);
    expect(view.closed).toEqual([]);

    await envoy.stop(BIZ);
    const after = await envoy.dashboardView();
    expect(after.open).toEqual([]);
    expect(after.closed[0]).toMatchObject({ number: BIZ, status: "closed", closedReason: "stopped by owner" });
  });

  it("does not include the brief or the approval quote", async () => {
    await envoy.start(startArgs, OWNER_CALL);
    const text = JSON.stringify(await envoy.dashboardView());
    expect(text).not.toContain("full blood panel");
    expect(text).not.toContain("yes send it");
  });

  it("keeps only the last 20 messages per chat", async () => {
    await envoy.start(startArgs, OWNER_CALL);
    for (let i = 0; i < 25; i++) await envoy.onInbound({ channel: "whatsapp", from: BIZ, text: `m${i}` });
    const view = await envoy.dashboardView();
    expect(view.open[0]!.messages).toHaveLength(20);
    expect(view.open[0]!.messages.at(-1)!.text).toBe("m24");
  });
});

describe("second WhatsApp account (ClawScan MCP07, reconcile)", () => {
  async function workEnvoy() {
    host.config.channels.whatsapp.accounts = { work: { allowFrom: [] } };
    const e = new Envoy(host, new StateStore(mkdtempSync(join(tmpdir(), "envoy-"))), { ...settings, accountId: "work" });
    await e.init();
    return e;
  }

  it("admits the chat on its own account, not on the channel-wide list", async () => {
    const e = await workEnvoy();
    await e.start(startArgs, OWNER_CALL);
    expect(host.config.channels.whatsapp.accounts.work.allowFrom).toEqual([BIZ, BIZ_OLD]);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
  });

  it("puts back missing entries on the chat's own account at gateway start, and leaves the default account alone", async () => {
    const e = await workEnvoy();
    await e.start(startArgs, OWNER_CALL);
    host.config.channels.whatsapp.accounts.work.allowFrom = [];
    await e.reconcile();
    expect(host.config.channels.whatsapp.accounts.work.allowFrom).toEqual([BIZ, BIZ_OLD]);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
  });

  it("closes the chat when its only route is on another account", async () => {
    const e = await workEnvoy();
    await e.start(startArgs, OWNER_CALL);
    for (const b of host.config.bindings) b.match.accountId = "default";
    host.config.channels.whatsapp.accounts.work.allowFrom = [];
    await e.reconcile();
    expect((await e.status({})).open).toEqual([]);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
    expect(host.config.channels.whatsapp.accounts.work.allowFrom).toEqual([]);
  });
});

describe("caller checks on every operation (ClawScan MCP07, caller authorization)", () => {
  const STRANGER = { senderIsOwner: false, senderId: "+14165550199" };
  const WAKE_TURN = {};

  beforeEach(async () => {
    await envoy.start(startArgs, OWNER_CALL);
  });

  it("refuses status, result, dashboard view and stop for a turn from someone else", async () => {
    await expect(envoy.status(STRANGER)).rejects.toThrow(/owner/i);
    await expect(envoy.result(BIZ, STRANGER)).rejects.toThrow(/owner/i);
    await expect(envoy.dashboardView(STRANGER)).rejects.toThrow(/owner/i);
    await expect(envoy.stop(BIZ, STRANGER)).rejects.toThrow(/owner/i);
  });

  it("refuses a sender number that is not an owner even without the owner flag", async () => {
    await expect(envoy.status({ senderId: "+14165550199" })).rejects.toThrow(/owner/i);
  });

  it("leaves state and routing unchanged after a refused stop", async () => {
    const before = structuredClone(host.config);
    await expect(envoy.stop(BIZ, STRANGER)).rejects.toThrow();
    expect(host.config).toEqual(before);
    expect((await envoy.status(OWNER_CALL)).open).toHaveLength(1);
  });

  it("does not reveal whether a chat exists before the check", async () => {
    await expect(envoy.result("+447700900123", STRANGER)).rejects.toThrow(/owner/i);
  });

  it("lets a system turn with no sender read chats even when it is marked not-owner (OpenClaw 12.8 wake turn, nell 2026-12-20)", async () => {
    const SYSTEM_TURN = { senderIsOwner: false };
    await expect(envoy.status(SYSTEM_TURN)).resolves.toBeDefined();
    await expect(envoy.result(BIZ, SYSTEM_TURN)).resolves.toContain("lab tests");
    await expect(envoy.dashboardView(SYSTEM_TURN)).resolves.toBeDefined();
  });

  it("still refuses start on a system turn marked not-owner", async () => {
    const SYSTEM_TURN = { senderIsOwner: false };
    await expect(envoy.start({ ...startArgs, number: "+525512340000" }, SYSTEM_TURN)).rejects.toThrow(/owner/i);
    expect((await envoy.status(OWNER_CALL)).open).toHaveLength(1);
  });

  it("lets a system turn marked not-owner stop a chat, as the quiet notice asks (Adam, 2026-12-20)", async () => {
    await expect(envoy.stop(BIZ, { senderIsOwner: false })).resolves.toBeDefined();
    expect((await envoy.status(OWNER_CALL)).open).toHaveLength(0);
  });

  it("allows the owner, and a turn with no sender (a timer wake-up)", async () => {
    await expect(envoy.status(OWNER_CALL)).resolves.toBeDefined();
    await expect(envoy.result(BIZ, WAKE_TURN)).resolves.toContain("lab tests");
    await expect(envoy.stop(BIZ, WAKE_TURN)).resolves.toBeDefined();
  });
});

describe("account-aware message hooks (ClawScan: cross-account transcript)", () => {
  beforeEach(async () => {
    await envoy.start(startArgs, OWNER_CALL);
  });

  it("records their message only when it arrives on the chat's account (missing account means default)", async () => {
    await envoy.onInbound({ channel: "whatsapp", accountId: "work", from: BIZ, text: "other account" });
    await envoy.onInbound({ channel: "whatsapp", from: BIZ, text: "no account given" });
    await envoy.onInbound({ channel: "whatsapp", accountId: "default", from: BIZ, text: "default account" });
    const text = await envoy.result(BIZ);
    expect(text).not.toContain("other account");
    expect(text).toContain("no account given");
    expect(text).toContain("default account");
  });

  it("counts envoy replies only on the chat's account", async () => {
    await envoy.onOutboundSent({ channel: "whatsapp", accountId: "work", to: BIZ, text: "x", success: true });
    expect((await envoy.status()).open[0]!.helperReplies).toBe(0);
  });

  it("gives the brief only for a turn on the chat's account", () => {
    expect(envoy.helperContextFor({ agentId: "envoy", channel: "whatsapp", accountId: "work", senderId: BIZ })).not.toContain("full blood panel");
    expect(envoy.helperContextFor({ agentId: "envoy", channel: "whatsapp", accountId: "default", senderId: BIZ })).toContain("full blood panel");
  });

  it("blocks a helper send on another account, and leaves other agents' sends on another account alone", async () => {
    expect(envoy.shouldCancelSend({ channel: "whatsapp", accountId: "work", to: BIZ, sessionKey: "agent:envoy:x" })).toBe(true);
    await envoy.stop(BIZ);
    expect(envoy.shouldCancelSend({ channel: "whatsapp", accountId: "work", to: BIZ, sessionKey: "agent:main:main" })).toBe(false);
    expect(envoy.shouldCancelSend({ channel: "whatsapp", accountId: "default", to: BIZ, sessionKey: "agent:main:main" })).toBe(true);
  });

  it("ignores events with no account for a chat on a second account", async () => {
    const work = new Envoy(host, new StateStore(mkdtempSync(join(tmpdir(), "envoy-"))), { ...settings, accountId: "work" });
    await work.init();
    host.config.channels.whatsapp.allowFrom = [OWNER];
    host.config.channels.whatsapp.accounts = { work: { allowFrom: [] } };
    await work.start({ ...startArgs, number: "+447700900123" }, OWNER_CALL);
    await work.onInbound({ channel: "whatsapp", from: "+447700900123", text: "ambiguous" });
    expect(await work.result("+447700900123")).not.toContain("ambiguous");
  });
});

describe("fail closed when accounts share an allowlist", () => {
  it("refuses to start and changes nothing when another account inherits the channel-wide allowlist", async () => {
    host.config.channels.whatsapp.accounts = { work: {} };
    const before = structuredClone(host.config);
    await expect(envoy.start(startArgs, OWNER_CALL)).rejects.toThrow(/"work"/);
    expect(host.config).toEqual(before);
    expect(host.sent).toEqual([]);
  });

  it("at gateway start, closes an open chat instead of re-admitting it when another account now inherits", async () => {
    await envoy.start(startArgs, OWNER_CALL);
    host.config.channels.whatsapp.allowFrom = [OWNER];
    host.config.channels.whatsapp.accounts = { work: {} };
    await envoy.reconcile();
    expect((await envoy.status()).open).toEqual([]);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
  });
});

describe("limits enforced at once, not only by the timer (ClawScan MCP05)", () => {
  const capped = { ...settings, limits: { ...DEFAULT_LIMITS, maxHelperReplies: 2, maxMessagesPerChat: 6 } };
  let e: Envoy;
  const HELPER = "agent:envoy:whatsapp:direct:x";

  beforeEach(async () => {
    e = new Envoy(host, new StateStore(mkdtempSync(join(tmpdir(), "envoy-"))), capped);
    await e.init();
    await e.start(startArgs, OWNER_CALL);
  });

  it("closes the chat as soon as the envoy reaches the reply cap, and wakes the main agent", async () => {
    await e.onOutboundSent({ channel: "whatsapp", to: BIZ, text: "a", success: true });
    expect((await e.status()).open).toHaveLength(1);
    await e.onOutboundSent({ channel: "whatsapp", to: BIZ, text: "b", success: true });
    expect((await e.status()).open).toEqual([]);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
    expect(host.woken.join("\n")).toMatch(/2 replies/);
  });

  it("blocks an envoy send once the reply cap is reached, before any timer pass", async () => {
    await e.onOutboundSent({ channel: "whatsapp", to: BIZ, text: "a", success: true });
    expect(e.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: HELPER })).toBe(false);
    await e.onOutboundSent({ channel: "whatsapp", to: BIZ, text: "b", success: true });
    expect(e.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: HELPER })).toBe(true);
  });

  it("counts sends in flight, so parallel sends cannot pass the cap", () => {
    expect(e.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: HELPER })).toBe(false);
    expect(e.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: HELPER })).toBe(false);
    expect(e.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: HELPER })).toBe(true);
  });

  it("frees a reserved slot when a send fails", async () => {
    expect(e.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: HELPER })).toBe(false);
    expect(e.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: HELPER })).toBe(false);
    await e.onOutboundSent({ channel: "whatsapp", to: BIZ, text: "a", success: false });
    expect(e.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: HELPER })).toBe(false);
  });

  it("closes the chat as soon as it reaches the message cap", async () => {
    for (let i = 0; i < 5; i++) await e.onInbound({ channel: "whatsapp", from: BIZ, text: `m${i}` });
    expect((await e.status()).open).toEqual([]);
    expect(host.woken.join("\n")).toMatch(/6 messages/);
  });

  it("blocks sends and gives the envoy NO_REPLY once the chat is past its maximum age", () => {
    host.advance(15 * 24 * 60);
    expect(e.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: HELPER })).toBe(true);
    expect(e.helperContextFor({ agentId: "envoy", channel: "whatsapp", senderId: BIZ })).not.toContain("full blood panel");
  });
});

describe("several plugin copies in one gateway share the state (OpenClaw 12.8 live test, 2026-12-12)", () => {
  it("a copy loaded before the chat started still records their messages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envoy-"));
    const tools = new Envoy(host, new StateStore(dir), settings);
    const ingress = new Envoy(host, new StateStore(dir), settings);
    await tools.init();
    await ingress.init();
    await tools.start(startArgs, OWNER_CALL);
    await ingress.onInbound({ channel: "whatsapp", from: BIZ, text: "Sí, 900 pesos." });
    expect(await tools.result(BIZ)).toContain("Sí, 900 pesos.");
  });

  it("a stale copy sees the chat for the brief and the send guard after refresh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envoy-"));
    const tools = new Envoy(host, new StateStore(dir), settings);
    const other = new Envoy(host, new StateStore(dir), settings);
    await tools.init();
    await other.init();
    await tools.start(startArgs, OWNER_CALL);
    await other.refresh();
    expect(other.helperContextFor({ agentId: "envoy", channel: "whatsapp", senderId: BIZ })).toContain("full blood panel");
    expect(other.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: "agent:envoy:whatsapp:direct:" + BIZ })).toBe(false);
  });

  it("a stale copy does not undo another copy's changes when it writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envoy-"));
    const tools = new Envoy(host, new StateStore(dir), settings);
    const other = new Envoy(host, new StateStore(dir), settings);
    await tools.init();
    await other.init();
    await tools.start(startArgs, OWNER_CALL);
    await other.onOutboundSent({ channel: "whatsapp", to: BIZ, text: "¿Necesito cita?", success: true });
    await tools.refresh();
    const chat = (await tools.status(OWNER_CALL)).open[0]!;
    expect(chat.helperReplies).toBe(1);
  });
});

describe("in-flight sends are shared by every plugin copy", () => {
  it("a send reserved in one copy is freed when another copy reports it sent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envoy-"));
    const limits = { ...DEFAULT_LIMITS, maxHelperReplies: 2 };
    const a = new Envoy(host, new StateStore(dir), { ...settings, limits });
    const b = new Envoy(host, new StateStore(dir), { ...settings, limits });
    await a.init();
    await b.init();
    await a.start(startArgs, OWNER_CALL);
    await b.refresh();
    const send = { channel: "whatsapp", to: BIZ, sessionKey: "agent:envoy:whatsapp:direct:" + BIZ };
    expect(a.shouldCancelSend(send)).toBe(false);
    await b.onOutboundSent({ channel: "whatsapp", to: BIZ, text: "uno", success: true });
    await a.refresh();
    expect(a.shouldCancelSend(send)).toBe(false);
    await b.onOutboundSent({ channel: "whatsapp", to: BIZ, text: "dos", success: true });
    await a.refresh();
    expect(a.shouldCancelSend(send)).toBe(true);
  });
});

describe("the gateway's reply prefix never reaches the business (live test, 2026-12-12)", () => {
  const helperSend = (content: string) => ({ channel: "whatsapp", to: BIZ, sessionKey: "agent:envoy:whatsapp:direct:" + BIZ, content });

  beforeEach(async () => {
    host.config.messages = { responsePrefix: "[Nell]" };
    host.config.channels.whatsapp.responsePrefix = "[Nell]";
    await envoy.start(startArgs, OWNER_CALL);
  });

  it("removes a configured prefix from the envoy's messages", () => {
    expect(envoy.cleanOutgoing(helperSend("[Nell] ¿Cuánto cuesta?"))).toBe("¿Cuánto cuesta?");
  });

  it("uses the account's own prefix when it has one", () => {
    host.config.channels.whatsapp.accounts = { default: { responsePrefix: "[Bot]" } };
    expect(envoy.cleanOutgoing(helperSend("[Bot] Hola"))).toBe("Hola");
  });

  it("leaves text without the prefix, and other agents' messages, alone", () => {
    expect(envoy.cleanOutgoing(helperSend("Hola"))).toBeUndefined();
    expect(envoy.cleanOutgoing({ ...helperSend("[Nell] Hola"), sessionKey: "agent:main:whatsapp:direct:" + OWNER, to: OWNER })).toBeUndefined();
  });
});

describe("lifecycle operations run one at a time (ClawScan CWE-362, 0.3.4)", () => {
  const BIZ2 = "+525587654321";
  const second = { ...startArgs, number: "+52 55 8765 4321", label: "second lab" };
  const helperRoutes = () => host.config.bindings.filter((b: any) => b.agentId === "envoy").map((b: any) => b.match.peer.id);

  it("two starts at the same time for different numbers both end up tracked", async () => {
    host.writeDelayMs = 5;
    await Promise.all([envoy.start(startArgs, OWNER_CALL), envoy.start(second, OWNER_CALL)]);
    const open = (await envoy.status(OWNER_CALL)).open.map((c) => c.number).sort();
    expect(open).toEqual([BIZ, BIZ2].sort());
    expect(helperRoutes()).toEqual(expect.arrayContaining([BIZ, BIZ2]));
  });

  it("two plugin copies starting at the same time both end up tracked", async () => {
    host.writeDelayMs = 5;
    const dir = mkdtempSync(join(tmpdir(), "envoy-"));
    const a = new Envoy(host, new StateStore(dir), settings);
    const b = new Envoy(host, new StateStore(dir), settings);
    await a.init();
    await b.init();
    await Promise.all([a.start(startArgs, OWNER_CALL), b.start(second, OWNER_CALL)]);
    await a.refresh();
    expect((await a.status(OWNER_CALL)).open.map((c) => c.number).sort()).toEqual([BIZ, BIZ2].sort());
  });

  it("a start overlapping a stop of another chat keeps both outcomes", async () => {
    await envoy.start(startArgs, OWNER_CALL);
    host.writeDelayMs = 5;
    await Promise.all([envoy.start(second, OWNER_CALL), envoy.stop(BIZ, OWNER_CALL)]);
    expect((await envoy.status(OWNER_CALL)).open.map((c) => c.number)).toEqual([BIZ2]);
    expect(helperRoutes()).not.toContain(BIZ);
    expect(helperRoutes()).toContain(BIZ2);
  });

  it("removes the route again when the chat cannot be saved after the config write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envoy-"));
    const store = new StateStore(dir);
    const e = new Envoy(host, store, settings);
    await e.init();
    const original = store.update.bind(store);
    let calls = 0;
    store.update = (change) => (++calls === 1 ? Promise.reject(new Error("disk full")) : original(change));
    await expect(e.start(startArgs, OWNER_CALL)).rejects.toThrow(/disk full/);
    expect(helperRoutes()).toEqual([]);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
  });

  it("at gateway start, removes an envoy route and allowlist entry that no open chat owns", async () => {
    host.config.channels.whatsapp.allowFrom = [OWNER, BIZ2];
    host.config.bindings = [
      { type: "route", agentId: "envoy", match: { channel: "whatsapp", accountId: "default", peer: { kind: "direct", id: BIZ2 } } },
      { type: "route", agentId: "main", match: { channel: "whatsapp", accountId: "default", peer: { kind: "direct", id: "+14165550177" } } },
    ];
    await envoy.reconcile();
    expect(helperRoutes()).toEqual([]);
    expect(host.config.channels.whatsapp.allowFrom).toEqual([OWNER]);
    expect(host.config.bindings).toHaveLength(1);
  });
});

describe("their messages are recorded from the envoy's own turn (OpenClaw 12.8 WhatsApp, live test 2026-12-12)", () => {
  const turn = (text: string, id?: string, extra: any = {}) => ({ agentId: "envoy", channel: "whatsapp", senderId: BIZ, text, messageId: id, ...extra });

  beforeEach(async () => {
    await envoy.start(startArgs, OWNER_CALL);
  });

  it("records the business's message when the envoy runs for it", async () => {
    await envoy.onHelperTurn(turn("Sí, 900 pesos.", "m1"));
    expect(await envoy.result(BIZ)).toContain("Sí, 900 pesos.");
    expect((await envoy.status(OWNER_CALL)).open[0]!.messages.filter((m) => m.from === "them")).toHaveLength(1);
  });

  it("records a message once when OpenClaw rebuilds the same turn", async () => {
    await envoy.onHelperTurn(turn("Sí, 900 pesos.", "m1"));
    await envoy.onHelperTurn(turn("Sí, 900 pesos.", "m1"));
    expect((await envoy.status(OWNER_CALL)).open[0]!.messages.filter((m) => m.from === "them")).toHaveLength(1);
  });

  it("does not count a message twice when the host also sends message_received", async () => {
    await envoy.onInbound({ channel: "whatsapp", from: BIZ, text: "Sí, 900 pesos." });
    await envoy.onHelperTurn(turn("Sí, 900 pesos.", "m1"));
    expect((await envoy.status(OWNER_CALL)).open[0]!.messages.filter((m) => m.from === "them")).toHaveLength(1);
  });

  it("does not count a message twice when one hook sees it wrapped in extra text", async () => {
    await envoy.onInbound({ channel: "whatsapp", from: BIZ, text: "Sí, 900 pesos." });
    await envoy.onHelperTurn(turn("[WhatsApp +52 55 1234 5678] Sí, 900 pesos."));
    await envoy.onHelperTurn(turn("[WhatsApp +52 55 1234 5678] Otra pregunta.", "m2"));
    await envoy.onInbound({ channel: "whatsapp", from: BIZ, text: "Otra pregunta." });
    const theirs = (await envoy.status(OWNER_CALL)).open[0]!.messages.filter((m) => m.from === "them");
    expect(theirs.map((m) => m.text)).toEqual(["Sí, 900 pesos.", "[WhatsApp +52 55 1234 5678] Otra pregunta."]);
  });

  it("keeps a new message that only starts like the last one", async () => {
    await envoy.onHelperTurn(turn("ok", "m1"));
    await envoy.onHelperTurn(turn("ok, see you then", "m2"));
    const theirs = (await envoy.status(OWNER_CALL)).open[0]!.messages.filter((m) => m.from === "them");
    expect(theirs.map((m) => m.text)).toEqual(["ok", "ok, see you then"]);
  });

  it("ignores other agents, other accounts, empty text and numbers with no open chat", async () => {
    await envoy.onHelperTurn(turn("x", "a", { agentId: "main" }));
    await envoy.onHelperTurn(turn("x", "b", { accountId: "work" }));
    await envoy.onHelperTurn(turn("", "c"));
    await envoy.onHelperTurn(turn("x", "d", { senderId: "+447700900123" }));
    expect((await envoy.status(OWNER_CALL)).open[0]!.messages.filter((m) => m.from === "them")).toHaveLength(0);
  });
});

describe("nudge", () => {
  const nudgeArgs = {
    number: BIZ_OLD,
    text: "Hola de nuevo, ¿pudo ver mi pregunta?",
    approved: "Owner on WhatsApp, 2026-12-02 17:00: 'yes send the follow-up'",
  };

  async function startedAndWaited(hours = 5) {
    await envoy.start(startArgs, OWNER_CALL);
    host.advance(hours * 60);
  }

  it("sends the approved text word for word, records it and counts it as a nudge, not an envoy reply", async () => {
    await startedAndWaited();
    const chat = await envoy.nudge(nudgeArgs, OWNER_CALL);
    expect(host.sent.at(-1)).toEqual({ channel: "whatsapp", accountId: "default", to: BIZ_OLD, text: nudgeArgs.text });
    expect(chat.helperReplies).toBe(0);
    expect(chat.nudges).toEqual([{ at: host.clock.toISOString(), text: nudgeArgs.text, approved: nudgeArgs.approved, sent: true }]);
    expect(chat.messages.map((m) => m.text)).toEqual([startArgs.firstMessage, nudgeArgs.text]);
    // The echo of the nudge is not counted as an envoy reply.
    await envoy.onOutboundSent({ channel: "whatsapp", to: BIZ, text: nudgeArgs.text, success: true });
    expect((await envoy.status()).open[0]!.helperReplies).toBe(0);
    expect((await envoy.dashboardView()).open[0]!.nudges).toBe(1);
  });

  it("tells the envoy about the nudge on its next turn", async () => {
    await startedAndWaited();
    await envoy.nudge(nudgeArgs, OWNER_CALL);
    const context = envoy.helperContextFor({ agentId: "envoy", channel: "whatsapp", senderId: BIZ });
    expect(context).toContain(nudgeArgs.text);
  });

  it("refuses a caller who is not the owner, and sends nothing", async () => {
    await startedAndWaited();
    await expect(envoy.nudge(nudgeArgs, { senderIsOwner: false })).rejects.toThrow(/owner/i);
    await expect(envoy.nudge(nudgeArgs, {})).rejects.toThrow(/owner/i);
    expect(host.sent).toHaveLength(1);
  });

  it("refuses when there is no open chat for the number", async () => {
    await expect(envoy.nudge(nudgeArgs, OWNER_CALL)).rejects.toThrow(/no open envoy chat/i);
    expect(host.sent).toEqual([]);
  });

  it("refuses a short approval quote", async () => {
    await startedAndWaited();
    await expect(envoy.nudge({ ...nudgeArgs, approved: "ok" }, OWNER_CALL)).rejects.toThrow(/approval/i);
    expect(host.sent).toHaveLength(1);
  });

  it("refuses when the business has already sent a message", async () => {
    await startedAndWaited(1);
    await envoy.onInbound({ channel: "whatsapp", from: BIZ, text: "¿Quién habla?" });
    host.advance(5 * 60);
    await expect(envoy.nudge(nudgeArgs, OWNER_CALL)).rejects.toThrow(/already replied/i);
    expect(host.sent).toHaveLength(1);
  });

  it("refuses a second nudge", async () => {
    await startedAndWaited();
    await envoy.nudge(nudgeArgs, OWNER_CALL);
    host.advance(10 * 60);
    await expect(envoy.nudge(nudgeArgs, OWNER_CALL)).rejects.toThrow(/limit/i);
    expect(host.sent).toHaveLength(2);
  });

  it("lets only one of two nudges sent at the same moment through", async () => {
    await startedAndWaited();
    const results = await Promise.allSettled([envoy.nudge(nudgeArgs, OWNER_CALL), envoy.nudge(nudgeArgs, OWNER_CALL)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(host.sent).toHaveLength(2);
  });

  it("refuses a nudge too soon after the first message", async () => {
    await startedAndWaited(3);
    await expect(envoy.nudge(nudgeArgs, OWNER_CALL)).rejects.toThrow(/too soon/i);
    expect(host.sent).toHaveLength(1);
  });

  it("keeps the chat open and frees the nudge when the send fails", async () => {
    await startedAndWaited();
    host.sendResult = { ok: false, error: "offline" };
    await expect(envoy.nudge(nudgeArgs, OWNER_CALL)).rejects.toThrow(/not sent \(offline\).*stays open/i);
    const open = (await envoy.status()).open[0]!;
    expect(open.nudges).toEqual([]);
    host.sendResult = { ok: true };
    await expect(envoy.nudge(nudgeArgs, OWNER_CALL)).resolves.toBeDefined();
  });

  it("does not keep a chat with no reply open longer: it closes 72 hours after the first message", async () => {
    await startedAndWaited(70);
    await envoy.nudge(nudgeArgs, OWNER_CALL);
    host.advance(2 * 60 + 1);
    await envoy.tick();
    expect((await envoy.status()).open).toEqual([]);
    expect(host.woken.at(-1)).toMatch(/no reply in 72 hours/);
  });
});
