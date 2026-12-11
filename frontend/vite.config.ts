import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [react(), nodePolyfills({
    protocolImports: true,
    globals: { Buffer: "build", global: "build", process: "build" },
    overrides: {
      buffer: resolve(__dirname, "node_modules/vite-plugin-node-polyfills/shims/buffer/dist/index.js"),
      global: resolve(__dirname, "node_modules/vite-plugin-node-polyfills/shims/global/dist/index.js"),
      process: resolve(__dirname, "node_modules/vite-plugin-node-polyfills/shims/process/dist/index.js"),
    },
  })],
  resolve: {
    alias: {
      "vite-plugin-node-polyfills/shims/buffer": resolve(__dirname, "node_modules/vite-plugin-node-polyfills/shims/buffer/dist/index.js"),
      "vite-plugin-node-polyfills/shims/global": resolve(__dirname, "node_modules/vite-plugin-node-polyfills/shims/global/dist/index.js"),
      "vite-plugin-node-polyfills/shims/process": resolve(__dirname, "node_modules/vite-plugin-node-polyfills/shims/process/dist/index.js"),
      "@agentvault": resolve(__dirname, "../off-chain/dist"),
    },
  },
  server: {
    host: "0.0.0.0",
    port: 4173,
    fs: {
      allow: [resolve(__dirname, "..")],
    },
  },
});
