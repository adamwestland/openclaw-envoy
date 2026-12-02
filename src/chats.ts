/**
 * The chat book: Envoy's own record of each chat, and the timer rules.
 * Pure functions over a plain JSON state. The clock is passed in, so the rules are testable.
 */
import { isKnownMission, missionIds } from "./missions.js";
import { canonicalNumber, DEFAULT_NUMBER_FORMS, sameNumber, type NumberFormRule } from "./phone.js";

export type Limits = {
  maxOpenChats: number;
  maxHelperReplies: number;
  noReplyHours: number;
  quietMinutes: number;
  minApprovalChars: number;
  minBriefChars: number;
};

export const DEFAULT_LIMITS: Limits = {
  maxOpenChats: 5,
  maxHelperReplies: 15,
  noReplyHours: 72,
  quietMinutes: 20,
  minApprovalChars: 15,
  minBriefChars: 40,
};

export type ChatMessage = { from: "envoy" | "them"; at: string; text: string };

export type Chat = {
  key: string;
  number: string;
  forms: string[];
  label: string;
  mission: string;
  brief: string;
  firstMessage: string;
  approved: string;
  channel: "whatsapp";
  accountId: string;
  status: "open" | "closed";
  startedAt: string;
  firstSentAt?: string;
  closedAt?: string;
  closedReason?: string;
  helperReplies: number;
  /** Number of their messages already reported to the main agent. */
  notifiedInbound: number;
  messages: ChatMessage[];
};

export type EnvoyState = { version: 1; chats: Record<string, Chat>; closed: Chat[] };

export type StartInput = Pick<
  Chat,
  "number" | "forms" | "label" | "mission" | "brief" | "firstMessage" | "approved" | "channel" | "accountId"
>;

export type DueAction = { kind: "close"; key: string; reason: "no-reply" | "reply-cap" } | { kind: "notify-quiet"; key: string };

export function emptyState(): EnvoyState {
  return { version: 1, chats: {}, closed: [] };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function openChats(state: EnvoyState): Chat[] {
  return Object.values(state.chats).filter((c) => c.status === "open");
}

export function findChat(
  state: EnvoyState,
  number: string,
  options: { includeClosed?: boolean; rules?: readonly NumberFormRule[] } = {},
): Chat | undefined {
  const rules = options.rules ?? DEFAULT_NUMBER_FORMS;
  const chat = Object.values(state.chats).find((c) => c.forms.some((f) => sameNumber(f, number, rules)));
  if (!chat) return undefined;
  if (chat.status !== "open" && !options.includeClosed) return undefined;
  return chat;
}

export function startChat(
  input0: EnvoyState,
  input: StartInput,
  limits: Limits,
  now: Date,
  rules: readonly NumberFormRule[] = DEFAULT_NUMBER_FORMS,
): { state: EnvoyState; chat: Chat } {
  if (!isKnownMission(input.mission)) {
    throw new Error(`Unknown mission "${input.mission}". Known missions: ${missionIds().join(", ")}.`);
  }
  if ((input.approved ?? "").trim().length < limits.minApprovalChars) {
    throw new Error(
      `The approval must quote the owner's yes: who, where, when and the words (at least ${limits.minApprovalChars} characters).`,
    );
  }
  if ((input.brief ?? "").trim().length < limits.minBriefChars) {
    throw new Error(`The brief is too short (at least ${limits.minBriefChars} characters). Say what to ask and what may be shared.`);
  }
  if (!(input.firstMessage ?? "").trim()) throw new Error("The first message is empty.");
  if (!(input.label ?? "").trim()) throw new Error("The label is empty.");

  if (findChat(input0, input.number, { rules })) {
    throw new Error(`A chat with ${input.number} is already open. Stop it first.`);
  }
  if (openChats(input0).length >= limits.maxOpenChats) {
    throw new Error(`${limits.maxOpenChats} open chats is the limit. Stop one first.`);
  }

  const state = clone(input0);
  const key = canonicalNumber(input.number, rules);
  const previous = state.chats[key];
  if (previous) state.closed.push(previous);

  const chat: Chat = {
    key,
    number: input.number,
    forms: [...input.forms],
    label: input.label.trim(),
    mission: input.mission,
    brief: input.brief.trim(),
    firstMessage: input.firstMessage.trim(),
    approved: input.approved.trim(),
    channel: input.channel,
    accountId: input.accountId,
    status: "open",
    startedAt: now.toISOString(),
    helperReplies: 0,
    notifiedInbound: 0,
    messages: [],
  };
  state.chats[key] = chat;
  return { state, chat: clone(chat) };
}

function withOpenChat(
  input: EnvoyState,
  number: string,
  change: (chat: Chat) => void,
  rules: readonly NumberFormRule[] = DEFAULT_NUMBER_FORMS,
): EnvoyState {
  const found = findChat(input, number, { rules });
  if (!found) return input;
  const state = clone(input);
  change(state.chats[found.key]!);
  return state;
}

export function recordInbound(state: EnvoyState, number: string, text: string, now: Date): EnvoyState {
  return withOpenChat(state, number, (chat) => {
    chat.messages.push({ from: "them", at: now.toISOString(), text });
  });
}

export function recordOutbound(
  state: EnvoyState,
  number: string,
  text: string,
  now: Date,
  options: { first?: boolean } = {},
): EnvoyState {
  return withOpenChat(state, number, (chat) => {
    chat.messages.push({ from: "envoy", at: now.toISOString(), text });
    if (options.first) chat.firstSentAt ??= now.toISOString();
    else chat.helperReplies += 1;
  });
}

export function markNotified(state: EnvoyState, number: string, _now: Date): EnvoyState {
  return withOpenChat(state, number, (chat) => {
    chat.notifiedInbound = chat.messages.filter((m) => m.from === "them").length;
  });
}

export function stopChat(input: EnvoyState, number: string, reason: string, now: Date): EnvoyState {
  return withOpenChat(input, number, (chat) => {
    chat.status = "closed";
    chat.closedAt = now.toISOString();
    chat.closedReason = reason;
  });
}

export function dueActions(state: EnvoyState, limits: Limits, now: Date): DueAction[] {
  const actions: DueAction[] = [];
  for (const chat of openChats(state)) {
    if (chat.helperReplies > limits.maxHelperReplies) {
      actions.push({ kind: "close", key: chat.key, reason: "reply-cap" });
      continue;
    }
    const theirs = chat.messages.filter((m) => m.from === "them");
    const last = chat.messages.at(-1)?.at ?? chat.firstSentAt ?? chat.startedAt;
    const quietMs = now.getTime() - Date.parse(last);
    if (theirs.length === 0) {
      if (quietMs > limits.noReplyHours * 3_600_000) actions.push({ kind: "close", key: chat.key, reason: "no-reply" });
      continue;
    }
    if (theirs.length > chat.notifiedInbound && quietMs >= limits.quietMinutes * 60_000) {
      actions.push({ kind: "notify-quiet", key: chat.key });
    }
  }
  return actions;
}
