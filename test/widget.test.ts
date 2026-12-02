import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../templates/dashboard-widget.html", import.meta.url), "utf8");
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);

describe("dashboard widget page", () => {
  it("has one inline script that parses", () => {
    expect(scripts).toHaveLength(1);
    expect(() => new Script(scripts[0]!)).not.toThrow();
  });

  it("never puts chat text into the page as HTML", () => {
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"]) {
      expect(scripts[0]).not.toContain(banned);
    }
  });

  it("uses only the granted binding and action", () => {
    const reads = [...scripts[0]!.matchAll(/"(envoy\.[a-z.]+)"/g)].map((m) => m[1]);
    expect(new Set(reads)).toEqual(new Set(["envoy.chats.list", "envoy.stop"]));
  });

  it("loads no outside resources", () => {
    expect(html).not.toMatch(/\bsrc="https?:/);
    expect(html).not.toMatch(/fetch\(/);
  });

  it("embeds both characters", () => {
    const images = new Set(html.match(/data:image\/png;base64,[A-Za-z0-9+/=]+/g));
    expect(images.size).toBe(2);
  });
});
