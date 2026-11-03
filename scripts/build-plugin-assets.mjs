import { cp, mkdir } from "node:fs/promises";
await mkdir(".build/plugins", { recursive: true });
await cp("src/plugins/ui", ".build/plugins/ui", { recursive: true });
