import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, emptyState, startChat } from "../src/chats.js";
import { StateStore } from "../src/store.js";

const T0 = new Date("2026-12-02T12:00:00Z");

function dir() {
  return mkdtempSync(join(tmpdir(), "envoy-store-"));
}

describe("StateStore", () => {
  it("returns an empty state when there is no file yet", async () => {
    expect(await new StateStore(dir()).load()).toEqual(emptyState());
  });

  it("saves and loads the state", async () => {
    const store = new StateStore(dir());
    const { state } = startChat(
      emptyState(),
      {
        number: "+14165550123",
        forms: ["+14165550123"],
        label: "test",
        mission: "research",
        brief: "Ask about opening hours and whether parking is available nearby.",
        firstMessage: "Hi!",
        approved: "Owner on WhatsApp, 12:00: 'yes'",
        channel: "whatsapp",
        accountId: "default",
      },
      DEFAULT_LIMITS,
      T0,
    );
    await store.save(state);
    expect(await new StateStore(store.dir).load()).toEqual(state);
  });

  it("leaves no temp files after a save", async () => {
    const store = new StateStore(dir());
    await store.save(emptyState());
    expect(readdirSync(store.dir)).toEqual(["envoy-state.json"]);
  });

  it("refuses to load a broken file instead of starting from empty (which would forget open chats)", async () => {
    const d = dir();
    writeFileSync(join(d, "envoy-state.json"), "{not json");
    await expect(new StateStore(d).load()).rejects.toThrow(/state file/i);
  });

  it("runs updates one at a time so two quick changes do not overwrite each other", async () => {
    const store = new StateStore(dir());
    await Promise.all(
      ["a", "b", "c"].map((label) =>
        store.update((s) => ({ ...s, closed: [...s.closed, { label } as any] })),
      ),
    );
    const saved = JSON.parse(readFileSync(join(store.dir, "envoy-state.json"), "utf8"));
    expect(saved.closed.map((c: any) => c.label).sort()).toEqual(["a", "b", "c"]);
  });
});

describe("two stores on the same folder (two plugin copies)", () => {
  it("do not lose each other's updates when they run at the same time", async () => {
    const d = dir();
    const a = new StateStore(d);
    const b = new StateStore(d);
    await Promise.all(
      ["a1", "b1", "a2", "b2"].map((label) =>
        (label.startsWith("a") ? a : b).update((s) => ({ ...s, closed: [...s.closed, { label } as any] })),
      ),
    );
    const saved = JSON.parse(readFileSync(join(d, "envoy-state.json"), "utf8"));
    expect(saved.closed.map((c: any) => c.label).sort()).toEqual(["a1", "a2", "b1", "b2"]);
  });

  it("loadIfChanged returns the new state only after the file changed", async () => {
    const d = dir();
    const a = new StateStore(d);
    const b = new StateStore(d);
    await a.save(emptyState());
    expect(await b.loadIfChanged()).toBeDefined();
    expect(await b.loadIfChanged()).toBeUndefined();
    await a.update((s) => ({ ...s, closed: [{ label: "x" } as any] }));
    expect((await b.loadIfChanged())?.closed).toHaveLength(1);
  });
});
