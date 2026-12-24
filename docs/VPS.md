# Linux VPS service

The Node.js agent can run continuously as a dedicated Linux service. Windows wallet import and DPAPI password files remain Windows-specific; never copy a DPAPI password file to Linux and expect it to unlock there.

## Deployment layout

- Application: `/opt/flop-agent/app`
- Dedicated Node.js 24 runtime: `/opt/flop-agent/runtime/bin/node`
- Service account: `flop-agent` with no interactive login shell
- Unit: `deploy/flop-agent.service`, installed as `flop-agent.service`
- Encrypted Polkadot keystore: `/opt/flop-agent/app/.local/vault/wallet.json`
- Encrypted systemd credential: `/etc/credstore.encrypted/flop-agent-wallet-password`
- Pinned routing configuration: `/opt/flop-agent/app/.local/config-did-target.json`

The service starts `scripts/run-service.mjs`. The launcher reads the password from the systemd credential directory and sends it to the existing CLI through standard input. The password is not passed in process arguments or environment variables. Provision the credential over an authenticated encrypted connection with `systemd-creds encrypt --with-key=host --name=wallet-password`; its input must come from a secure input stream. The credential is tied to the VPS host and is not a portable wallet backup.

Install Node.js separately from other applications and verify its published SHA256 checksum. Install dependencies using the committed pnpm lockfile. Run the runtime tests before starting the service. `tests/public-files.test.mjs` audits Git ignore rules and belongs in the source checkout; a deployment archive intentionally has no Git metadata.

## Move an existing wallet

1. Verify that the encrypted keystore opens as the expected public address on the VPS without sending a transaction.
2. Stop the local agent gracefully and verify that its process and lock have exited.
3. Transfer `.local/runs`, `.local/faucet-state.json`, the selected configuration and the pinned miner directory over authenticated SSH. Preserve nonce, pending-claim and uncertain-payment records. Do not copy `process.lock`, stop flags or Windows DPAPI files.
4. Give the service account ownership of its `.local` state, with directories `0700` and files `0600`. Keep the encrypted systemd credential root-owned with mode `0600`.
5. Verify the payer address and the single pinned miner before enabling the service.
6. Run `systemctl enable --now flop-agent.service` and inspect the journal and runner lock.

The Windows starter refuses a local run while `.local/vps-migration.json` marks the wallet active on the VPS. For a deliberate move back, stop and verify the VPS service first, restore its latest state, and only then mark the local migration inactive.

A move does not prove faucet eligibility or a paid inference. Preserve the last server-provided retry time rather than resetting claim history during deployment. A pinned one-entry directory has no fallback to another miner.

## Operations

Run these commands on the VPS with administrator permissions:

```sh
systemctl status flop-agent.service --no-pager
journalctl -u flop-agent.service -n 30 --no-pager
journalctl -u flop-agent.service -f
systemctl stop flop-agent.service
systemctl start flop-agent.service
```

The service automatically starts after reboot and restarts after an unexpected process failure. Stop it normally before copying state or updating the application. An uncertain submitted payment remains recorded and is not automatically resubmitted after restart.
## Optional starter routing

A pinned-worker deployment may opt into `bootstrap.enabled`. While the wallet holds its starter grant, a separate `bootstrap.directoryFile` is priced and verified against current signed offers and the chain floor. `minimumEscrowRaw` sets the starter payment floor and `maximumMinimumRaw` rejects more expensive offers before funding. The normal 110% multiplier still applies, and transaction fees must also fit the wallet balance.

After one bootstrap payment has exact finalized settlement, the runner waits for faucet refill rather than spending the remainder on another starter. Once `preferredBalanceRaw` is available, it restores the original pinned directory. An uncertain submitted bootstrap payment blocks further bootstrap spending; it is never counted as paid or automatically resubmitted. Bootstrap history is bound to the payer address and survives restarts. Faucet cooldown and spend rules still apply.

If the starter escrow fits but the opening fee does not, the runner records `WAITING_FEES` and rechecks pricing without signing or requesting refill before the first paid job. The starter grant is not guaranteed to cover escrow plus current chain fees.

Runtime compatibility: the deployed SDK is pinned to 0.19.0 and admits Testnet runtime 1014058 (1014048 remains unsupported). After network upgrades, check the official SDK release and run the protocol suite before replacing the dependency; never bypass the runtime check. An expired zero-output starter stays UNKNOWN until an exact finalized timeout refund is verified. A refund releases the local bootstrap hold but does not count as settled inference for faucet refill.


### Continuous operation

`continuous.enabled` runs faucet eligibility and payment reconciliation as separate asynchronous lanes inside the one locked wallet process. A slow payment lookup cannot pause faucet checks. A submitted uncertain job keeps its durable receipt, claim and journal; its miner is temporarily excluded rather than replaying that job or blocking unrelated new tasks. Closed-channel reconciliation locates the first closed block, then checks the exact finalized terminal event and matching signed claim.

The configured directory nominates miners; signed terms, current capacity and endpoint proof are checked before payment. Continuous mode uses the exact inspected signed offer and does not fall back to force-open. The runner selects the lowest verified escrow it can afford. Set continuous.reserveRaw to "0" for no additional application reserve; chain fees and the chain existential deposit still apply. There is no faucet-based purchase pacing or extra pause between completed jobs, and old saved purchase timestamps are ignored. Faucet checks remain independent and respect server eligibility responses. An unclosed session past its on-chain channel deadline is retained for reconciliation and no longer holds the main purchase loop. Failed funding, RPC outages and unavailable miners remain visible in the journal.

Do not start another faucet process with the same state file: the two independent lanes share one `AutoFaucet` queue and one unlocked wallet. Neither reconciliation nor an uncertain job may sign a replacement inference payment.

Cooperative close follows the SDK retirement policy: an explicit HTTP 503, or a 409 stating that retirement changed or is already in progress, permits redelivery of the identical signed claim. Each retry waits five seconds and rechecks the finalized channel; it stops when the channel closes, expires or the ten-minute retirement retry window ends. A changed claim, other HTTP refusal or ambiguous network failure does not authorize redelivery. This path signs no new wallet transaction and keeps the original session alive independently of new purchases. Only exact finalized settlement events mark payment complete.

Signed offers must remain unexpired for the 64-block mortal inclusion window. Discovery, the final task check and the signing adapter reject shorter-lived offers before broadcasting. This avoids paying an inclusion fee for an offer that was valid at selection but expires in the pool. The same transaction is never refreshed or replayed.

### RPC stability

Continuous mode uses one HTTP API with `https://flop-testnet-rpc.publicnode.com` and the official `https://testnet.flop.network/` as verified read endpoints. Every endpoint must return the pinned Testnet genesis before use. Rate-limited endpoints receive a cooldown; only read calls may fail over. Session signing still checks runtime compatibility, current finalized timestamp, identity and nonce.

New signed extrinsics are submitted once through the genesis-verified official Testnet RPC. PublicNode remains the first read endpoint. An explicit pool rejection is recorded immediately and the runner reselects a miner. Accepted hashes are recorded before finality polling. Capped inference openings choose the 75th percentile priority tip from comparable signed openings in the latest four finalized blocks. The quote limits that tip to the remaining total budget after escrow and network fees. Both pricing and signing add the exact quoted tip explicitly before checking the cost limit. If those blocks contain no comparable openings, the fallback is 0.000001 FLOP. The result is found by transaction hash in finalized blocks, without relying on WebSocket subscription delivery. A lost submission response does not authorize a second submission. The full mortal window must pass before a transaction absent from finalized history is reported as expired. RPC fixes do not make a miner accept or settle a session; those states remain separate.
