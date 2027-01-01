# End-to-end tests

Two browsers play Dusk.Chess against the real game server and a real PostgreSQL. Covers Â§6.2 of
`docs/phase1-architecture.md`, and K1, K2, K6 and K12 of Â§6.3.

```
pnpm test:e2e                      # everything, about 40 s
pnpm test:e2e recovery             # one file
pnpm test:e2e -g "K2"              # one test
```

Needs the PostgreSQL that the game server's own tests use, and Chromium 1254, which Playwright 1.65.0 pins
(`pnpm --filter @duskchess/e2e exec playwright install chromium` if it isn't there).
Only one run at a time: Vite refuses a second build of `apps/web`.

## What is real

| Part | In these tests |
|---|---|
| Web app | Built from the current source for contract `ccâ€¦cc`, into a temporary folder. `apps/web/dist` isn't touched |
| Game server | A process of its own. `src/main.ts` for casual games. `harness/staked-server.ts` for staked ones, which is the same with shorter waits in the settlement worker |
| PostgreSQL | Real, with one throwaway schema per test |
| Contract drivers | Real. They encode and decode every call and every answer |
| Wallet SDK, sign-in, deposit checks, recovery page | Real, in the page |

## What stands in for something

| Part | Stand-in |
|---|---|
| Dusk node and escrow | `harness/node.ts` and `harness/chain.ts`. The rules follow the contract's source, but this is **not** the compiled contract |
| Signer daemon | `harness/referee.ts`, with the rules of Â§2.5 |
| `chain-helper` | `harness/chain-helper.ts`, with the same command line |
| Engine | Says `CLEAR` or `FLAGGED`, as the test asks |
| Dusk Wallet | `harness/wallet.ts`. Signatures are valid curve points that depend on every signed byte, but no BLS |

## Rules

- **Nothing leaves this computer.** The browser resolves no names, the page's requests to the public node are
  answered by the test's node, and the server's process refuses every other connection. Any attempt fails the test.
- Every test also fails on an error in a page, an error in the server's log, a question the test's node doesn't know,
  or a single LUX that appears or vanishes.
- To stop the server at an exact point, hold a database row (`Database.hold`) and kill it while it waits. Don't sleep.
- A hold that a failed test never released is released when its schema is dropped. `tests/harness.spec.ts` checks that,
  and needs no browser.
