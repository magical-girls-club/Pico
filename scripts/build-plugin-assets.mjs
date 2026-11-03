import { cp, mkdir } from "node:fs/promises";
await mkdir("dist/plugins", { recursive: true });
await cp("src/plugins/ui", "dist/plugins/ui", { recursive: true });
