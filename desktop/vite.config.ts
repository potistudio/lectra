import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@serendie/symbols": fileURLToPath(new URL("./src/components/SerendieIcons.tsx", import.meta.url)),
    },
  },
  css: {
    postcss: {
      plugins: [{
        postcssPlugin: "lectra-local-fonts",
        AtRule: {
          import(rule) {
            if (/^["']https:\/\/fonts\.googleapis\.com\//.test(rule.params)) rule.remove();
          },
        },
      }],
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
});
