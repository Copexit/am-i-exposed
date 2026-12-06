import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";

/**
 * Tauri checks every app command against the capabilities once the app has a
 * manifest (src-tauri/build.rs): a command registered in lib.rs but missing
 * from the manifest or from every capability is rejected at runtime, which no
 * test with mocked IPC can see. The three lists must match.
 */
const TAURI = join(process.cwd(), "src-tauri");

const handler = [...(/generate_handler!\[([\s\S]*?)\]/.exec(readFileSync(join(TAURI, "src/lib.rs"), "utf-8"))?.[1] ?? "").matchAll(/\w+::(\w+)/g)].map((m) => m[1]);
const manifest = [...(/const COMMANDS[^=]*=\s*&\[([\s\S]*?)\];/.exec(readFileSync(join(TAURI, "build.rs"), "utf-8"))?.[1] ?? "").matchAll(/"(\w+)"/g)].map((m) => m[1]);

type Permission = string | { identifier: string };
const capabilities = readdirSync(join(TAURI, "capabilities")).map(
  (f) => JSON.parse(readFileSync(join(TAURI, "capabilities", f), "utf-8")) as { identifier: string; windows: string[]; permissions: Permission[] },
);
const permissions = capabilities.flatMap((c) => c.permissions.map((p) => (typeof p === "string" ? p : p.identifier)));
const granted = permissions.filter((p) => !p.includes(":")).map((p) => p.replace(/^allow-/, "").replace(/-/g, "_"));

describe("Tauri ACL", () => {
  it("every registered command is in the app manifest", () => {
    expect(handler.length).toBeGreaterThan(10);
    expect([...manifest].sort()).toEqual([...handler].sort());
  });

  it("every app command is granted exactly once, and nothing else", () => {
    expect([...granted].sort()).toEqual([...handler].sort());
  });

  it("capabilities are explicit: no plugin default sets, main window only", () => {
    expect(permissions.filter((p) => p.endsWith(":default"))).toEqual([]);
    for (const c of capabilities) expect(c.windows).toEqual(["main"]);
  });

  it("opener can open http(s) URLs only", () => {
    const opener = capabilities.flatMap((c) => c.permissions).find((p) => typeof p !== "string" && p.identifier === "opener:allow-open-url");
    expect(opener).toEqual({ identifier: "opener:allow-open-url", allow: [{ url: "https://*" }, { url: "http://*" }] });
  });
});
