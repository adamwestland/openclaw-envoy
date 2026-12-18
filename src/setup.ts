/**
 * `openclaw envoy setup`: works out every config change Envoy needs and returns them as one new config.
 * Pure: it never writes. The CLI shows the changes, asks once, and writes them in one config edit.
 */
import { agentExists } from "./config-edit.js";
import { normalizeNumber } from "./phone.js";

type AnyConfig = Record<string, any>;

export const ENVOY_TOOLS = ["envoy_start", "envoy_nudge", "envoy_status", "envoy_result", "envoy_stop", "envoy_widget"];

/** Tool groups the helper agent never gets. It only talks to the business. */
export const HELPER_DENY = ["group:runtime", "group:fs", "group:web", "group:sessions", "message", "cron", "gateway"];

export type SetupOptions = {
  owner?: string;
  helperAgentId?: string;
  mainAgentId?: string;
  /** Give the main agent the Envoy tools. Default true. */
  giveTools?: boolean;
  /** OpenClaw's state folder, for the helper agent's workspace. */
  stateDir: string;
};

export type SetupPlan = {
  owners: string[];
  ownerSource: string;
  helperAgentId: string;
  /** Set when a new helper agent is created: the folder that needs its AGENTS.md. */
  helperWorkspace?: string;
  changes: string[];
  config: AnyConfig;
};

function safe(value: string): string | undefined {
  try {
    return normalizeNumber(value);
  } catch {
    return undefined;
  }
}

function findOwners(cfg: AnyConfig, options: SetupOptions): { owners: string[]; source: string } {
  if (options.owner) return { owners: [normalizeNumber(options.owner)], source: "--owner" };

  const configured = cfg.plugins?.entries?.envoy?.config?.ownerNumbers;
  if (Array.isArray(configured) && configured.length > 0) {
    return { owners: configured.map((n: string) => normalizeNumber(n)), source: "the existing Envoy config" };
  }

  const ownerAllowFrom: unknown[] = Array.isArray(cfg.commands?.ownerAllowFrom) ? cfg.commands.ownerAllowFrom : [];
  const fromOwners = ownerAllowFrom
    .map((e) => String(e))
    .filter((e) => e.startsWith("whatsapp:") || e.startsWith("+"))
    .map((e) => safe(e.replace(/^whatsapp:/, "")))
    .filter((n): n is string => Boolean(n));
  if (fromOwners.length > 0) return { owners: [...new Set(fromOwners)], source: "commands.ownerAllowFrom" };

  const allowFrom: unknown[] = Array.isArray(cfg.channels?.whatsapp?.allowFrom) ? cfg.channels.whatsapp.allowFrom : [];
  const numbers = allowFrom.map((e) => safe(String(e)));
  if (allowFrom.length === 1 && numbers[0]) return { owners: [numbers[0]], source: "the WhatsApp allowFrom list (one number)" };

  throw new Error(
    "Could not tell which number is the owner's. Run again with --owner and your own WhatsApp number, for example --owner +15555550100.",
  );
}

function helperAgent(stateDir: string, helperAgentId: string): AnyConfig {
  return {
    name: "Envoy",
    workspace: `${stateDir.replace(/\/$/, "")}/workspace-${helperAgentId}`,
    skills: [],
    tools: { profile: "minimal", deny: [...HELPER_DENY] },
  };
}

export function planSetup(input: AnyConfig, options: SetupOptions): SetupPlan {
  const cfg: AnyConfig = structuredClone(input ?? {});
  const changes: string[] = [];
  const helperAgentId = options.helperAgentId ?? cfg.plugins?.entries?.envoy?.config?.helperAgentId ?? "envoy";
  const giveTools = options.giveTools !== false;
  const { owners, source } = findOwners(cfg, options);

  // Main agent for the tools, checked before anything else so a bad call changes nothing.
  let mainAgentId: string | undefined;
  if (giveTools) {
    // OpenClaw's default agent is "main" even when it has no config entry.
    const noAgentsConfigured =
      Object.keys(cfg.agents?.entries ?? {}).length === 0 && !(Array.isArray(cfg.agents?.list) && cfg.agents.list.length > 0);
    mainAgentId = options.mainAgentId ?? (agentExists(cfg, "main") || noAgentsConfigured ? "main" : undefined);
    if (!mainAgentId) throw new Error("No agent called \"main\". Run again with --main-agent <id> for the agent you talk to.");
    if (mainAgentId === helperAgentId) throw new Error("The main agent cannot be the helper agent. The helper must have no tools.");
    if (!agentExists(cfg, mainAgentId) && !(noAgentsConfigured && mainAgentId === "main")) {
      throw new Error(`Agent "${mainAgentId}" does not exist.`);
    }
  }

  // 1. Helper agent.
  let helperWorkspace: string | undefined;
  if (!agentExists(cfg, helperAgentId)) {
    const agent = helperAgent(options.stateDir, helperAgentId);
    cfg.agents ??= {};
    if (Array.isArray(cfg.agents.list) && !cfg.agents.entries) {
      cfg.agents.list = [...cfg.agents.list, { id: helperAgentId, ...agent }];
    } else {
      cfg.agents.entries ??= {};
      cfg.agents.entries[helperAgentId] = agent;
    }
    helperWorkspace = agent.workspace;
    changes.push(`Create the helper agent "${helperAgentId}" with no tools (workspace ${agent.workspace}).`);
  }

  // 2. Plugin entry: on, hook access, owners.
  cfg.plugins ??= {};
  cfg.plugins.entries ??= {};
  const entry = (cfg.plugins.entries.envoy ??= {});
  if (entry.enabled !== true) {
    entry.enabled = true;
    changes.push("Turn the Envoy plugin on.");
  }
  entry.hooks ??= {};
  if (entry.hooks.allowConversationAccess !== true) {
    entry.hooks.allowConversationAccess = true;
    changes.push("Let Envoy add the mission rules and brief to the helper agent's prompt (hooks.allowConversationAccess).");
  }
  entry.config ??= {};
  const current = Array.isArray(entry.config.ownerNumbers) ? entry.config.ownerNumbers : [];
  if (JSON.stringify(current) !== JSON.stringify(owners)) {
    entry.config.ownerNumbers = owners;
    changes.push(`Set the owner to ${owners.join(", ")} (from ${source}).`);
  }
  if (helperAgentId !== "envoy" && entry.config.helperAgentId !== helperAgentId) {
    entry.config.helperAgentId = helperAgentId;
    changes.push(`Use "${helperAgentId}" as the helper agent.`);
  }

  // 3. Plugin allow list, only when the install uses one.
  if (Array.isArray(cfg.plugins.allow) && !cfg.plugins.allow.includes("envoy")) {
    cfg.plugins.allow = [...cfg.plugins.allow, "envoy"];
    changes.push("Add envoy to plugins.allow.");
  }

  // 4. Tools for the main agent.
  if (giveTools && mainAgentId) {
    let agent = cfg.agents?.entries?.[mainAgentId] ?? cfg.agents?.list?.find((a: any) => a?.id === mainAgentId);
    if (!agent) {
      cfg.agents ??= {};
      cfg.agents.entries ??= {};
      agent = cfg.agents.entries[mainAgentId] = {};
    }
    agent.tools ??= {};
    const also: string[] = Array.isArray(agent.tools.alsoAllow) ? agent.tools.alsoAllow : [];
    const missing = ENVOY_TOOLS.filter((t) => !also.includes(t));
    if (missing.length > 0) {
      agent.tools.alsoAllow = [...also, ...missing];
      changes.push(`Give agent "${mainAgentId}" the Envoy tools (${missing.join(", ")}).`);
    }
  }

  return { owners, ownerSource: source, helperAgentId, ...(helperWorkspace ? { helperWorkspace } : {}), changes, config: cfg };
}

export type RunSetupDeps = {
  /** OpenClaw's runtime view (defaults filled in). Used only to preview the changes. */
  readConfig(): AnyConfig;
  /**
   * Runs `edit` on the saved config inside one config write and returns what `edit` returns.
   * `edit` changes the draft in place; OpenClaw writes the draft and validates it first.
   */
  editConfig<T>(edit: (draft: AnyConfig) => T): Promise<T>;
  confirm(question: string): Promise<boolean>;
  fileExists(path: string): boolean;
  writeFile(path: string, content: string): void;
  agentsTemplate: string;
  stateDir: string;
  out(line: string): void;
  options: { owner?: string; mainAgent?: string; helperAgent?: string; noTools?: boolean; dryRun?: boolean; yes?: boolean };
};

export async function runSetup(deps: RunSetupDeps): Promise<void> {
  const { options } = deps;
  const planOptions: SetupOptions = {
    stateDir: deps.stateDir,
    giveTools: !options.noTools,
    ...(options.owner ? { owner: options.owner } : {}),
    ...(options.mainAgent ? { mainAgentId: options.mainAgent } : {}),
    ...(options.helperAgent ? { helperAgentId: options.helperAgent } : {}),
  };
  const plan = planSetup(deps.readConfig(), planOptions);
  if (plan.changes.length === 0) {
    deps.out("Envoy is already set up. Nothing to change.");
    return;
  }
  deps.out("Envoy setup will:");
  for (const change of plan.changes) deps.out(`- ${change}`);
  if (options.dryRun) {
    deps.out("Dry run: nothing was changed.");
    return;
  }
  if (!options.yes && !(await deps.confirm("Apply these changes?"))) {
    deps.out("Nothing was changed.");
    return;
  }
  // Plan again on the saved config, so nothing from the runtime view (its defaults) is written.
  const applied = await deps.editConfig((draft) => {
    const onSaved = planSetup(draft, planOptions);
    replaceInPlace(draft, onSaved.config);
    return onSaved;
  });
  if (applied.helperWorkspace) {
    const path = `${applied.helperWorkspace}/AGENTS.md`;
    if (!deps.fileExists(path)) {
      deps.writeFile(path, deps.agentsTemplate);
      deps.out(`Wrote ${path}. Edit it to say who the envoy works for.`);
    }
  }
  deps.out("Done. If your gateway does not reload config on its own, restart it.");
  deps.out('Then ask your agent, for example: "Use Envoy to ask this business on WhatsApp ..."');
}

/** Makes `target` hold exactly the keys and values of `next`. */
export function replaceInPlace(target: Record<string, unknown>, next: Record<string, unknown>): void {
  for (const key of Object.keys(target)) if (!(key in next)) delete target[key];
  Object.assign(target, next);
}
