import { describe, it, expect } from "vitest";
import { changelogSection, verifyBlock } from "../release-notes.mjs";

const CL = `# Changelog

## [Unreleased]

- next thing

## [0.44.0] - 2026-12-06

### Added
- Native apps

## [0.43.3] - 2026-11-20

- older
`;

describe("changelogSection", () => {
  it("returns the version's body, tag prefix optional", () => {
    expect(changelogSection(CL, "v0.44.0")).toBe("### Added\n- Native apps");
    expect(changelogSection(CL, "0.43.3")).toBe("- older");
  });
  it("is null for a missing or empty version", () => {
    expect(changelogSection(CL, "v9.9.9")).toBeNull();
    expect(changelogSection("## [1.0.0]\n\n## [0.9.0]\n- x", "1.0.0")).toBeNull();
  });
  it("does not match a longer version with the same prefix", () => {
    expect(changelogSection("## [0.44.10]\n- ten\n", "0.44.1")).toBeNull();
  });
});

describe("verifyBlock", () => {
  it("shows the gpg step only when SHA256SUMS is signed", () => {
    expect(verifyBlock("o/r")).toContain("gpg --verify SHA256SUMS.asc SHA256SUMS");
    const unsigned = verifyBlock("o/r", false);
    expect(unsigned).not.toContain("gpg");
    expect(unsigned).toContain("sha256sum --ignore-missing -c SHA256SUMS");
    expect(unsigned).toContain("not PGP-signed");
  });
});
