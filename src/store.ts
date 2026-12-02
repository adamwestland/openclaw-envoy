/** Envoy's state file: one JSON file in the plugin's state folder, written atomically. */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { emptyState, type EnvoyState } from "./chats.js";

const FILE = "envoy-state.json";

export class StateStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly dir: string) {}

  get path(): string {
    return join(this.dir, FILE);
  }

  async load(): Promise<EnvoyState> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error: any) {
      if (error?.code === "ENOENT") return emptyState();
      throw error;
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.version !== 1 || typeof parsed.chats !== "object") throw new Error("unknown shape");
      parsed.closed ??= [];
      return parsed as EnvoyState;
    } catch (error) {
      throw new Error(`Envoy state file ${this.path} is broken (${String(error)}). Fix or move it; Envoy will not start from empty.`);
    }
  }

  async save(state: EnvoyState): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const temp = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    await rename(temp, this.path);
  }

  /** Load, change and save, one update at a time. Returns the saved state. */
  update(change: (state: EnvoyState) => EnvoyState | Promise<EnvoyState>): Promise<EnvoyState> {
    const run = this.queue.then(async () => {
      const next = await change(await this.load());
      await this.save(next);
      return next;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}
