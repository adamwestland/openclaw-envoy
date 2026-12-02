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
  async mutateConfig(mutate: (cfg: any) => any, afterWrite: "auto" | "restart") {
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
    await envoy.stop(BIZ, OWNER_CALL);
    expect(envoy.shouldCancelSend({ channel: "whatsapp", to: BIZ, sessionKey: "agent:main:main" })).toBe(true);
  });

  it("leaves the main agent's other sends alone", () => {
    expect(envoy.shouldCancelSend({ channel: "whatsapp", to: OWNER, sessionKey: "agent:main:main" })).toBe(false);
  });
});

describe("stop", () => {
  it("removes the route, keeps the transcript and refuses non-owners", async () => {
    await envoy.start(startArgs, OWNER_CALL);
    await expect(envoy.stop(BIZ, { senderIsOwner: false })).rejects.toThrow(/owner/i);
    await envoy.stop(BIZ_OLD, OWNER_CALL);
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
