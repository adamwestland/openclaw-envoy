/**
 * Envoy core. Talks to OpenClaw only through the Host interface, so it can be tested with a fake host.
 */
import {
  checkNudge,
  DEFAULT_LIMITS,
  dropNudge,
  dueActions,
  findChat,
  limitReached,
  markNotified,
  openChats,
  recordInbound,
  recordOutbound,
  reserveNudge,
  startChat,
  stopChat,
  type Chat,
  type EnvoyState,
  type Limits,
} from "./chats.js";
import {
  addToAllowFrom,
  allowFromFor,
  closeChatInConfig,
  findConfigProblems,
  hasHelperRoute,
  openChatInConfig,
  sharedAdmissionProblem,
  type ChatRoute,
} from "./config-edit.js";
import { DEFAULT_NUMBER_FORMS, normalizeNumber, numberForms, sameNumber, type NumberFormRule } from "./phone.js";
import type { StateStore } from "./store.js";
import { closedNotice, helperContext, quietNotice, resultForOwner } from "./texts.js";

export type AfterWrite = "auto" | "restart";

export interface Host {
  now(): Date;
  readConfig(): any;
  /** Run a pure edit on the live config. The host validates before it writes and throws on failure. */
  mutateConfig(mutate: (cfg: any) => any, afterWrite: AfterWrite): Promise<void>;
  send(message: { channel: "whatsapp"; accountId: string; to: string; text: string }): Promise<{ ok: boolean; error?: string }>;
  /** Put a system event in the main agent's session and wake it. */
  wake(text: string): void | Promise<void>;
  log: { info(msg: string): void; warn(msg: string): void };
}

export type Settings = {
  owners: string[];
  helperAgentId: string;
  accountId: string;
  limits: Limits;
  afterWrite: AfterWrite;
  allowedCountryCodes: string[];
  numberForms?: NumberFormRule[];
};

/** Who is calling a tool, as OpenClaw reports it. Never taken from tool arguments. */
export type Caller = { senderIsOwner?: boolean; senderId?: string };

export type DashboardChat = {
  number: string;
  label: string;
  mission: string;
  status: "open" | "closed";
  startedAt: string;
  lastActivity: string;
  closedReason?: string;
  theirMessages: number;
  envoyReplies: number;
  maxEnvoyReplies: number;
  nudges: number;
  messages: { from: "envoy" | "them"; at: string; text: string }[];
};

export type NudgeArgs = { number: string; text: string; approved: string };

export type StartArgs = {
  number: string;
  label: string;
  mission: string;
  brief: string;
  firstMessage: string;
  approved: string;
};

const CHANNEL = "whatsapp" as const;
const IN_FLIGHT_KEY = Symbol.for("openclaw-envoy.in-flight");
const LIFECYCLE_KEY = Symbol.for("openclaw-envoy.lifecycle");

export class Envoy {
  private state: EnvoyState | undefined;
  /** First-message texts sent by Envoy itself, so their echo in message_sent is not counted as a helper reply. */
  private pendingEcho = new Map<string, string[]>();
  /**
   * Envoy sends allowed by the send guard but not yet reported sent or failed, per chat. Shared by every plugin
   * copy in the process: the send guard and the sent report can run in different copies.
   */
  private get inFlight(): Map<string, number> {
    const g = globalThis as Record<symbol, Map<string, Map<string, number>> | undefined>;
    const all = (g[IN_FLIGHT_KEY] ??= new Map());
    let mine = all.get(this.store.path);
    if (!mine) all.set(this.store.path, (mine = new Map()));
    return mine;
  }

  constructor(
    private readonly host: Host,
    private readonly store: StateStore,
    private readonly settings: Settings,
  ) {}

  private get rules(): readonly NumberFormRule[] {
    return [...DEFAULT_NUMBER_FORMS, ...(this.settings.numberForms ?? [])];
  }

  private get limits(): Limits {
    return { ...DEFAULT_LIMITS, ...this.settings.limits };
  }

  async init(): Promise<void> {
    this.state = await this.store.load();
  }

  /**
   * Rereads the state file when another plugin copy changed it. OpenClaw can load several copies of the plugin
   * in one gateway (12.8 does), so the in-memory state can be stale. Call it before any read.
   */
  async refresh(): Promise<void> {
    const changed = await this.store.loadIfChanged();
    if (changed) this.state = changed;
  }

  private current(): EnvoyState {
    if (!this.state) throw new Error("Envoy is not ready yet.");
    return this.state;
  }

  private async update(change: (s: EnvoyState) => EnvoyState): Promise<EnvoyState> {
    this.state = await this.store.update(change);
    return this.state;
  }

  /**
   * Runs a lifecycle operation (start, stop, close, timer pass, gateway-start reconcile) alone: one at a time for
   * this state file across every plugin copy in the process. The state check, the config write and the state
   * commit happen together, so two operations can never commit snapshots that overwrite each other.
   */
  private lifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const g = globalThis as Record<symbol, Map<string, Promise<unknown>> | undefined>;
    const all = (g[LIFECYCLE_KEY] ??= new Map());
    const run = (all.get(this.store.path) ?? Promise.resolve()).then(async () => {
      await this.refresh();
      return operation();
    });
    all.set(this.store.path, run.catch(() => undefined));
    return run;
  }

  private requireOwner(caller: Caller): void {
    if (caller.senderIsOwner === true) return;
    if (caller.senderId && this.settings.owners.some((o) => sameNumber(o, safeNumber(caller.senderId!) ?? "", this.rules))) {
      return;
    }
    throw new Error("Refused: only the owner can start or stop an envoy, and this turn is not from the owner.");
  }

  /**
   * Refuses a turn whose sender is known and is not an owner. A turn with no sender (a timer wake-up,
   * or a dashboard call the gateway already authorized) is allowed, so open chats can still be read and stopped.
   */
  assertCaller(caller: Caller): void {
    if (caller.senderIsOwner === true) return;
    const sender = caller.senderId ? safeNumber(caller.senderId) : undefined;
    if (caller.senderId) {
      if (sender && this.settings.owners.some((o) => sameNumber(o, sender, this.rules))) return;
      throw new Error("Refused: only the owner can use Envoy, and this turn is from someone else.");
    }
    if (caller.senderIsOwner === false) throw new Error("Refused: only the owner can use Envoy, and this turn is from someone else.");
  }

  /**
   * For reading and stopping chats (status, result, dashboard, widget, stop). Like assertCaller, but a turn with no
   * sender is allowed even when it is marked not-owner: OpenClaw 2026.12.8 marks its own system turns (the closed
   * and quiet notices) that way. Stopping only removes access. A turn from a known sender who is not an owner is
   * still refused. Start and nudge stay owner-only.
   */
  assertOwnerOrSystem(caller: Caller): void {
    if (caller.senderIsOwner === true || !caller.senderId) return;
    this.assertCaller(caller);
  }

  private route(chat: Pick<Chat, "forms" | "accountId">): ChatRoute {
    return { channel: CHANNEL, accountId: chat.accountId, agentId: this.settings.helperAgentId, forms: chat.forms };
  }

  private editOptions() {
    return { owners: this.settings.owners, numberForms: this.rules, helperAgentId: this.settings.helperAgentId };
  }

  private openRoutes(state: EnvoyState): ChatRoute[] {
    return openChats(state).map((c) => this.route(c));
  }

  /** Apply a config edit, refusing any result that fails the safety check. */
  private async writeConfig(edit: (cfg: any) => any, routesAfter: ChatRoute[]): Promise<void> {
    await this.host.mutateConfig((cfg) => {
      const next = edit(cfg);
      const problems = findConfigProblems(next, routesAfter, this.editOptions());
      if (problems.length > 0) throw new Error(`Refused by the Envoy safety check: ${problems.join(" ")}`);
      return next;
    }, this.settings.afterWrite);
  }

  async start(args: StartArgs, caller: Caller): Promise<Chat> {
    await this.refresh();
    this.requireOwner(caller);
    const number = normalizeNumber(args.number, { allowedCountryCodes: this.settings.allowedCountryCodes });
    const forms = numberForms(number, this.rules);
    if (this.settings.owners.some((o) => forms.some((f) => sameNumber(o, f, this.rules)))) {
      throw new Error(`Refused: ${number} is an owner number.`);
    }
    const input = { ...args, number, forms, channel: CHANNEL, accountId: this.settings.accountId };

    const chat = await this.lifecycle(async () => {
      // Check every rule against the latest state before touching the config.
      const planned = startChat(this.current(), input, this.limits, this.host.now(), this.rules);
      const route = this.route(planned.chat);
      await this.writeConfig((cfg) => openChatInConfig(cfg, route, this.editOptions()), [
        ...this.openRoutes(this.current()),
        route,
      ]);
      try {
        // Apply the start to the state as it is now, never a snapshot taken before the write.
        await this.update((s) => startChat(s, input, this.limits, this.host.now(), this.rules).state);
      } catch (error) {
        // The chat was not saved, so nothing tracks the route: take it out again.
        await this.host.mutateConfig((cfg) => closeChatInConfig(cfg, route, this.editOptions()), this.settings.afterWrite);
        throw error;
      }
      return findChat(this.current(), number, { rules: this.rules })!;
    });

    // A stop between the commit and the send must win: check the state again before sending.
    await this.refresh();
    if (this.current().chats[chat.key]?.status !== "open") throw new Error("The chat was stopped before the first message.");
    this.expectEcho(chat.key, chat.firstMessage);
    const sent = await this.host.send({ channel: CHANNEL, accountId: this.settings.accountId, to: number, text: chat.firstMessage });
    if (!sent.ok) {
      await this.lifecycle(async () => {
        if (this.current().chats[chat.key]?.status === "open") await this.close(chat.key, "first-send-failed");
      });
      throw new Error(`The first message was not sent (${sent.error ?? "unknown error"}). The route was removed.`);
    }
    await this.update((s) => recordOutbound(s, number, chat.firstMessage, this.host.now(), { first: true }, this.limits));
    return findChat(this.current(), number, { rules: this.rules, includeClosed: true })!;
  }

  /**
   * Sends one owner-approved follow-up into an open chat where they have not replied. The nudge is saved on the
   * chat before the send (inside lifecycle), so two calls can never both pass the limit. It does not restart the
   * no-reply window: a chat with no reply still closes noReplyHours after the first message.
   */
  async nudge(args: NudgeArgs, caller: Caller): Promise<Chat> {
    await this.refresh();
    this.requireOwner(caller);
    const number = normalizeNumber(args.number);
    const input = { number, text: args.text ?? "", approved: args.approved ?? "" };

    const reserved = await this.lifecycle(async () => {
      // Check against the latest state, then save the nudge against the state as it is now.
      const { key } = checkNudge(this.current(), input, this.limits, this.host.now(), this.rules);
      await this.update((s) => reserveNudge(s, input, this.limits, this.host.now(), this.rules));
      const nudge = this.current().chats[key]!.nudges!.at(-1)!;
      return { key, at: nudge.at, text: nudge.text };
    });

    // A stop or their reply between the save and the send must win: check the state again before sending.
    await this.refresh();
    const chat = this.current().chats[reserved.key];
    const refuse = async (why: string): Promise<never> => {
      await this.lifecycle(async () => {
        await this.update((s) => dropNudge(s, number, reserved.at, this.rules));
      });
      throw new Error(why);
    };
    if (chat?.status !== "open") return refuse("The chat was closed before the follow-up was sent.");
    if (chat.messages.some((m) => m.from === "them")) return refuse("They replied before the follow-up was sent. Nothing was sent.");

    this.expectEcho(reserved.key, reserved.text);
    const sent = await this.host.send({ channel: CHANNEL, accountId: chat.accountId, to: number, text: reserved.text });
    if (!sent.ok) {
      this.consumeEcho(reserved.key, reserved.text);
      return refuse(`The follow-up was not sent (${sent.error ?? "unknown error"}). The chat stays open.`);
    }
    await this.update((s) => recordOutbound(s, number, reserved.text, this.host.now(), { nudgeAt: reserved.at }, this.limits));
    return findChat(this.current(), number, { rules: this.rules, includeClosed: true })!;
  }

  private expectEcho(key: string, text: string) {
    this.pendingEcho.set(key, [...(this.pendingEcho.get(key) ?? []), text]);
  }

  private consumeEcho(key: string, text: string): boolean {
    const list = this.pendingEcho.get(key) ?? [];
    const i = list.indexOf(text);
    if (i < 0) return false;
    list.splice(i, 1);
    return true;
  }

  async status(caller: Caller = {}): Promise<{ open: Chat[] }> {
    await this.refresh();
    this.assertOwnerOrSystem(caller);
    return { open: openChats(this.current()) };
  }

  /** What the dashboard widget shows. Leaves out the brief and the approval quote. */
  async dashboardView(caller: Caller = {}): Promise<{ open: DashboardChat[]; closed: DashboardChat[] }> {
    await this.refresh();
    this.assertOwnerOrSystem(caller);
    const state = this.current();
    const view = (c: Chat): DashboardChat => ({
      number: c.number,
      label: c.label,
      mission: c.mission,
      status: c.status,
      startedAt: c.startedAt,
      lastActivity: c.messages.at(-1)?.at ?? c.firstSentAt ?? c.startedAt,
      ...(c.closedReason ? { closedReason: c.closedReason } : {}),
      theirMessages: c.messages.filter((m) => m.from === "them").length,
      envoyReplies: c.helperReplies,
      maxEnvoyReplies: this.limits.maxHelperReplies,
      nudges: (c.nudges ?? []).filter((n) => n.sent).length,
      messages: c.messages.slice(-20).map((m) => ({ from: m.from, at: m.at, text: m.text })),
    });
    const closed = [...Object.values(state.chats).filter((c) => c.status === "closed"), ...state.closed]
      .sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""))
      .slice(0, 10);
    return { open: openChats(state).map(view), closed: closed.map(view) };
  }

  async result(number: string, caller: Caller = {}): Promise<string> {
    await this.refresh();
    this.assertOwnerOrSystem(caller);
    const chat = findChat(this.current(), normalizeNumber(number), { includeClosed: true, rules: this.rules });
    if (!chat) throw new Error(`No envoy chat with ${number}.`);
    return resultForOwner(chat);
  }

  /** The owner, or a turn with no sender (a timer wake-up), may stop a chat. */
  async stop(number: string, caller: Caller = {}): Promise<Chat> {
    await this.refresh();
    this.assertOwnerOrSystem(caller);
    return this.lifecycle(async () => {
      const chat = findChat(this.current(), normalizeNumber(number), { rules: this.rules });
      if (!chat) throw new Error(`No open envoy chat with ${number}.`);
      return this.close(chat.key, "stopped by owner");
    });
  }

  /** Close in the state first (so sends are cancelled at once), then remove the route. Call inside lifecycle(). */
  private async close(key: string, reason: string): Promise<Chat> {
    const chat = this.current().chats[key]!;
    await this.update((s) => stopChat(s, key, reason, this.host.now(), this.limits));
    const route = this.route(chat);
    // Removal only: it can never admit anyone, so it must not be blocked by a problem in another chat's routing.
    await this.host.mutateConfig((cfg) => closeChatInConfig(cfg, route, this.editOptions()), this.settings.afterWrite);
    return this.current().chats[key]!;
  }

  /** The account an event belongs to. OpenClaw omits it for single-account setups, which means "default". */
  private eventAccount(accountId: string | undefined): string {
    return accountId && accountId.trim() ? accountId : "default";
  }

  /** The open chat for this number on this account, or undefined. */
  private chatOn(number: string, accountId: string | undefined, includeClosed = false): Chat | undefined {
    return findChat(this.current(), number, { rules: this.rules, accountId: this.eventAccount(accountId), includeClosed });
  }

  async onInbound(event: { channel: string; accountId?: string; from: string; text: string }): Promise<void> {
    if (event.channel !== CHANNEL) return;
    await this.refresh();
    const from = safeNumber(event.from);
    const chat = from ? this.chatOn(from, event.accountId) : undefined;
    if (!from || !chat) return;
    await this.update((s) => recordInbound(s, from, event.text, this.host.now(), this.limits));
    await this.closeIfLimitReached(chat.key);
  }

  async onOutboundSent(event: { channel: string; accountId?: string; to: string; text: string; success: boolean }): Promise<void> {
    if (event.channel !== CHANNEL) return;
    await this.refresh();
    const to = safeNumber(event.to);
    const chat = to ? this.chatOn(to, event.accountId) : undefined;
    if (!to || !chat) return;
    if (event.success && this.consumeEcho(chat.key, event.text)) return;
    const reserved = this.inFlight.get(chat.key) ?? 0;
    if (reserved > 0) this.inFlight.set(chat.key, reserved - 1);
    if (!event.success) return;
    await this.update((s) => recordOutbound(s, to, event.text, this.host.now(), {}, this.limits));
    await this.closeIfLimitReached(chat.key);
  }

  /** Closes an open chat at once when it has reached a hard limit, and tells the main agent why. */
  private async closeIfLimitReached(key: string): Promise<void> {
    const closed = await this.lifecycle(async () => {
      const chat = this.current().chats[key];
      if (!chat || chat.status !== "open") return undefined;
      const reason = limitReached(chat, this.limits, this.host.now());
      if (!reason) return undefined;
      this.inFlight.delete(key);
      await this.close(key, reason);
      return { chat, reason };
    });
    if (closed) await this.host.wake(closedNotice(closed.chat, closed.reason, this.limits));
  }

  /**
   * Records their message from the envoy's own turn. Some hosts never send message_received to plugins
   * (OpenClaw 12.8 WhatsApp sends it only when pluginHooks.messageReceived is on), but the envoy always runs
   * for each message routed to it. A rebuilt turn (same id) and a message already recorded by message_received
   * are not counted twice.
   */
  async onHelperTurn(turn: { agentId?: string; channel?: string; accountId?: string; senderId?: string; text?: string; messageId?: string }): Promise<void> {
    if (turn.agentId !== this.settings.helperAgentId || turn.channel !== CHANNEL) return;
    const text = (turn.text ?? "").trim();
    if (!text) return;
    await this.refresh();
    const from = turn.senderId ? safeNumber(turn.senderId) : undefined;
    const chat = from ? this.chatOn(from, turn.accountId) : undefined;
    if (!from || !chat) return;
    await this.update((s) => recordInbound(s, from, text, this.host.now(), this.limits, { turnId: turn.messageId }));
    await this.closeIfLimitReached(chat.key);
  }

  /** System context for the helper agent's turn, or undefined for any other agent. */
  helperContextFor(ctx: { agentId?: string; channel?: string; accountId?: string; senderId?: string }): string | undefined {
    if (ctx.agentId !== this.settings.helperAgentId) return undefined;
    const sender = ctx.senderId ? safeNumber(ctx.senderId) : undefined;
    const chat = ctx.channel === CHANNEL && sender ? this.chatOn(sender, ctx.accountId) : undefined;
    if (!chat || limitReached(chat, this.limits, this.host.now())) {
      return "This conversation has no open Envoy chat. Reply exactly NO_REPLY and do nothing else.";
    }
    return helperContext(chat);
  }

  /**
   * The envoy's message with the gateway's reply prefix (for example "[Nell]") removed, or undefined to leave it.
   * The prefix names the owner's assistant, and the business must not see it.
   */
  cleanOutgoing(event: { channel: string; accountId?: string; to: string; sessionKey?: string; content: string }): string | undefined {
    if (event.channel !== CHANNEL) return undefined;
    if (!(event.sessionKey ?? "").startsWith(`agent:${this.settings.helperAgentId}:`)) return undefined;
    const to = safeNumber(event.to);
    if (!to || !this.chatOn(to, event.accountId)) return undefined;
    const cfg = this.host.readConfig();
    const account = this.eventAccount(event.accountId);
    const prefixes = [
      cfg?.channels?.whatsapp?.accounts?.[account]?.responsePrefix,
      cfg?.channels?.whatsapp?.responsePrefix,
      cfg?.messages?.responsePrefix,
    ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
    const text = event.content.trimStart();
    for (const prefix of prefixes) {
      if (text.startsWith(prefix.trim())) return text.slice(prefix.trim().length).trimStart();
    }
    return undefined;
  }

  /**
   * True when a send must be blocked: the helper writing to a number with no open chat on that account,
   * to a chat at a hard limit or out of reply budget (sends in flight count), or anyone writing to a closed chat.
   */
  shouldCancelSend(event: { channel: string; accountId?: string; to: string; sessionKey?: string }): boolean {
    if (event.channel !== CHANNEL) return false;
    const to = safeNumber(event.to);
    if (!to) return false;
    const isHelper = (event.sessionKey ?? "").startsWith(`agent:${this.settings.helperAgentId}:`);
    const open = this.chatOn(to, event.accountId);
    if (open) {
      if (!isHelper) return false;
      if (limitReached(open, this.limits, this.host.now())) {
        void this.closeIfLimitReached(open.key).catch((e) => this.host.log.warn(`Envoy close failed: ${String(e)}`));
        return true;
      }
      const reserved = this.inFlight.get(open.key) ?? 0;
      if (open.helperReplies + reserved >= this.limits.maxHelperReplies) return true;
      this.inFlight.set(open.key, reserved + 1);
      return false;
    }
    if (isHelper) return true;
    return Boolean(this.chatOn(to, event.accountId, true));
  }

  async tick(): Promise<void> {
    const wakes = await this.lifecycle(async () => {
      const out: string[] = [];
      for (const action of dueActions(this.current(), this.limits, this.host.now())) {
        const chat = this.current().chats[action.key];
        if (!chat || chat.status !== "open") continue;
        if (action.kind === "notify-quiet") {
          await this.update((s) => markNotified(s, chat.number, this.host.now()));
          out.push(quietNotice(chat));
        } else {
          await this.close(action.key, action.reason);
          out.push(closedNotice(chat, action.reason, this.limits));
        }
      }
      return out;
    });
    for (const text of wakes) await this.host.wake(text);
  }

  /**
   * At gateway start: some hosts rewrite allowFrom at boot. Put back missing entries for open chats
   * whose route survived. A chat whose route is gone is closed, never admitted without a route.
   */
  async reconcile(): Promise<void> {
    const wakes = await this.lifecycle(async () => {
      const out: string[] = [];
      const cfg = this.host.readConfig();
      for (const chat of openChats(this.current())) {
        const route = this.route(chat);
        const shared = sharedAdmissionProblem(cfg, route);
        if (shared) {
          await this.close(chat.key, "allowlist shared with another account");
          out.push(`Envoy chat "${chat.label}" (${chat.number}) closed at gateway start: ${shared}`);
          continue;
        }
        if (!chat.forms.every((n) => hasHelperRoute(cfg, route, n))) {
          await this.close(chat.key, "route missing at gateway start");
          out.push(`Envoy chat "${chat.label}" (${chat.number}) closed: its route was missing at gateway start.`);
        }
      }
      for (const chat of openChats(this.current())) {
        const route = this.route(chat);
        const missing = chat.forms.filter((f) => !allowFromFor(this.host.readConfig(), route).includes(f));
        if (missing.length === 0) continue;
        await this.writeConfig((c) => addToAllowFrom(c, route, missing), this.openRoutes(this.current()));
        this.host.log.info(`Envoy put back ${missing.length} allowlist entries for "${chat.label}" on account "${chat.accountId}".`);
      }
      await this.removeOrphanRoutes();
      return out;
    });
    for (const text of wakes) await this.host.wake(text);
  }

  /**
   * Removes routes to the envoy agent that no open chat owns, with their allowlist entries. Envoy only routes
   * numbers that were not already allowed, so these entries are its own (left behind by a crash between the
   * config write and the state commit). Call inside lifecycle().
   */
  private async removeOrphanRoutes(): Promise<void> {
    const cfg = this.host.readConfig();
    const bindings: any[] = Array.isArray(cfg?.bindings) ? cfg.bindings : [];
    const open = openChats(this.current());
    for (const b of bindings) {
      if (b?.agentId !== this.settings.helperAgentId || b?.match?.channel !== CHANNEL) continue;
      const peer = typeof b?.match?.peer?.id === "string" ? safeNumber(b.match.peer.id) : undefined;
      if (!peer) continue;
      const accountId = this.eventAccount(b.match.accountId);
      if (open.some((c) => c.accountId === accountId && c.forms.some((f) => sameNumber(f, peer, this.rules)))) continue;
      const route: ChatRoute = { channel: CHANNEL, accountId, agentId: this.settings.helperAgentId, forms: [peer] };
      await this.host.mutateConfig((c) => closeChatInConfig(c, route, this.editOptions()), this.settings.afterWrite);
      this.host.log.info(`Envoy removed a leftover route and allowlist entry for ${peer} on account "${accountId}".`);
    }
  }


}

function safeNumber(value: string): string | undefined {
  try {
    return normalizeNumber(value);
  } catch {
    return undefined;
  }
}
