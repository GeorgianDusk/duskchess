# Reporting a security issue

Dusk.Chess is an independent app built on Dusk. Not an official Dusk product. **Testnet only (`dusk:2`): test-DUSK has no value.**

Use only your own accounts and isolated local infrastructure for testing. Do not load-test the shared testnet or interact with other players' funds or sessions.

## Report privately

For a Dusk.Chess issue, use **Security → Report a vulnerability** in this repository if available. Otherwise, contact George (`GeorgianDusk`) privately. If you have no private channel, ask for one in a public issue without describing the vulnerability. Keep details and fixes private until the maintainer has assessed the impact and coordinated disclosure.

Include the affected component, commit or contract ID, observed and expected behavior, impact and the smallest local example that demonstrates the issue. Redact logs and screenshots. Never send seed phrases, private keys, session cookies, signing tokens, signer journals or database dumps.

## Scope

- **Dusk.Chess** covers the web app, wallet integration, game server, worker, BLS referee, chain helper, escrow contract and drivers, standalone recovery page and deployment configuration in this repository.
- **Upstream Dusk** issues in Dusk Wallet, the SDKs, Forge, Rusk or the node go privately to Dusk engineering first. Stop testing, retain only the necessary redacted evidence and keep details out of this repository, including issues, pull requests and the build log.

## Escrow and recovery

Players sign deposits in Dusk Wallet. The contract binds each match to two public accounts. It has no administrator sweep or upgrade endpoint. Pausing blocks new funding while leaving cancellation, settlement, expiry and claims available.

The server and database are trusted for the history of play. The referee checks funding and signs a result tied to that history. A compromised server or referee can award the prize to the wrong **recorded player**. Neither can designate an unrelated payout account. A deployment with both caps set to zero has no configured limit on exposure.

If the service goes offline, use an independently hosted copy of `recover.html` with the correct pinned driver, a reachable Dusk node and a wallet that can pay the network fee. Verify the network, contract ID and call in the wallet. Before the opponent joins, the creator may cancel. At the applicable join or settlement deadline, anyone may close an unresolved match (`expire`). A claim pays only the recorded beneficiary, even when another account calls `claim_for`. Expiry cannot reverse a settled result.

See the [threat model](docs/phase1-threat-model.md) for operational checks and the [deployment guide](deploy/README.md) for signer recovery.
