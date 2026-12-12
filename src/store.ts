/** Envoy's state file: one JSON file in the plugin's state folder, written atomically. */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { emptyState, type EnvoyState } from "./chats.js";

const FILE = "envoy-state.json";

/**
 * One update queue per state file for the whole process. OpenClaw can load several copies of the plugin in one
 * gateway (OpenClaw 12.8 does), and each copy has its own StateStore. A shared queue keeps their updates in order.
 */
const QUEUES_KEY = Symbol.for("openclaw-envoy.state-queues");
function queues(): Map<string, Promise<unknown>> {
  const g = globalThis as Record<symbol, Map<string, Promise<unknown>> | undefined>;
  return (g[QUEUES_KEY] ??= new Map());
}

export class StateStore {
  /** The file as this store last read or wrote it, to tell when another copy has changed it. */
  private seen: string | undefined;

  constructor(readonly dir: string) {}

  get path(): string {
    return join(this.dir, FILE);
  }

  private async signature(): Promise<string | undefined> {
    try {
      const s = await stat(this.path);
      return `${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch (error: any) {
      if (error?.code === "ENOENT") return undefined;
      throw error;
    }
  }

  async load(): Promise<EnvoyState> {
    const before = await this.signature();
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        this.seen = undefined;
        return emptyState();
      }
      throw error;
    }
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
      if (parsed?.version !== 1 || typeof parsed.chats !== "object") throw new Error("unknown shape");
      parsed.closed ??= [];
    } catch (error) {
      throw new Error(`Envoy state file ${this.path} is broken (${String(error)}). Fix or move it; Envoy will not start from empty.`);
    }
    this.seen = before;
    return parsed as EnvoyState;
  }

  /** Loads the file only when it changed since this store last read or wrote it. */
  async loadIfChanged(): Promise<EnvoyState | undefined> {
    const now = await this.signature();
    if (now === this.seen) return undefined;
    return this.load();
  }

  async save(state: EnvoyState): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const temp = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    await rename(temp, this.path);
    this.seen = await this.signature();
  }

  /** Load, change and save, one update at a time for this file across the process. Returns the saved state. */
  update(change: (state: EnvoyState) => EnvoyState | Promise<EnvoyState>): Promise<EnvoyState> {
    const all = queues();
    const run = (all.get(this.path) ?? Promise.resolve()).then(async () => {
      const next = await change(await this.load());
      await this.save(next);
      return next;
    });
    all.set(this.path, run.catch(() => undefined));
    return run;
  }
}
