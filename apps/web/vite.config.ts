import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const page = (name: string): string => fileURLToPath(new URL(name, import.meta.url));
/** The game server on this computer. Its ALLOWED_ORIGINS has to name this dev server's address. */
const gameServer = process.env.DUSKCHESS_SERVER ?? "http://127.0.0.1:8080";

export default defineConfig({
  // Relative, so the build works at a domain's root and in a folder such as /duskchess/.
  base: "./",
  plugins: [react()],
  server: { proxy: { "/api": gameServer, "/ws": { target: gameServer, ws: true } } },
  build: {
    target: "es2023",
    // `recover.html` is a page of its own, so it opens on any static host without rewrite rules.
    rolldownOptions: { input: { index: page("index.html"), recover: page("recover.html") } },
  },
});
