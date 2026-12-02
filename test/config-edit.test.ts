import { describe, expect, it } from "vitest";
import { closeChatInConfig, findConfigProblems, openChatInConfig, type ChatRoute } from "../src/config-edit.js";

const OWNER = "+14165550100";

function baseConfig(): any {
  return {
    agents: { entries: { main: {}, envoy: {} } },
    channels: { whatsapp: { dmPolicy: "allowlist", allowFrom: [OWNER, "+14165550199"] } },
    bindings: [{ type: "route", agentId: "main", match: { channel: "telegram" } }],
  };
}

const route = (forms: string[]): ChatRoute => ({
  channel: "whatsapp",
  accountId: "default",
  agentId: "envoy",
  forms,
});

describe("openChatInConfig", () => {
  it("adds every number form to allowFrom and puts a helper route first for each", () => {
    const cfg = openChatInConfig(baseConfig(), route(["+525512345678", "+5215512345678"]), { owners: [OWNER] });
    expect(cfg.channels.whatsapp.allowFrom).toEqual([OWNER, "+14165550199", "+525512345678", "+5215512345678"]);
    expect(cfg.bindings.slice(0, 2)).toEqual([
      {
        type: "route",
        agentId: "envoy",
        match: { channel: "whatsapp", accountId: "default", peer: { kind: "direct", id: "+525512345678" } },
        session: { dmScope: "per-channel-peer" },
      },
      {
        type: "route",
        agentId: "envoy",
        match: { channel: "whatsapp", accountId: "default", peer: { kind: "direct", id: "+5215512345678" } },
        session: { dmScope: "per-channel-peer" },
      },
    ]);
    expect(cfg.bindings[2]).toEqual(baseConfig().bindings[0]);
  });

  it("does not change the input object", () => {
    const input = baseConfig();
    openChatInConfig(input, route(["+525512345678"]), { owners: [OWNER] });
    expect(input).toEqual(baseConfig());
  });

  it("creates allowFrom and bindings when they are missing", () => {
    const cfg = openChatInConfig(
      { agents: { entries: { envoy: {} } }, channels: { whatsapp: { dmPolicy: "allowlist" } } },
      route(["+447700900123"]),
      { owners: [OWNER] },
    );
    expect(cfg.channels.whatsapp.allowFrom).toEqual(["+447700900123"]);
    expect(cfg.bindings).toHaveLength(1);
  });

  it("refuses the owner's number in any form", () => {
    expect(() => openChatInConfig(baseConfig(), route([OWNER]), { owners: [OWNER] })).toThrow(/owner/i);
  });

  it("refuses a number that is already on the allowlist, so a real contact's chat is never taken over", () => {
    expect(() => openChatInConfig(baseConfig(), route(["+14165550199"]), { owners: [OWNER] })).toThrow(
      /already/i,
    );
  });

  it("refuses a number that already has a route to another agent", () => {
    const cfg = baseConfig();
    cfg.bindings.push({
      type: "route",
      agentId: "main",
      match: { channel: "whatsapp", accountId: "default", peer: { kind: "direct", id: "+447700900123" } },
    });
    expect(() => openChatInConfig(cfg, route(["+447700900123"]), { owners: [OWNER] })).toThrow(/already/i);
  });

  it("refuses when the helper agent does not exist", () => {
    const cfg = baseConfig();
    delete cfg.agents.entries.envoy;
    expect(() => openChatInConfig(cfg, route(["+447700900123"]), { owners: [OWNER] })).toThrow(/agent/i);
  });

  it("finds the helper agent in the older agents.list shape too", () => {
    const cfg = baseConfig();
    cfg.agents = { list: [{ id: "main" }, { id: "envoy" }] };
    expect(() => openChatInConfig(cfg, route(["+447700900123"]), { owners: [OWNER] })).not.toThrow();
  });

  it("refuses when WhatsApp direct messages are disabled", () => {
    const cfg = baseConfig();
    cfg.channels.whatsapp.dmPolicy = "disabled";
    expect(() => openChatInConfig(cfg, route(["+447700900123"]), { owners: [OWNER] })).toThrow(/disabled/i);
  });
});

describe("closeChatInConfig", () => {
  it("removes the chat's allowFrom entries and helper routes and leaves everything else", () => {
    const opened = openChatInConfig(baseConfig(), route(["+525512345678", "+5215512345678"]), { owners: [OWNER] });
    const closed = closeChatInConfig(opened, route(["+525512345678", "+5215512345678"]), { owners: [OWNER] });
    expect(closed).toEqual(baseConfig());
  });

  it("never removes the owner from allowFrom", () => {
    const cfg = baseConfig();
    const closed = closeChatInConfig(cfg, route([OWNER]), { owners: [OWNER] });
    expect(closed.channels.whatsapp.allowFrom).toContain(OWNER);
  });

  it("does not remove a route that belongs to another agent", () => {
    const cfg = baseConfig();
    const other = {
      type: "route",
      agentId: "main",
      match: { channel: "whatsapp", accountId: "default", peer: { kind: "direct", id: "+447700900123" } },
    };
    cfg.bindings.push(other);
    const closed = closeChatInConfig(cfg, route(["+447700900123"]), { owners: [OWNER] });
    expect(closed.bindings).toContainEqual(other);
  });
});

describe("findConfigProblems", () => {
  const open = [route(["+525512345678", "+5215512345678"])];

  it("finds nothing wrong after a clean open", () => {
    const cfg = openChatInConfig(baseConfig(), open[0]!, { owners: [OWNER] });
    expect(findConfigProblems(cfg, open, { owners: [OWNER], helperAgentId: "envoy" })).toEqual([]);
  });

  it("reports an open chat number that is allowed but has no helper route (it would reach the main agent)", () => {
    const cfg = openChatInConfig(baseConfig(), open[0]!, { owners: [OWNER] });
    cfg.bindings = cfg.bindings.filter((b: any) => b.match?.peer?.id !== "+5215512345678");
    const problems = findConfigProblems(cfg, open, { owners: [OWNER], helperAgentId: "envoy" });
    expect(problems.join("\n")).toMatch(/\+5215512345678/);
  });

  it("reports a missing helper agent", () => {
    const cfg = openChatInConfig(baseConfig(), open[0]!, { owners: [OWNER] });
    delete cfg.agents.entries.envoy;
    expect(findConfigProblems(cfg, open, { owners: [OWNER], helperAgentId: "envoy" }).join("\n")).toMatch(/agent/i);
  });

  it("reports a helper route for the owner", () => {
    const cfg = baseConfig();
    cfg.bindings.unshift({
      type: "route",
      agentId: "envoy",
      match: { channel: "whatsapp", accountId: "default", peer: { kind: "direct", id: OWNER } },
    });
    expect(findConfigProblems(cfg, [], { owners: [OWNER], helperAgentId: "envoy" }).join("\n")).toMatch(/owner/i);
  });

  it("does not complain about the owner's own route to a main agent with any name", () => {
    const cfg = baseConfig();
    cfg.bindings.unshift({
      type: "route",
      agentId: "assistant",
      match: { channel: "whatsapp", accountId: "default", peer: { kind: "direct", id: OWNER } },
    });
    expect(findConfigProblems(cfg, [], { owners: [OWNER], helperAgentId: "envoy" })).toEqual([]);
  });

  it("does not complain about the operator's own allowlisted contacts", () => {
    expect(findConfigProblems(baseConfig(), [], { owners: [OWNER], helperAgentId: "envoy" })).toEqual([]);
  });
});

describe("second account safety check", () => {
  it("reports an envoy number on the channel-wide list when its chat is on another account", () => {
    const route: ChatRoute = { channel: "whatsapp", accountId: "work", agentId: "envoy", forms: ["+447700900123"] };
    const base = baseConfig();
    base.channels.whatsapp.accounts = { work: { allowFrom: [] } };
    const cfg = openChatInConfig(base, route, { owners: [OWNER] });
    cfg.channels.whatsapp.allowFrom.push("+447700900123");
    expect(findConfigProblems(cfg, [route], { owners: [OWNER], helperAgentId: "envoy" }).join("\n")).toMatch(/channel-wide/);
  });
});

describe("one allowlist, one account (ClawScan 0.2.2: shared admission across accounts)", () => {
  const def: ChatRoute = { channel: "whatsapp", accountId: "default", agentId: "envoy", forms: ["+447700900123"] };
  const work: ChatRoute = { channel: "whatsapp", accountId: "work", agentId: "envoy", forms: ["+447700900123"] };

  it("refuses a default-account chat when another account would inherit the channel-wide allowlist", () => {
    const cfg = baseConfig();
    cfg.channels.whatsapp.accounts = { work: { name: "Work" } };
    expect(() => openChatInConfig(cfg, def, { owners: [OWNER] })).toThrow(/"work".*own allowFrom/);
  });

  it("refuses a default-account chat when the default account's shared settings carry the allowlist", () => {
    const cfg = baseConfig();
    cfg.channels.whatsapp.accounts = { default: { allowFrom: [OWNER] }, work: {} };
    expect(() => openChatInConfig(cfg, def, { owners: [OWNER] })).toThrow(/"work"/);
  });

  it("allows a default-account chat when every other account has its own allowFrom", () => {
    const cfg = baseConfig();
    cfg.channels.whatsapp.accounts = { work: { allowFrom: [OWNER] } };
    const next = openChatInConfig(cfg, def, { owners: [OWNER] });
    expect(next.channels.whatsapp.accounts.work.allowFrom).toEqual([OWNER]);
  });

  it("refuses a chat on a second account that has no allowFrom of its own (it would lock out the owner's contacts)", () => {
    const cfg = baseConfig();
    cfg.channels.whatsapp.accounts = { work: {} };
    expect(() => openChatInConfig(cfg, work, { owners: [OWNER] })).toThrow(/"work".*own allowFrom/);
  });

  it("allows a chat on a second account with its own allowFrom, and adds to that list only", () => {
    const cfg = baseConfig();
    cfg.channels.whatsapp.accounts = { work: { allowFrom: [OWNER] } };
    const next = openChatInConfig(cfg, work, { owners: [OWNER] });
    expect(next.channels.whatsapp.accounts.work.allowFrom).toEqual([OWNER, "+447700900123"]);
    expect(next.channels.whatsapp.allowFrom).toEqual(baseConfig().channels.whatsapp.allowFrom);
  });

  it("safety check reports an open default-account chat once another account starts inheriting", () => {
    let cfg = openChatInConfig(baseConfig(), def, { owners: [OWNER] });
    cfg.channels.whatsapp.accounts = { work: {} };
    expect(findConfigProblems(cfg, [def], { owners: [OWNER], helperAgentId: "envoy" }).join("\n")).toMatch(/"work"/);
  });
});
