import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import en from "../../../../public/locales/en/common.json";

type Loader = (this: { getOptions(): { prefixes: string[]; late: boolean } }, source: string) => string;
const split = createRequire(import.meta.url)("../split-strings-loader.cjs") as Loader;
const run = (late: boolean) =>
  JSON.parse(split.call({ getOptions: () => ({ prefixes: ["finding.", "remediation."], late }) }, JSON.stringify(en))) as Record<string, string>;

describe("split-strings-loader", () => {
  it("splits the English locale into two disjoint halves that add up to the whole", () => {
    const core = run(false);
    const late = run(true);
    expect(Object.keys(late).every((k) => k.startsWith("finding.") || k.startsWith("remediation."))).toBe(true);
    expect(Object.keys(core).some((k) => k.startsWith("finding."))).toBe(false);
    expect({ ...core, ...late }).toEqual(en);
  });
});
