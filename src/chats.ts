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
  /** A stored message is cut to this many characters. */
  maxMessageChars: number;
  /** A chat stops storing messages and closes at this many messages. */
  maxMessagesPerChat: number;
  /** A chat closes after this many quiet hours, even after they replied. */
  idleHours: number;
  /** A chat closes this many days after it starts. */
  maxChatDays: number;
  /** Closed chats kept for envoy_result and the dashboard. */
  maxClosedChats: number;
  /** Follow-up messages the owner may send into a chat with no reply yet. 0 turns nudges off. */
  maxNudges: number;
  /** A nudge waits at least this many hours after the last Envoy send (the first message or a nudge). */
  minNudgeGapHours: number;
};

export const DEFAULT_LIMITS: Limits = {
  maxOpenChats: 5,
  maxHelperReplies: 15,
  noReplyHours: 72,
  quietMinutes: 20,
  minApprovalChars: 15,
  minBriefChars: 40,
  maxMessageChars: 4000,
  maxMessagesPerChat: 200,
  idleHours: 72,
  maxChatDays: 14,
  maxClosedChats: 50,
  maxNudges: 1,
  minNudgeGapHours: 4,
};

/** A follow-up the owner approved, sent into a chat with no reply yet. */
export type Nudge = { at: string; text: string; approved: string; sent: boolean };

export type ChatMessage = { from: "envoy" | "them"; at: string; text: string };

export type Chat = {
  /** Envoy turn ids already recorded, so a rebuilt turn is not recorded twice. */
  seenTurnIds?: string[];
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
  /** Follow-ups the owner approved. A nudge is saved before it is sent, so two nudges can never both pass the limit. */
  nudges?: Nudge[];
  /** Number of their messages already reported to the main agent. */
  notifiedInbound: number;
  messages: ChatMessage[];
};

export type EnvoyState = { version: 1; chats: Record<string, Chat>; closed: Chat[] };

export type StartInput = Pick<
  Chat,
  "number" | "forms" | "label" | "mission" | "brief" | "firstMessage" | "approved" | "channel" | "accountId"
>;

export type CloseReason = "no-reply" | "reply-cap" | "message-cap" | "idle" | "max-age";

export type DueAction = { kind: "close"; key: string; reason: CloseReason } | { kind: "notify-quiet"; key: string };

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
  options: { includeClosed?: boolean; rules?: readonly NumberFormRule[]; accountId?: string } = {},
): Chat | undefined {
  const rules = options.rules ?? DEFAULT_NUMBER_FORMS;
  const chat = Object.values(state.chats).find(
    (c) =>
      (options.accountId === undefined || c.accountId === options.accountId) &&
      c.forms.some((f) => sameNumber(f, number, rules)),
  );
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

export type NudgeInput = { number: string; text: string; approved: string };

/** The open chat a nudge may go to, or an error that says why not. Changes nothing. */
export function checkNudge(
  state: EnvoyState,
  input: NudgeInput,
  limits: Limits,
  now: Date,
  rules: readonly NumberFormRule[] = DEFAULT_NUMBER_FORMS,
): Chat {
  if ((input.approved ?? "").trim().length < limits.minApprovalChars) {
    throw new Error(
      `The approval must quote the owner's yes to this follow-up: who, where, when and the words (at least ${limits.minApprovalChars} characters).`,
    );
  }
  if (!(input.text ?? "").trim()) throw new Error("The follow-up message is empty.");
  const chat = findChat(state, input.number, { rules });
  if (!chat) throw new Error(`No open envoy chat with ${input.number}.`);
  if (chat.messages.some((m) => m.from === "them")) {
    throw new Error(`They already replied in the chat with ${input.number}. The envoy answers them, so no follow-up is needed.`);
  }
  const nudges = chat.nudges ?? [];
  if (limits.maxNudges <= 0) throw new Error("Follow-up messages are turned off (maxNudges is 0).");
  if (nudges.length >= limits.maxNudges) {
    throw new Error(`The chat with ${input.number} already has ${nudges.length} follow-up message(s). ${limits.maxNudges} is the limit.`);
  }
  if (!chat.firstSentAt) throw new Error(`The first message to ${input.number} was not sent yet.`);
  const lastSend = nudges.at(-1)?.at ?? chat.firstSentAt;
  const gapMs = now.getTime() - Date.parse(lastSend);
  if (gapMs < limits.minNudgeGapHours * 3_600_000) {
    const waitMin = Math.ceil((limits.minNudgeGapHours * 3_600_000 - gapMs) / 60_000);
    throw new Error(
      `Too soon: a follow-up waits at least ${limits.minNudgeGapHours} hours after the last message (${lastSend}). Try again in ${waitMin} minutes.`,
    );
  }
  if (now.getTime() - Date.parse(chat.firstSentAt) > limits.noReplyHours * 3_600_000) {
    throw new Error(`The chat with ${input.number} had no reply in ${limits.noReplyHours} hours and is closing.`);
  }
  if (limitReached(chat, limits, now)) throw new Error(`The chat with ${input.number} has reached a limit and is closing.`);
  return chat;
}

/** Checks the nudge and saves it on the chat, not yet sent. Throws when checkNudge refuses. */
export function reserveNudge(
  input0: EnvoyState,
  input: NudgeInput,
  limits: Limits,
  now: Date,
  rules: readonly NumberFormRule[] = DEFAULT_NUMBER_FORMS,
): EnvoyState {
  const found = checkNudge(input0, input, limits, now, rules);
  const state = clone(input0);
  const chat = state.chats[found.key]!;
  chat.nudges = [...(chat.nudges ?? []), { at: now.toISOString(), text: input.text.trim(), approved: input.approved.trim(), sent: false }];
  return state;
}

/** Takes back a saved nudge that was not sent, so the owner can try again. */
export function dropNudge(input: EnvoyState, number: string, at: string, rules: readonly NumberFormRule[] = DEFAULT_NUMBER_FORMS): EnvoyState {
  return withOpenChat(
    input,
    number,
    (chat) => {
      chat.nudges = (chat.nudges ?? []).filter((n) => n.sent || n.at !== at);
    },
    rules,
  );
}

function bounded(text: string, limits: Limits): string {
  if (text.length <= limits.maxMessageChars) return text;
  return `${text.slice(0, limits.maxMessageChars)} [cut: ${text.length - limits.maxMessageChars} more characters]`;
}

/** A message from them with the same text this close in time is the same message seen by a second hook. */
const SAME_MESSAGE_MS = 10 * 60_000;
const MAX_TURN_IDS = 50;

/** True when `outer` is `inner` with a bracketed header in front, for example "[WhatsApp +52…] Hola". */
function wraps(outer: string, inner: string): boolean {
  if (!inner || outer.length <= inner.length || !outer.endsWith(inner)) return false;
  const head = outer.slice(0, outer.length - inner.length).trim();
  return head.startsWith("[") && head.endsWith("]");
}

export function recordInbound(
  state: EnvoyState,
  number: string,
  text: string,
  now: Date,
  limits: Limits = DEFAULT_LIMITS,
  options: { turnId?: string } = {},
): EnvoyState {
  return withOpenChat(state, number, (chat) => {
    const seen = chat.seenTurnIds ?? [];
    if (options.turnId && seen.includes(options.turnId)) return;
    if (options.turnId) chat.seenTurnIds = [...seen, options.turnId].slice(-MAX_TURN_IDS);
    const stored = bounded(text, limits);
    const last = [...chat.messages].reverse().find((m) => m.from === "them");
    // The same message seen by two hooks, one of which may wrap it in extra text (a sender line, a timestamp).
    const same = last && (last.text === stored || wraps(stored, last.text) || wraps(last.text, stored));
    if (last && same && now.getTime() - Date.parse(last.at) < SAME_MESSAGE_MS) return;
    if (chat.messages.length >= limits.maxMessagesPerChat) return;
    chat.messages.push({ from: "them", at: now.toISOString(), text: stored });
  });
}

export function recordOutbound(
  state: EnvoyState,
  number: string,
  text: string,
  now: Date,
  options: { first?: boolean; nudgeAt?: string } = {},
  limits: Limits = DEFAULT_LIMITS,
): EnvoyState {
  return withOpenChat(state, number, (chat) => {
    if (options.first) chat.firstSentAt ??= now.toISOString();
    else if (options.nudgeAt) {
      // The owner's follow-up, not an envoy reply: it does not count against the reply cap.
      const nudge = chat.nudges?.find((n) => n.at === options.nudgeAt);
      if (nudge) nudge.sent = true;
    } else chat.helperReplies += 1;
    if (chat.messages.length >= limits.maxMessagesPerChat) return;
    chat.messages.push({ from: "envoy", at: now.toISOString(), text: bounded(text, limits) });
  });
}

export function markNotified(state: EnvoyState, number: string, _now: Date): EnvoyState {
  return withOpenChat(state, number, (chat) => {
    chat.notifiedInbound = chat.messages.filter((m) => m.from === "them").length;
  });
}

export function stopChat(input: EnvoyState, number: string, reason: string, now: Date, limits: Limits = DEFAULT_LIMITS): EnvoyState {
  const state = withOpenChat(input, number, (chat) => {
    chat.status = "closed";
    chat.closedAt = now.toISOString();
    chat.closedReason = reason;
  });
  return pruneClosed(state, limits);
}

/** Keeps only the newest closed chats, so the state file stays bounded. */
function pruneClosed(input: EnvoyState, limits: Limits): EnvoyState {
  const closedInMap = Object.values(input.chats).filter((c) => c.status === "closed");
  const all = [...closedInMap, ...input.closed].sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""));
  if (all.length <= limits.maxClosedChats) return input;
  const keep = new Set(all.slice(0, limits.maxClosedChats));
  const state = clone(input);
  for (const chat of closedInMap) if (!keep.has(chat)) delete state.chats[chat.key];
  state.closed = input.closed.filter((c) => keep.has(c)).map((c) => clone(c));
  return state;
}

/** The hard limit an open chat has reached, if any. Checked on every send and message, and by the timer. */
export function limitReached(chat: Chat, limits: Limits, now: Date): "reply-cap" | "message-cap" | "max-age" | undefined {
  if (chat.helperReplies >= limits.maxHelperReplies) return "reply-cap";
  if (chat.messages.length >= limits.maxMessagesPerChat) return "message-cap";
  if (now.getTime() - Date.parse(chat.startedAt) > limits.maxChatDays * 86_400_000) return "max-age";
  return undefined;
}

export function dueActions(state: EnvoyState, limits: Limits, now: Date): DueAction[] {
  const actions: DueAction[] = [];
  for (const chat of openChats(state)) {
    const close = (reason: CloseReason) => actions.push({ kind: "close", key: chat.key, reason });
    const hard = limitReached(chat, limits, now);
    if (hard) {
      close(hard);
      continue;
    }
    const theirs = chat.messages.filter((m) => m.from === "them");
    if (theirs.length === 0) {
      // Counted from the first message, so a nudge does not keep a chat with no reply open longer.
      const sinceFirst = now.getTime() - Date.parse(chat.firstSentAt ?? chat.startedAt);
      if (sinceFirst > limits.noReplyHours * 3_600_000) close("no-reply");
      continue;
    }
    const last = chat.messages.at(-1)?.at ?? chat.firstSentAt ?? chat.startedAt;
    const quietMs = now.getTime() - Date.parse(last);
    if (quietMs > limits.idleHours * 3_600_000) {
      close("idle");
      continue;
    }
    if (theirs.length > chat.notifiedInbound && quietMs >= limits.quietMinutes * 60_000) {
      actions.push({ kind: "notify-quiet", key: chat.key });
    }
  }
  return actions;
}
