import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Pi exports dist/index.js as its main entry point, not package.json.
export const piPackageDir = process.env.PI_PACKAGE_DIR
  ?? dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
