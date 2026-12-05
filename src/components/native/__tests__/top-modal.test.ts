// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { topModal } from "../top-modal";

const overlay = (z: string, id: string) => {
  const o = document.createElement("div");
  o.style.zIndex = z;
  o.innerHTML = `<div aria-modal="true" id="${id}"></div>`;
  document.body.append(o);
};

describe("topModal", () => {
  it("picks the highest overlay, then the last in the document", () => {
    expect(topModal()).toBeNull();
    overlay("300", "sheet"); // backend sheet, rendered before Settings
    document.body.insertAdjacentHTML("beforeend", '<div aria-modal="true" id="settings" style="z-index:50"></div>');
    expect(topModal()?.id).toBe("sheet");
    overlay("300", "later");
    expect(topModal()?.id).toBe("later");
  });
});
