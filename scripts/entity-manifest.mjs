// Writes public/data/entity-data.json: size and SHA-256 of the full entity data,
// published with the website. The native apps download the full data from the
// site and refuse files that do not match (src-tauri/src/entity.rs).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const files = {};
for (const name of ["entity-index-full.bin", "entity-filter-full.bin"]) {
  const path = `public/data/${name}`;
  if (!existsSync(path)) continue;
  const bytes = readFileSync(path);
  files[name] = { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
}
writeFileSync("public/data/entity-data.json", JSON.stringify({ files }, null, 2) + "\n");
