import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The e2e Tauri mock grants every command, so a missing permission only shows in the real app
// (0.47.0: right-click menus never opened because menu.popup() was denied).
const desktop = JSON.parse(readFileSync("src-tauri/capabilities/desktop.json", "utf8")) as { permissions: string[] };
const shell = readFileSync("src/components/native/NativeShell.tsx", "utf8");

describe("desktop capabilities", () => {
  it("allow the menu calls NativeShell makes", () => {
    expect(shell).toMatch(/\.popup\(\)/);
    expect(desktop.permissions).toContain("core:menu:allow-popup");
    expect(desktop.permissions).toContain("core:menu:allow-new");
  });
});
