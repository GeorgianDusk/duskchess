import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: "./test/global-setup.ts",
    // Every file has its own database schema, so files run side by side. Only the files that start a
    // server use connections, about 12 each, so ten workers stay under PostgreSQL's limit of 100.
    // On shared CI runners, cap workers so CPU-heavy replay tests don't starve real-time WS heartbeats.
    maxWorkers: process.env.CI ? 2 : 10,
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
