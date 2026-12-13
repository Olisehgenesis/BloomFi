import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

const bufferShim = fileURLToPath(new URL("./buffer-shim.js", import.meta.url));

export default defineConfig({
  plugins: [
    react(),
    nodePolyfills({
      include: ["buffer", "process", "events", "util", "stream"],
      globals: { Buffer: true, global: true, process: true },
    }),
  ],
  server: { host: true, port: 5173 },
  resolve: { alias: { buffer: "buffer" } },
  optimizeDeps: {
    include: ["buffer", "@meshsdk/core"],
    esbuildOptions: {
      define: { global: "globalThis" },
      inject: [bufferShim],
    },
  },
});
