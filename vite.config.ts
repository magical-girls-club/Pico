import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export const WEB_BUILD_OUTPUT_DIRECTORY = ".build/client";
export default defineConfig({
  plugins: [react()],
  build: { outDir: WEB_BUILD_OUTPUT_DIRECTORY, emptyOutDir: true },
});
