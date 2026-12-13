import { readFileSync, writeFileSync } from "node:fs";
import { resolveReleaseVersion } from "../clients/official/scripts/release-version.mjs";

const version = resolveReleaseVersion();
// The Host reports the engine this build actually uses, including isolated development candidates.
const manifest = new URL("../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url);
const engine = JSON.parse(readFileSync(manifest, "utf8")).version;
writeFileSync(new URL("../dist/src/dock-release-version.js", import.meta.url),
  `export const DOCK_VERSION = ${JSON.stringify(version)};\nexport const PI_SDK_VERSION = ${JSON.stringify(engine)};\n`);
console.log(`Alu Dock ${version}`);
