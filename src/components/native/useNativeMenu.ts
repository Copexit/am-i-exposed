"use client";

import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { detectOs } from "@/lib/platform";

export interface MenuActions {
  newScan: () => void;
  settings: () => void;
  about: () => void;
  support: () => void;
  toggleSidebar: () => void;
  back: () => void;
  forward: () => void;
  section: (index: number) => void;
  zoom: (dir: -1 | 0 | 1) => void;
  open: (path: string) => void;
  website: () => void;
  issue: () => void;
  /** Settings, where the offered update, its notes and the button are */
  update: () => void;
}

/**
 * The app's menu bar (macOS: the system menu bar; Windows/Linux: the window's).
 * Rebuilt when the language changes. The Edit menu uses the predefined items:
 * without them Cmd+C / Cmd+V stop working in the macOS webview.
 */
export function useNativeMenu(actions: MenuActions, updateVersion: string | null): void {
  const { t, i18n } = useTranslation();
  // Menu items call the latest actions without rebuilding the menu on every render
  const ref = useRef(actions);
  useEffect(() => {
    ref.current = actions;
  });

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const { Menu, MenuItem, PredefinedMenuItem, Submenu } = await import("@tauri-apps/api/menu");
      const mac = detectOs(navigator.userAgent) === "macos";
      const a = () => ref.current;
      const item = (text: string, action: () => void, accelerator?: string) =>
        MenuItem.new({ text, action, ...(accelerator ? { accelerator } : {}) });
      const sep = () => PredefinedMenuItem.new({ item: "Separator" });
      const L = (key: string, def: string) => t(key, { defaultValue: def });
      // "Update to X.Y.Z" in the app menu (macOS) or File menu, only while an update is offered
      const updateItems = updateVersion
        ? [await item(t("native.updates.button", { version: updateVersion, defaultValue: "Update to {{version}}" }), () => a().update()), await sep()]
        : [];

      const appMenu = mac
        ? [
            await Submenu.new({
              text: "am-i-exposed",
              items: [
                await item(L("native.menu.about", "About am-i.exposed"), () => a().about()),
                await sep(),
                ...updateItems,
                await item(L("native.menu.settings", "Settings..."), () => a().settings(), "CmdOrCtrl+,"),
                await sep(),
                await PredefinedMenuItem.new({ item: "Hide" }),
                await PredefinedMenuItem.new({ item: "HideOthers" }),
                await PredefinedMenuItem.new({ item: "ShowAll" }),
                await sep(),
                await PredefinedMenuItem.new({ item: "Quit" }),
              ],
            }),
          ]
        : [];

      const file = await Submenu.new({
        text: L("native.menu.file", "File"),
        items: [
          await item(L("native.menu.newScan", "New Scan"), () => a().newScan(), "CmdOrCtrl+N"),
          ...(mac
            ? [await sep(), await PredefinedMenuItem.new({ item: "CloseWindow" })]
            : [
                await sep(),
                ...updateItems,
                await item(L("native.menu.settings", "Settings..."), () => a().settings(), "CmdOrCtrl+,"),
                await sep(),
                await PredefinedMenuItem.new({ item: "Quit" }),
              ]),
        ],
      });

      const edit = await Submenu.new({
        text: L("native.menu.edit", "Edit"),
        items: [
          await PredefinedMenuItem.new({ item: "Undo" }),
          await PredefinedMenuItem.new({ item: "Redo" }),
          await sep(),
          await PredefinedMenuItem.new({ item: "Cut" }),
          await PredefinedMenuItem.new({ item: "Copy" }),
          await PredefinedMenuItem.new({ item: "Paste" }),
          await PredefinedMenuItem.new({ item: "SelectAll" }),
        ],
      });

      const view = await Submenu.new({
        text: L("native.menu.view", "View"),
        items: [
          await item(L("native.menu.toggleSidebar", "Toggle Sidebar"), () => a().toggleSidebar(), "CmdOrCtrl+B"),
          await sep(),
          await item(L("native.menu.zoomIn", "Zoom In"), () => a().zoom(1), "CmdOrCtrl+Equal"),
          await item(L("native.menu.zoomOut", "Zoom Out"), () => a().zoom(-1), "CmdOrCtrl+Minus"),
          await item(L("native.menu.actualSize", "Actual Size"), () => a().zoom(0), "CmdOrCtrl+0"),
          await sep(),
          await PredefinedMenuItem.new({ item: "Fullscreen" }),
        ],
      });

      const go = await Submenu.new({
        text: L("native.menu.go", "Go"),
        items: [
          await item(L("native.toolbar.back", "Back"), () => a().back(), mac ? "Cmd+BracketLeft" : "Alt+ArrowLeft"),
          await item(L("native.toolbar.forward", "Forward"), () => a().forward(), mac ? "Cmd+BracketRight" : "Alt+ArrowRight"),
          await sep(),
          // Indexes into NativeShell's SECTIONS, in its order
          await item(L("native.nav.scan", "Scan"), () => a().section(0), "CmdOrCtrl+1"),
          await item(L("connect.menu.label", "Wallets"), () => a().section(1), "CmdOrCtrl+2"),
          await item(L("common.graphExplorer", "Graph"), () => a().section(2), "CmdOrCtrl+3"),
          await item(L("common.observatory", "Observatory"), () => a().section(3), "CmdOrCtrl+4"),
          await item(L("native.nav.learn", "Learn"), () => a().section(4), "CmdOrCtrl+5"),
        ],
      });

      const windowMenu = mac
        ? [
            await Submenu.new({
              text: L("native.menu.window", "Window"),
              items: [await PredefinedMenuItem.new({ item: "Minimize" }), await PredefinedMenuItem.new({ item: "Maximize" })],
            }),
          ]
        : [];

      const help = await Submenu.new({
        text: L("native.menu.help", "Help"),
        items: [
          await item(L("common.guide", "Guide"), () => a().open("/guide/")),
          await item(L("native.menu.faq", "FAQ"), () => a().open("/faq/")),
          await item(L("native.menu.glossary", "Glossary"), () => a().open("/glossary/")),
          await sep(),
          await item(L("native.menu.website", "am-i.exposed Website"), () => a().website()),
          await item(L("native.menu.issue", "Report an Issue"), () => a().issue()),
          await item(L("native.menu.support", "Support the Project..."), () => a().support()),
          ...(mac ? [] : [await sep(), await item(L("native.menu.about", "About am-i.exposed"), () => a().about())]),
        ],
      });

      const menu = await Menu.new({ items: [...appMenu, file, edit, view, go, ...windowMenu, help] });
      if (!cancelled) await menu.setAsAppMenu();
    })().catch(() => {
      /* menu is a convenience: the sidebar and toolbar cover every action */
    });
    return () => {
      cancelled = true;
    };
  }, [t, i18n.language, updateVersion]);
}
