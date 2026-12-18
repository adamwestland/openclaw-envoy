import { describe, expect, it } from "vitest";
import { planSetup } from "../src/setup.js";

const OWNER = "+14165550100";
const TOOLS = ["envoy_start", "envoy_nudge", "envoy_status", "envoy_result", "envoy_stop", "envoy_widget"];

function cfg(): any {
  return {
    agents: { entries: { main: {} } },
    channels: { whatsapp: { dmPolicy: "allowlist", allowFrom: [OWNER] } },
    plugins: { allow: ["whatsapp"], entries: { whatsapp: { enabled: true } } },
  };
}

describe("planSetup: owner", () => {
  it("uses --owner when given", () => {
    const plan = planSetup(cfg(), { owner: "+1 416 555 0199", stateDir: "/s" });
    expect(plan.owners).toEqual(["+14165550199"]);
    expect(plan.ownerSource).toMatch(/--owner/);
  });

  it("finds the owner in commands.ownerAllowFrom (whatsapp: entries or plain numbers)", () => {
    const c = cfg();
    c.channels.whatsapp.allowFrom = ["+14165550100", "+14165550101"];
    c.commands = { ownerAllowFrom: ["telegram:123", "whatsapp:+14165550101"] };
    const plan = planSetup(c, { stateDir: "/s" });
    expect(plan.owners).toEqual(["+14165550101"]);
    expect(plan.ownerSource).toMatch(/ownerAllowFrom/);
  });

  it("falls back to a WhatsApp allowlist with exactly one number", () => {
    const plan = planSetup(cfg(), { stateDir: "/s" });
    expect(plan.owners).toEqual([OWNER]);
    expect(plan.ownerSource).toMatch(/allowFrom/);
  });

  it("refuses to guess when the allowlist has several numbers or a wildcard", () => {
    const c = cfg();
    c.channels.whatsapp.allowFrom = [OWNER, "+14165550101"];
    expect(() => planSetup(c, { stateDir: "/s" })).toThrow(/--owner/);
    c.channels.whatsapp.allowFrom = ["*"];
    expect(() => planSetup(c, { stateDir: "/s" })).toThrow(/--owner/);
  });

  it("keeps owner numbers already configured", () => {
    const c = cfg();
    c.plugins.entries.envoy = { config: { ownerNumbers: ["+14165550123"] } };
    expect(planSetup(c, { stateDir: "/s" }).owners).toEqual(["+14165550123"]);
  });
});

describe("planSetup: changes", () => {
  it("creates a tool-less helper agent with its own workspace", () => {
    const plan = planSetup(cfg(), { stateDir: "/state" });
    const agent = plan.config.agents.entries.envoy;
    expect(agent.workspace).toBe("/state/workspace-envoy");
    expect(agent.skills).toEqual([]);
    expect(agent.tools.profile).toBe("minimal");
    expect(agent.tools.deny).toEqual(expect.arrayContaining(["group:runtime", "group:fs", "group:web", "message"]));
    expect(plan.helperWorkspace).toBe("/state/workspace-envoy");
  });

  it("leaves an existing helper agent as it is", () => {
    const c = cfg();
    c.agents.entries.envoy = { name: "Mine", tools: { profile: "minimal" } };
    const plan = planSetup(c, { stateDir: "/s" });
    expect(plan.config.agents.entries.envoy).toEqual({ name: "Mine", tools: { profile: "minimal" } });
    expect(plan.helperWorkspace).toBeUndefined();
  });

  it("uses the older agents.list shape when the config has it", () => {
    const c = cfg();
    c.agents = { list: [{ id: "main" }] };
    const plan = planSetup(c, { stateDir: "/s", giveTools: false });
    expect(plan.config.agents.list.map((a: any) => a.id)).toEqual(["main", "envoy"]);
  });

  it("turns the plugin on, grants hook access, sets the owners and keeps other plugin settings", () => {
    const c = cfg();
    c.plugins.entries.envoy = { config: { maxOpenChats: 2 } };
    const entry = planSetup(c, { stateDir: "/s" }).config.plugins.entries.envoy;
    expect(entry.enabled).toBe(true);
    expect(entry.hooks.allowConversationAccess).toBe(true);
    expect(entry.config).toEqual({ maxOpenChats: 2, ownerNumbers: [OWNER] });
  });

  it("adds envoy to plugins.allow only when the install uses an allow list", () => {
    expect(planSetup(cfg(), { stateDir: "/s" }).config.plugins.allow).toEqual(["whatsapp", "envoy"]);
    const c = cfg();
    delete c.plugins.allow;
    expect(planSetup(c, { stateDir: "/s" }).config.plugins.allow).toBeUndefined();
  });

  it("gives the main agent the Envoy tools, keeping its other alsoAllow entries", () => {
    const c = cfg();
    c.agents.entries.main.tools = { alsoAllow: ["lobster"] };
    expect(planSetup(c, { stateDir: "/s" }).config.agents.entries.main.tools.alsoAllow).toEqual(["lobster", ...TOOLS]);
  });

  it("skips the tools with giveTools false", () => {
    expect(planSetup(cfg(), { stateDir: "/s", giveTools: false }).config.agents.entries.main.tools).toBeUndefined();
  });

  it("needs --main-agent when there is no main agent to give the tools to", () => {
    const c = cfg();
    c.agents.entries = { nell: {} };
    expect(() => planSetup(c, { stateDir: "/s" })).toThrow(/--main-agent/);
    expect(planSetup(c, { stateDir: "/s", mainAgentId: "nell" }).config.agents.entries.nell.tools.alsoAllow).toEqual(TOOLS);
  });

  it("uses OpenClaw's implicit main agent when no agents are configured", () => {
    const c = cfg();
    delete c.agents;
    const plan = planSetup(c, { stateDir: "/s" });
    expect(plan.config.agents.entries.main.tools.alsoAllow).toEqual(TOOLS);
    expect(plan.config.agents.entries.envoy).toBeDefined();
  });

  it("refuses to make the helper agent the main agent", () => {
    expect(() => planSetup(cfg(), { stateDir: "/s", mainAgentId: "envoy" })).toThrow(/helper/);
  });

  it("does not change the input config", () => {
    const c = cfg();
    planSetup(c, { stateDir: "/s" });
    expect(c).toEqual(cfg());
  });

  it("lists every change in words, and nothing when already set up", () => {
    const first = planSetup(cfg(), { stateDir: "/s" });
    expect(first.changes.length).toBeGreaterThanOrEqual(5);
    const again = planSetup(first.config, { stateDir: "/s" });
    expect(again.changes).toEqual([]);
  });
});

import { runSetup } from "../src/setup.js";

function io(overrides: Partial<Parameters<typeof runSetup>[0]> = {}) {
  const lines: string[] = [];
  const files: Record<string, string> = {};
  let written: any;
  const deps: any = {
    readConfig: () => cfg(),
    editConfig: async (edit: any) => {
      const draft = structuredClone(deps.readConfig());
      const result = edit(draft);
      written = draft;
      return result;
    },
    confirm: async () => true,
    fileExists: (p: string) => p in files,
    writeFile: (p: string, c: string) => {
      files[p] = c;
    },
    agentsTemplate: "# Envoy agent\n",
    stateDir: "/state",
    out: (l: string) => lines.push(l),
    options: {},
    ...overrides,
  };
  return { deps, lines, files, get written() { return written; } };
}

describe("runSetup", () => {
  it("shows the changes, asks once, writes the config and the helper's AGENTS.md", async () => {
    const t = io();
    await runSetup(t.deps);
    expect(t.lines.join("\n")).toMatch(/Create the helper agent/);
    expect(t.written.plugins.entries.envoy.enabled).toBe(true);
    expect(t.files["/state/workspace-envoy/AGENTS.md"]).toBe("# Envoy agent\n");
    expect(t.lines.join("\n")).toMatch(/restart/i);
  });

  it("writes nothing with dryRun", async () => {
    const t = io({ options: { dryRun: true } });
    await runSetup(t.deps);
    expect(t.written).toBeUndefined();
    expect(t.files).toEqual({});
    expect(t.lines.join("\n")).toMatch(/dry run/i);
  });

  it("writes nothing when the operator says no", async () => {
    const t = io({ confirm: async () => false });
    await runSetup(t.deps);
    expect(t.written).toBeUndefined();
  });

  it("skips the question with yes", async () => {
    let asked = false;
    const t = io({ options: { yes: true }, confirm: async () => ((asked = true), true) });
    await runSetup(t.deps);
    expect(asked).toBe(false);
    expect(t.written).toBeDefined();
  });

  it("says so and writes nothing when Envoy is already set up", async () => {
    const first = io();
    await runSetup(first.deps);
    const again = io({ readConfig: () => first.written });
    await runSetup(again.deps);
    expect(again.written).toBeUndefined();
    expect(again.lines.join("\n")).toMatch(/already set up/i);
  });

  it("never overwrites an existing AGENTS.md", async () => {
    const t = io();
    t.files["/state/workspace-envoy/AGENTS.md"] = "mine";
    await runSetup(t.deps);
    expect(t.files["/state/workspace-envoy/AGENTS.md"]).toBe("mine");
  });

  it("passes noTools, owner and mainAgent through", async () => {
    const t = io({ options: { noTools: true, owner: "+14165550199" } });
    await runSetup(t.deps);
    expect(t.written.agents.entries.main.tools).toBeUndefined();
    expect(t.written.plugins.entries.envoy.config.ownerNumbers).toEqual(["+14165550199"]);
  });
});

describe("runSetup edits the saved config, never the runtime view", () => {
  it("does not copy runtime-only defaults into the saved config", async () => {
    const source = cfg();
    const runtime = { ...cfg(), messages: { queue: { allowCollaborativeSteering: true } }, agents: { entries: { main: {} }, defaults: { maxConcurrent: 4 } } };
    let saved: any = structuredClone(source);
    const lines: string[] = [];
    await runSetup({
      readConfig: () => structuredClone(runtime),
      editConfig: async (edit) => {
        const draft = structuredClone(saved);
        const result = edit(draft);
        saved = draft;
        return result;
      },
      confirm: async () => true,
      fileExists: () => false,
      writeFile: () => {},
      agentsTemplate: "",
      stateDir: "/state",
      out: (l) => lines.push(l),
      options: { yes: true },
    });
    expect(saved.messages).toBeUndefined();
    expect(saved.agents.defaults).toBeUndefined();
    expect(saved.plugins.entries.envoy.enabled).toBe(true);
    expect(saved.plugins.entries.envoy.config).toEqual({ ownerNumbers: [OWNER] });
  });
});
