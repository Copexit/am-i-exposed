#!/usr/bin/env node
// Release notes for a tag: that version's CHANGELOG.md section plus how to
// verify the downloads. Fails when the section is missing, so a release
// cannot go out without its changelog entry.
//   node scripts/release-notes.mjs v0.44.0 [CHANGELOG.md] > notes.md
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Body of `## [version]` up to the next `## [` heading, trimmed; null when absent. */
export function changelogSection(changelog, version) {
  const v = version.replace(/^v/, "");
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## [${v}]`));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## ["));
  const body = (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
  return body || null;
}

/** Without the release signing key (secret unset) SHA256SUMS has no .asc: no gpg step is shown. */
export function verifyBlock(repo, signed = true) {
  const gpg = signed
    ? `# Signature of the checksums (Copexit release key: https://github.com/${repo}/blob/main/SIGNING.md)
gpg --verify SHA256SUMS.asc SHA256SUMS
`
    : "";
  const unsigned = signed ? "" : "\n\n`SHA256SUMS` of this release is not PGP-signed: the checksums and the build provenance attestations are the checks.";
  return `## Verify the downloads

\`\`\`sh
${gpg}# Checksums of the files you downloaded
sha256sum --ignore-missing -c SHA256SUMS
# Optional: GitHub build provenance
gh attestation verify <file> --repo ${repo}
\`\`\`

The desktop apps are not code-signed by Apple or Microsoft: see docs/desktop.md for the first-launch steps.${unsigned}`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [tag, file = "CHANGELOG.md"] = process.argv.slice(2);
  if (!tag) {
    console.error("usage: release-notes.mjs <tag> [CHANGELOG.md]");
    process.exit(2);
  }
  const section = changelogSection(readFileSync(file, "utf8"), tag);
  if (!section) {
    console.error(`No "## [${tag.replace(/^v/, "")}]" section in ${file}: add the changelog entry before tagging.`);
    process.exit(1);
  }
  process.stdout.write(`${section}\n\n${verifyBlock(process.env.GITHUB_REPOSITORY ?? "Copexit/am-i-exposed", process.env.SIGNED !== "false")}\n`);
}
