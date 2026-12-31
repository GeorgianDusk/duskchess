import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  globalSetup: "./global-setup.ts",
  // Every test has its own server process, database schema and chain, so they run side by side.
  fullyParallel: true,
  // Six servers with ten database connections each stay well under PostgreSQL's limit of 100.
  workers: 6,
  // A test that needs a second try is a failure here.
  retries: 0,
  forbidOnly: true,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: [["list"]],
  outputDir: "./test-results",
  use: {
    browserName: "chromium",
    actionTimeout: 15_000,
    navigationTimeout: 15_000,
    trace: "retain-on-failure",
    launchOptions: {
      // No name resolves, so the browser can't leave this computer whatever a page asks for.
      args: ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"],
    },
  },
});
