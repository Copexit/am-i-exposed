// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { WeeklyBarsSvg, type WeeklyBarsWeek } from "../WeeklyBars";

const weeks: WeeklyBarsWeek[] = [
  { end: Date.UTC(2026, 11, 10), byOperator: { "a.example": 30, "b.example": 10 } },
  { end: Date.UTC(2026, 11, 17), byOperator: { "a.example": 10, "c.example": 0 } },
];
const series = [
  { id: "a.example", label: "a.example", color: "red" },
  { id: "b.example", label: "b.example", color: "blue" },
  { id: "c.example", label: "c.example", color: "green" },
];
const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

describe("WeeklyBars", () => {
  it("stacks one segment per operator and week, skipping zero and missing values", () => {
    const { container } = render(<WeeklyBarsSvg weeks={weeks} series={series} width={400} height={200} ariaLabel="Mailbox entries" formatDate={fmtDate} locale="en" />);
    const segs = [...container.querySelectorAll("rect[data-op]")];
    expect(segs.map((r) => `${r.getAttribute("data-week")}:${r.getAttribute("data-op")}`)).toEqual([
      `${weeks[0]!.end}:a.example`, `${weeks[0]!.end}:b.example`, `${weeks[1]!.end}:a.example`,
    ]);
    const [a1, b1, a2] = segs.map((r) => ({ y: Number(r.getAttribute("y")), h: Number(r.getAttribute("height")) }));
    // b sits on top of a in the first week; heights are proportional to the values
    expect(b1!.y + b1!.h).toBeCloseTo(a1!.y, 5);
    expect(a1!.h / b1!.h).toBeCloseTo(3, 5);
    expect(a1!.h / a2!.h).toBeCloseTo(3, 5);
    expect(screen.getByRole("img", { name: "Mailbox entries" })).toBeTruthy();
  });

  it("shows a tooltip for the week and operator under the pointer", () => {
    const { container } = render(<WeeklyBarsSvg weeks={weeks} series={series} width={400} height={200} ariaLabel="x" formatDate={fmtDate} locale="en" weekLabel={(d) => `Week to ${d}`} />);
    fireEvent.mouseMove(container.querySelector(`rect[data-op="b.example"]`)!);
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toContain("Week to 2026-12-10");
    expect(tip.textContent).toContain("b.example");
    expect(tip.textContent).toContain("10");
    expect(tip.textContent).toContain("40");
  });

  it("renders nothing without weeks", () => {
    const { container } = render(<WeeklyBarsSvg weeks={[]} series={series} width={400} height={200} ariaLabel="x" formatDate={fmtDate} locale="en" />);
    expect(container.querySelector("rect[data-op]")).toBeNull();
  });
});
