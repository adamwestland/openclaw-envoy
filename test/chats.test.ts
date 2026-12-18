import { describe, expect, it } from "vitest";
import {
  checkNudge,
  DEFAULT_LIMITS,
  dropNudge,
  dueActions,
  emptyState,
  limitReached,
  findChat,
  markNotified,
  recordInbound,
  recordOutbound,
  reserveNudge,
  startChat,
  stopChat,
  type StartInput,
} from "../src/chats.js";

const T0 = new Date("2026-12-02T12:00:00Z");
const minutes = (n: number) => new Date(T0.getTime() + n * 60_000);

function input(overrides: Partial<StartInput> = {}): StartInput {
  return {
    number: "+525512345678",
    forms: ["+525512345678", "+5215512345678"],
    label: "lab tests",
    mission: "research",
    brief: "Ask whether they offer a full blood panel, the price, and if an appointment is needed.",
    firstMessage: "Hola, buenas tardes. Tengo unas preguntas rápidas sobre estudios de laboratorio.",
    approved: "Owner on WhatsApp, 2026-12-02 11:58: 'yes send it'",
    channel: "whatsapp",
    accountId: "default",
    ...overrides,
  };
}

describe("startChat", () => {
  it("opens a chat with the given details", () => {
    const { state, chat } = startChat(emptyState(), input(), DEFAULT_LIMITS, T0);
    expect(chat.status).toBe("open");
    expect(chat.key).toBe("+525512345678");
    expect(state.chats[chat.key]).toEqual(chat);
    expect(chat.messages).toEqual([]);
    expect(chat.helperReplies).toBe(0);
  });

  it("refuses an unknown mission", () => {
    expect(() => startChat(emptyState(), input({ mission: "negotiate" }), DEFAULT_LIMITS, T0)).toThrow(/mission/i);
  });

  it("refuses an approval quote shorter than 15 characters", () => {
    expect(() => startChat(emptyState(), input({ approved: "yes" }), DEFAULT_LIMITS, T0)).toThrow(/approv/i);
  });

  it("refuses a brief shorter than 40 characters", () => {
    expect(() => startChat(emptyState(), input({ brief: "ask the price" }), DEFAULT_LIMITS, T0)).toThrow(/brief/i);
  });

  it("refuses an empty first message", () => {
    expect(() => startChat(emptyState(), input({ firstMessage: "  " }), DEFAULT_LIMITS, T0)).toThrow(/first message/i);
  });

  it("refuses a second open chat with the same number in any form", () => {
    const { state } = startChat(emptyState(), input(), DEFAULT_LIMITS, T0);
    expect(() => startChat(state, input({ number: "+5215512345678" }), DEFAULT_LIMITS, T0)).toThrow(/already open/i);
  });

  it("allows a new chat with a number whose earlier chat is closed", () => {
    let { state } = startChat(emptyState(), input(), DEFAULT_LIMITS, T0);
    state = stopChat(state, "+525512345678", "done", minutes(5));
    expect(() => startChat(state, input(), DEFAULT_LIMITS, minutes(6))).not.toThrow();
  });

  it("refuses when the open-chat limit is reached", () => {
    let state = emptyState();
    const limits = { ...DEFAULT_LIMITS, maxOpenChats: 2 };
    state = startChat(state, input({ number: "+14165550001", forms: ["+14165550001"] }), limits, T0).state;
    state = startChat(state, input({ number: "+14165550002", forms: ["+14165550002"] }), limits, T0).state;
    expect(() =>
      startChat(state, input({ number: "+14165550003", forms: ["+14165550003"] }), limits, T0),
    ).toThrow(/open chats/i);
  });

  it("does not change the input state", () => {
    const state = emptyState();
    startChat(state, input(), DEFAULT_LIMITS, T0);
    expect(state).toEqual(emptyState());
  });
});

describe("messages", () => {
  it("records their messages and the helper's replies, matching any number form", () => {
    let { state } = startChat(emptyState(), input(), DEFAULT_LIMITS, T0);
    state = recordOutbound(state, "+525512345678", "Hola...", minutes(1), { first: true });
    state = recordInbound(state, "+5215512345678", "Sí, cuesta 900 pesos.", minutes(3));
    state = recordOutbound(state, "+5215512345678", "Gracias. ¿Necesito cita?", minutes(4));
    const chat = findChat(state, "+525512345678")!;
    expect(chat.messages.map((m) => m.from)).toEqual(["envoy", "them", "envoy"]);
    expect(chat.helperReplies).toBe(1);
    expect(chat.firstSentAt).toBe(minutes(1).toISOString());
  });

  it("ignores messages for numbers without an open chat", () => {
    const state = recordInbound(emptyState(), "+14165550123", "hi", T0);
    expect(state).toEqual(emptyState());
  });

  it("ignores messages for a closed chat", () => {
    let { state } = startChat(emptyState(), input(), DEFAULT_LIMITS, T0);
    state = stopChat(state, "+525512345678", "done", minutes(1));
    state = recordInbound(state, "+525512345678", "late reply", minutes(2));
    expect(findChat(state, "+525512345678", { includeClosed: true })!.messages).toEqual([]);
  });
});

describe("dueActions", () => {
  function sent() {
    let { state } = startChat(emptyState(), input(), DEFAULT_LIMITS, T0);
    return recordOutbound(state, "+525512345678", "Hola...", T0, { first: true });
  }

  it("asks for nothing while waiting for a first reply", () => {
    expect(dueActions(sent(), DEFAULT_LIMITS, minutes(60))).toEqual([]);
  });

  it("closes a chat with no reply after the no-reply limit", () => {
    expect(dueActions(sent(), DEFAULT_LIMITS, minutes(72 * 60 + 1))).toEqual([
      { kind: "close", key: "+525512345678", reason: "no-reply" },
    ]);
  });

  it("wakes the main agent once they replied and the chat went quiet", () => {
    const state = recordInbound(sent(), "+525512345678", "Sí", minutes(1));
    expect(dueActions(state, DEFAULT_LIMITS, minutes(10))).toEqual([]);
    expect(dueActions(state, DEFAULT_LIMITS, minutes(22))).toEqual([{ kind: "notify-quiet", key: "+525512345678" }]);
  });

  it("does not wake again until there is a new message", () => {
    let state = recordInbound(sent(), "+525512345678", "Sí", minutes(1));
    state = markNotified(state, "+525512345678", minutes(22));
    expect(dueActions(state, DEFAULT_LIMITS, minutes(60))).toEqual([]);
    state = recordInbound(state, "+525512345678", "Otra cosa", minutes(61));
    expect(dueActions(state, DEFAULT_LIMITS, minutes(82))).toEqual([{ kind: "notify-quiet", key: "+525512345678" }]);
  });

  it("closes the chat when the helper reaches the reply cap exactly (ClawScan MCP05: off by one)", () => {
    let state = recordInbound(sent(), "+525512345678", "Sí", minutes(1));
    const limits = { ...DEFAULT_LIMITS, maxHelperReplies: 2 };
    state = recordOutbound(state, "+525512345678", "a", minutes(2));
    expect(dueActions(state, limits, minutes(2))).toEqual([]);
    state = recordOutbound(state, "+525512345678", "b", minutes(3));
    expect(dueActions(state, limits, minutes(3))).toEqual([{ kind: "close", key: "+525512345678", reason: "reply-cap" }]);
  });

  it("ignores closed chats", () => {
    const state = stopChat(sent(), "+525512345678", "done", minutes(1));
    expect(dueActions(state, DEFAULT_LIMITS, minutes(72 * 60 + 10))).toEqual([]);
  });
});

describe("stopChat", () => {
  it("closes the chat and keeps the transcript", () => {
    let { state } = startChat(emptyState(), input(), DEFAULT_LIMITS, T0);
    state = recordInbound(state, "+525512345678", "Sí", minutes(1));
    state = stopChat(state, "+5215512345678", "owner", minutes(2));
    const chat = findChat(state, "+525512345678", { includeClosed: true })!;
    expect(chat.status).toBe("closed");
    expect(chat.closedReason).toBe("owner");
    expect(chat.messages).toHaveLength(1);
    expect(findChat(state, "+525512345678")).toBeUndefined();
  });
});

describe("bounded transcripts (ClawScan MCP05)", () => {
  function sentChat(limits = DEFAULT_LIMITS) {
    const { state } = startChat(emptyState(), input(), limits, T0);
    return recordOutbound(state, "+525512345678", "Hola...", T0, { first: true }, limits);
  }

  it("cuts a stored message to the size limit", () => {
    const limits = { ...DEFAULT_LIMITS, maxMessageChars: 10 };
    const state = recordInbound(sentChat(limits), "+525512345678", "x".repeat(50), minutes(1), limits);
    const text = findChat(state, "+525512345678")!.messages.at(-1)!.text;
    expect(text.startsWith("xxxxxxxxxx")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(10 + 40);
    expect(text).toMatch(/cut/);
  });

  it("stops storing messages once a chat reaches the message cap, and asks for a close", () => {
    const limits = { ...DEFAULT_LIMITS, maxMessagesPerChat: 5 };
    let state = sentChat(limits);
    for (let i = 0; i < 10; i++) state = recordInbound(state, "+525512345678", `m${i}`, minutes(1 + i), limits);
    expect(findChat(state, "+525512345678")!.messages).toHaveLength(5);
    expect(dueActions(state, limits, minutes(12))).toEqual([{ kind: "close", key: "+525512345678", reason: "message-cap" }]);
  });

  it("closes a chat that went quiet for the idle limit even after they replied", () => {
    let state = recordInbound(sentChat(), "+525512345678", "Sí", minutes(1));
    state = markNotified(state, "+525512345678", minutes(22));
    expect(dueActions(state, DEFAULT_LIMITS, minutes(60))).toEqual([]);
    expect(dueActions(state, DEFAULT_LIMITS, minutes(1 + 72 * 60 + 1))).toEqual([
      { kind: "close", key: "+525512345678", reason: "idle" },
    ]);
  });

  it("closes a chat at its maximum age, however active it is", () => {
    let state = sentChat();
    const day = 24 * 60;
    for (let d = 1; d <= 15; d++) state = recordInbound(state, "+525512345678", `day ${d}`, minutes(d * day - 5));
    expect(dueActions(state, DEFAULT_LIMITS, minutes(14 * day + 1))).toContainEqual({
      kind: "close",
      key: "+525512345678",
      reason: "max-age",
    });
  });

  it("keeps only the newest closed chats", () => {
    let state = emptyState();
    const limits = { ...DEFAULT_LIMITS, maxClosedChats: 3 };
    for (let i = 0; i < 6; i++) {
      const n = `+1416555010${i}`;
      state = startChat(state, input({ number: n, forms: [n] }), limits, minutes(i * 10)).state;
      state = stopChat(state, n, "done", minutes(i * 10 + 1), limits);
    }
    const closed = [...Object.values(state.chats).filter((c) => c.status === "closed"), ...state.closed];
    expect(closed.map((c) => c.number).sort()).toEqual(["+14165550103", "+14165550104", "+14165550105"]);
  });
});

describe("limitReached", () => {
  it("names the limit an open chat has reached, or nothing", () => {
    const limits = { ...DEFAULT_LIMITS, maxHelperReplies: 1, maxMessagesPerChat: 3 };
    let { state } = startChat(emptyState(), input(), limits, T0);
    state = recordOutbound(state, "+525512345678", "Hola", T0, { first: true }, limits);
    const chat = () => findChat(state, "+525512345678")!;
    expect(limitReached(chat(), limits, minutes(1))).toBeUndefined();
    state = recordOutbound(state, "+525512345678", "a", minutes(1), {}, limits);
    expect(limitReached(chat(), limits, minutes(1))).toBe("reply-cap");
    expect(limitReached(chat(), { ...limits, maxHelperReplies: 9 }, minutes(15 * 24 * 60))).toBe("max-age");
    state = recordInbound(state, "+525512345678", "x", minutes(2), limits);
    expect(limitReached(chat(), { ...limits, maxHelperReplies: 9 }, minutes(2))).toBe("message-cap");
  });
});

describe("nudges", () => {
  const NUM = "+525512345678";
  const hours = (n: number) => minutes(n * 60);
  const nudge = { number: NUM, text: "Hola de nuevo, ¿pudo ver mi pregunta?", approved: "Owner on WhatsApp, 2026-12-02 17:00: 'yes send the follow-up'" };
  function sent() {
    const { state } = startChat(emptyState(), input(), DEFAULT_LIMITS, T0);
    return recordOutbound(state, NUM, "Hola...", T0, { first: true });
  }

  it("allows a nudge after the gap when they have not replied", () => {
    expect(checkNudge(sent(), nudge, DEFAULT_LIMITS, hours(4)).key).toBe(NUM);
  });

  it("refuses a short approval quote", () => {
    expect(() => checkNudge(sent(), { ...nudge, approved: "yes" }, DEFAULT_LIMITS, hours(5))).toThrow(/approval/i);
  });

  it("refuses an empty message", () => {
    expect(() => checkNudge(sent(), { ...nudge, text: "  " }, DEFAULT_LIMITS, hours(5))).toThrow(/empty/i);
  });

  it("refuses when there is no open chat for the number", () => {
    expect(() => checkNudge(sent(), { ...nudge, number: "+14165550009" }, DEFAULT_LIMITS, hours(5))).toThrow(/no open envoy chat/i);
    const closed = stopChat(sent(), NUM, "done", hours(1));
    expect(() => checkNudge(closed, nudge, DEFAULT_LIMITS, hours(5))).toThrow(/no open envoy chat/i);
  });

  it("refuses when they already sent any message", () => {
    const state = recordInbound(sent(), NUM, "Sí", hours(1));
    expect(() => checkNudge(state, nudge, DEFAULT_LIMITS, hours(5))).toThrow(/already replied/i);
  });

  it("refuses a second nudge at the default limit of one", () => {
    const state = reserveNudge(sent(), nudge, DEFAULT_LIMITS, hours(5));
    expect(() => checkNudge(state, nudge, DEFAULT_LIMITS, hours(20))).toThrow(/limit/i);
  });

  it("refuses every nudge when maxNudges is 0", () => {
    expect(() => checkNudge(sent(), nudge, { ...DEFAULT_LIMITS, maxNudges: 0 }, hours(5))).toThrow(/turned off/i);
  });

  it("refuses a nudge too soon after the first message, and says how long to wait", () => {
    expect(() => checkNudge(sent(), nudge, DEFAULT_LIMITS, hours(3))).toThrow(/too soon.*60 minutes/i);
  });

  it("measures the gap from the last nudge when more than one is allowed", () => {
    const limits = { ...DEFAULT_LIMITS, maxNudges: 2 };
    const state = reserveNudge(sent(), nudge, limits, hours(5));
    expect(() => checkNudge(state, nudge, limits, hours(8))).toThrow(/too soon/i);
    expect(checkNudge(state, nudge, limits, hours(9)).key).toBe(NUM);
  });

  it("refuses when the first message was never sent", () => {
    const { state } = startChat(emptyState(), input(), DEFAULT_LIMITS, T0);
    expect(() => checkNudge(state, nudge, DEFAULT_LIMITS, hours(5))).toThrow(/not sent/i);
  });

  it("refuses after the no-reply window, when the chat is about to close", () => {
    expect(() => checkNudge(sent(), nudge, DEFAULT_LIMITS, hours(73))).toThrow(/closing/i);
  });

  it("saves the nudge unsent, marks it sent on record, and does not count it as an envoy reply", () => {
    let state = reserveNudge(sent(), nudge, DEFAULT_LIMITS, hours(5));
    expect(findChat(state, NUM)!.nudges).toEqual([{ at: hours(5).toISOString(), text: nudge.text, approved: nudge.approved, sent: false }]);
    state = recordOutbound(state, NUM, nudge.text, hours(5), { nudgeAt: hours(5).toISOString() });
    const chat = findChat(state, NUM)!;
    expect(chat.nudges![0]!.sent).toBe(true);
    expect(chat.helperReplies).toBe(0);
    expect(chat.messages.map((m) => m.text)).toEqual(["Hola...", nudge.text]);
  });

  it("drops an unsent nudge so the owner can try again", () => {
    let state = reserveNudge(sent(), nudge, DEFAULT_LIMITS, hours(5));
    state = dropNudge(state, NUM, hours(5).toISOString());
    expect(findChat(state, NUM)!.nudges).toEqual([]);
    expect(checkNudge(state, nudge, DEFAULT_LIMITS, hours(6)).key).toBe(NUM);
  });

  it("does not restart the no-reply window: the chat still closes 72 hours after the first message", () => {
    let state = reserveNudge(sent(), nudge, DEFAULT_LIMITS, hours(70));
    state = recordOutbound(state, NUM, nudge.text, hours(70), { nudgeAt: hours(70).toISOString() });
    expect(dueActions(state, DEFAULT_LIMITS, hours(71))).toEqual([]);
    expect(dueActions(state, DEFAULT_LIMITS, minutes(72 * 60 + 1))).toEqual([{ kind: "close", key: NUM, reason: "no-reply" }]);
  });
});
