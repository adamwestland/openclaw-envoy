/**
 * Pure config edits for Envoy chats. Each function takes a config object and returns a new one.
 * The plugin runs them inside the host's config mutation, so the host validates the result
 * before it is written.
 */
import { DEFAULT_NUMBER_FORMS, sameNumber, type NumberFormRule } from "./phone.js";

export type ChatRoute = {
  channel: "whatsapp";
  accountId: string;
  /** The helper agent that answers this chat. */
  agentId: string;
  /** Every form of the number (see phone.numberForms). */
  forms: string[];
};

export type EditOptions = {
  /** The owner's numbers. Never routed to the helper and never removed from the allowlist. */
  owners: readonly string[];
  numberForms?: readonly NumberFormRule[];
};

type AnyConfig = Record<string, any>;

function clone<T>(value: T): T {
  return structuredClone(value);
}

function isOwner(number: string, options: EditOptions): boolean {
  const rules = options.numberForms ?? DEFAULT_NUMBER_FORMS;
  return options.owners.some((owner) => sameNumber(owner, number, rules));
}

function channelSection(cfg: AnyConfig, route: ChatRoute): AnyConfig {
  cfg.channels ??= {};
  cfg.channels[route.channel] ??= {};
  return cfg.channels[route.channel];
}

/** The allowlist for the route's account. The default account uses the channel-level list. */
function allowFromHolder(cfg: AnyConfig, route: ChatRoute): AnyConfig {
  const section = channelSection(cfg, route);
  if (route.accountId === "default") {
    return Array.isArray(section.accounts?.default?.allowFrom) ? section.accounts.default : section;
  }
  section.accounts ??= {};
  section.accounts[route.accountId] ??= {};
  return section.accounts[route.accountId];
}

export function agentExists(cfg: AnyConfig, agentId: string): boolean {
  const agents = cfg.agents ?? {};
  if (agents.entries && typeof agents.entries === "object" && agentId in agents.entries) return true;
  if (Array.isArray(agents.list) && agents.list.some((a: any) => a?.id === agentId)) return true;
  return false;
}

function peerId(binding: any): string | undefined {
  const id = binding?.match?.peer?.id;
  return typeof id === "string" ? id : undefined;
}

function bindingMatchesRoute(binding: any, route: ChatRoute, number: string): boolean {
  return (
    binding?.match?.channel === route.channel &&
    (binding?.match?.accountId ?? "default") === route.accountId &&
    binding?.match?.peer?.kind === "direct" &&
    peerId(binding) === number
  );
}

function helperBinding(route: ChatRoute, number: string): AnyConfig {
  return {
    type: "route",
    agentId: route.agentId,
    match: { channel: route.channel, accountId: route.accountId, peer: { kind: "direct", id: number } },
    session: { dmScope: "per-channel-peer" },
  };
}

/** The allowlist that admits senders for this route's account (read only). */
export function allowFromFor(cfg: AnyConfig, route: ChatRoute): string[] {
  const holder = allowFromHolder(clone(cfg ?? {}), route);
  return Array.isArray(holder.allowFrom) ? holder.allowFrom : [];
}

/**
 * WhatsApp gives each extra account the channel-wide settings (and the default account's shared settings)
 * unless the account sets its own. So an allowlist Envoy writes must admit exactly one account:
 * - a default-account chat needs every other account to have its own allowFrom;
 * - a chat on another account needs that account to have its own allowFrom already (Envoy never creates one,
 *   which would replace the list it inherits and lock out the owner's contacts).
 * Returns the problem in words, or undefined when the allowlist is the route's own.
 */
export function sharedAdmissionProblem(cfg: AnyConfig, route: ChatRoute): string | undefined {
  const section = cfg?.channels?.[route.channel] ?? {};
  const accounts: AnyConfig = section.accounts && typeof section.accounts === "object" ? section.accounts : {};
  if (section.defaultAccount && section.defaultAccount !== "default") {
    return `WhatsApp defaultAccount is "${section.defaultAccount}". Envoy supports the account named "default" or an account with its own allowFrom.`;
  }
  if (route.accountId === "default") {
    for (const other of Object.keys(accounts)) {
      if (other === "default") continue;
      if (!Array.isArray(accounts[other]?.allowFrom)) {
        return `WhatsApp account "${other}" has no own allowFrom, so it would also admit numbers added for the default account. Give "${other}" its own allowFrom first.`;
      }
    }
    return undefined;
  }
  if (!Array.isArray(accounts[route.accountId]?.allowFrom)) {
    return `WhatsApp account "${route.accountId}" has no own allowFrom. Give it its own allowFrom first, so Envoy never replaces the list it inherits.`;
  }
  return undefined;
}

/** True when the first route for this number is the helper route on the route's own account. */
export function hasHelperRoute(cfg: AnyConfig, route: ChatRoute, number: string): boolean {
  const bindings: any[] = Array.isArray(cfg?.bindings) ? cfg.bindings : [];
  const first = bindings.find((b) => bindingMatchesRoute(b, route, number));
  return Boolean(first && first.agentId === route.agentId);
}

/** Adds missing numbers to the route's own account allowlist. Never touches another account. */
export function addToAllowFrom(input: AnyConfig, route: ChatRoute, numbers: readonly string[]): AnyConfig {
  const cfg = clone(input);
  const holder = allowFromHolder(cfg, route);
  const list: string[] = Array.isArray(holder.allowFrom) ? holder.allowFrom : [];
  holder.allowFrom = [...list, ...numbers.filter((n) => !list.includes(n))];
  return cfg;
}

export function openChatInConfig(input: AnyConfig, route: ChatRoute, options: EditOptions): AnyConfig {
  const rules = options.numberForms ?? DEFAULT_NUMBER_FORMS;
  const cfg = clone(input);

  if (!agentExists(cfg, route.agentId)) {
    throw new Error(`Helper agent "${route.agentId}" does not exist. Create it before starting an envoy.`);
  }
  const section = channelSection(cfg, route);
  if (section.dmPolicy === "disabled") {
    throw new Error(`Direct messages are disabled for ${route.channel} (dmPolicy "disabled").`);
  }
  for (const number of route.forms) {
    if (isOwner(number, options)) throw new Error(`Refused: ${number} is an owner number.`);
  }
  const shared = sharedAdmissionProblem(cfg, route);
  if (shared) throw new Error(`Refused: ${shared}`);

  const holder = allowFromHolder(cfg, route);
  const allowFrom: string[] = Array.isArray(holder.allowFrom) ? holder.allowFrom : [];
  for (const number of route.forms) {
    if (allowFrom.some((entry) => typeof entry === "string" && sameNumber(entry, number, rules))) {
      throw new Error(`Refused: ${number} is already on the allowlist. Envoy only opens chats with new numbers.`);
    }
  }
  const bindings: any[] = Array.isArray(cfg.bindings) ? cfg.bindings : [];
  for (const number of route.forms) {
    if (bindings.some((b) => b?.match?.channel === route.channel && peerId(b) && sameNumber(peerId(b)!, number, rules))) {
      throw new Error(`Refused: ${number} already has a route in the config.`);
    }
  }

  holder.allowFrom = [...allowFrom, ...route.forms];
  cfg.bindings = [...route.forms.map((n) => helperBinding(route, n)), ...bindings];
  return cfg;
}

export function closeChatInConfig(input: AnyConfig, route: ChatRoute, options: EditOptions): AnyConfig {
  const rules = options.numberForms ?? DEFAULT_NUMBER_FORMS;
  const cfg = clone(input);
  const forms = route.forms.filter((n) => !isOwner(n, options));

  const holder = allowFromHolder(cfg, route);
  if (Array.isArray(holder.allowFrom)) {
    holder.allowFrom = holder.allowFrom.filter(
      (entry: unknown) => !(typeof entry === "string" && forms.some((n) => sameNumber(entry, n, rules))),
    );
  }
  if (Array.isArray(cfg.bindings)) {
    cfg.bindings = cfg.bindings.filter(
      (b: any) => !(b?.agentId === route.agentId && forms.some((n) => bindingMatchesRoute(b, route, n))),
    );
  }
  return cfg;
}

/**
 * Safety check run before and after every write. An open chat number that is allowed but has no
 * helper route would reach the operator's main agent, so it is a problem. Numbers the operator
 * added themselves are not Envoy's business and are not checked.
 */
export function findConfigProblems(
  cfg: AnyConfig,
  openRoutes: readonly ChatRoute[],
  options: EditOptions & { helperAgentId: string },
): string[] {
  const problems: string[] = [];
  const bindings: any[] = Array.isArray(cfg.bindings) ? cfg.bindings : [];

  if (openRoutes.length > 0 && !agentExists(cfg, options.helperAgentId)) {
    problems.push(`Helper agent "${options.helperAgentId}" does not exist.`);
  }
  for (const route of openRoutes) {
    const shared = sharedAdmissionProblem(cfg, route);
    if (shared) problems.push(shared);
    const holder = allowFromHolder(clone(cfg), route);
    const allowFrom: string[] = Array.isArray(holder.allowFrom) ? holder.allowFrom : [];
    for (const number of route.forms) {
      const allowed = allowFrom.includes(number);
      const firstMatch = bindings.find((b) => bindingMatchesRoute(b, route, number));
      if (allowed && !firstMatch) problems.push(`${number} is allowed but has no route to "${route.agentId}".`);
      if (firstMatch && firstMatch.agentId !== route.agentId) {
        problems.push(`${number} routes to "${firstMatch.agentId}" before the helper route.`);
      }
      if (route.accountId !== "default" && (cfg.channels?.[route.channel]?.allowFrom ?? []).includes(number)) {
        problems.push(`${number} is on the channel-wide allowlist, but its envoy chat is on account "${route.accountId}".`);
      }
    }
  }

  for (const binding of bindings) {
    const id = peerId(binding);
    if (id && binding.agentId === options.helperAgentId && isOwner(id, options)) {
      problems.push(`Owner number ${id} has a route to the helper agent "${binding.agentId}".`);
    }
  }
  return problems;
}
