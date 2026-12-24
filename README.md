# FLOP Agent for PowerShell

A standalone Windows agent that discovers serving miners, runs test tasks and records verified inference payments on FLOP Testnet. Import your encrypted wallet once, then start it from PowerShell.

[Quick start in Turkish](QUICKSTART.tr.md) · [Linux VPS service](docs/VPS.md) · [Configuration](config.json) · [Official FLOP docs](https://docs.flop.network/docs/agent-integration)

![FLOP Agent workflow: discover, verify, price, run and record](docs/images/workflow.svg)

> Current scope: Windows PowerShell 5.1/7, Node.js 22+, SDK 0.19.0 and a dedicated Linux VPS service. Signed-offer sessions and exact finalized settlement have been verified on Testnet. Miner availability and faucet acceptance remain external dependencies.

## What it does

- Compares verified payment amounts across the configured candidate pool, then checks the cheapest ready endpoints first.
- Checks signed offer terms, registered model identity, endpoint proof and active capacity.
- Pays **110% of the larger of the verified offer minimum and chain force-open minimum**, rounded up in raw units.
- Runs one job at a time with automatic wallet signing.
- Generates random benchmark tasks and saves answers and payment evidence.
- Retains uncertain outcomes without resubmitting the original paid request.

The default policy has **no total-spending cap**. Cooperative settlement spends the **whole escrow**, and chain fees are additional. Escrow is the payment, not a refundable token allowance.

## Step 1 — Check the prerequisites

You need Windows PowerShell 5.1 or PowerShell 7, Node.js 22+, Git, pnpm 11 and a funded FLOP Testnet account with an encrypted Polkadot JSON backup.

~~~powershell
$PSVersionTable.PSVersion
node --version
git --version
pnpm --version
~~~

Install Node.js from [nodejs.org](https://nodejs.org/en/download) if needed. If pnpm is missing, install the version used by this project:

~~~powershell
npm install --global pnpm@11.25.0
~~~

No BLACKBOX process, gateway API key or browser wallet popup is required after wallet import.

## Step 2 — Clone and install

Open PowerShell in the folder where you keep projects:

~~~powershell
git clone https://github.com/khenzarr/flop-agent.git
cd flop-agent
pnpm install --frozen-lockfile
~~~

If you already cloned the repository, use its existing folder.

![Setup sequence: clone, install, import and check](docs/images/setup.svg)

## Step 3 — Try the offline demo

This uses synthetic identities and transactions. It makes **no network calls and no payments**.

~~~powershell
.\Start-Agent.ps1 -Mode demo
~~~

You should see three demo-job results labelled **SIMULATED_NO_NETWORK**. Their COMPLETE status belongs only to the simulation.

![Illustrative terminal showing the offline demo, clearly labelled simulated](docs/images/terminal-demo.svg)

The terminal visual illustrates the recorded offline demo. It is not evidence of a paid Testnet transaction.

## Step 4 — Import your encrypted wallet once

Use a standard **encrypted Polkadot JSON keystore** for the funded Testnet account. A watch-only account cannot sign. Keep your backup outside the repository where possible:

~~~powershell
.\scripts\Import-Wallet.ps1 -KeystorePath "C:\WalletBackups\flop-wallet.json"
~~~

Enter the keystore password at the local hidden prompt. Import validates the wallet before saving it.

The local vault stores the encrypted wallet JSON and a password protected with **Windows current-user DPAPI**. The process unlocks the signing key only in memory. Another Windows user or machine cannot use the DPAPI password file. Keep the original encrypted backup and password.

Never put a seed, private key or password into command arguments, config, screenshots, issues or chat. Wallet exports and the entire .local directory stay outside Git.

### Optional: store a DID key

~~~powershell
.\scripts\Import-Did.ps1 -KeyFile "C:\IdentityBackups\did-key.json"
~~~

This seals the file with DPAPI. **Direct compute transactions do not use the DID**, send it to miners or establish reward attribution. Technocore room integration is not implemented here.

## Step 5 — Check installation and network

~~~powershell
.\Start-Agent.ps1 -Mode doctor
~~~

Doctor reports SDK, wallet-import status and pinned Testnet network identity. With an imported wallet, it also reads the spendable balance. It does not unlock the wallet for signing.

A network error means the RPC could not be verified; it is not evidence that payment was sent.

## Step 6 — Run a live dry run

~~~powershell
.\Start-Agent.ps1 -Mode dry-run -Once
~~~

This compares verified prices, checks the cheapest suitable miner, generates a task and displays escrow. The default round covers up to 100 directory candidates; selection metadata reports the actual pool and quote counts. Model preference breaks equal-price ties. Chain fees are additional; this minimizes the compared escrow, not a guaranteed global network cost. It does **not** sign or open escrow.

For example, a verified minimum of 7.5 test FLOP produces an 8.25 test FLOP escrow. The minimum depends on the selected miner and chain state; this is not a fixed price.

To inspect a candidate without generating a task:

~~~powershell
.\Start-Agent.ps1 -Mode discover
~~~

Discovery can POST an unfunded random challenge to /session/info-proof. That is a proof request, not a paid compute session.

## Automatic balance refill

Automatic faucet refill is enabled in config.json. An empty wallet requests its starter before miner discovery. Later, unsigned preparation identifies the exact escrow plus estimated chain fee required; frozen funds and the account reserve are already excluded. Funding waits are retried directly, without another miner scan. Saved waits are tied to the paying account and resumed after restart.

The agent checks the official faucet identity and live limits, then signs the supported agent claim locally. It persists the nonce and exact signature before transmission. An unknown or pending reply is checked using the same request identity. A saved asynchronous receipt is polled through its status endpoint even while the faucet pauses new grants. New claims resume when the official service reports availability.

On 2 December 2026 the official agent lane reported a 1 test FLOP first grant, 10 FLOP refills, a 10 FLOP rolling-24-hour account cap, a 24-hour cooldown, and a previous-inference-spend requirement. These are service rules, not an application spending cap. Live limits and server Retry-After/next-eligible hints take priority.

Acceptance alone is not a confirmed grant. The engine reads finalized spendable balance again and, when sufficient, reselects fresh miner terms before signing a purchase. If the faucet cannot fund the job yet, the engine pauses without repeatedly scanning miners or creating funding requests. Stop remains available.

An initial human check or a server response requiring operator action is not bypassed. Such responses are surfaced and pause automatic requests for at least the service cooldown. A faucet cannot continuously subsidize purchases faster than its own refill allowance.

| Configuration | Default |
| --- | --- |
| faucet.enabled | true |
| faucet.endpoint | https://faucet.flop.network |
| faucet.minCheckIntervalSeconds | 300 |
| faucet.timeoutMs | 30000 |

The check interval is a minimum backoff; longer server cooldowns are honored. When the official faucet advertises asyncClaims, the agent stores its receipt privately and polls the status route with an Authorization header. Spend-based rollover eligibility is decided by the server, without adding a blanket 24-hour local wait after every finalized claim. Set faucet.enabled to false to disable automatic claims. Dry-run, discover, doctor, status and read-only reconciliation never claim funds. Faucet request state is private under ignored .local/faucet-state.json.

~~~mermaid
flowchart LR
    A[Compare verified prices] --> B{Enough balance?}
    B -->|Yes| C[Run one session]
    B -->|No| D[Check faucet eligibility]
    D --> E[Claim or wait]
    E --> F[Read finalized balance]
    F --> A
~~~

## Step 7 — Run one paid job

After reviewing the dry-run behavior:

~~~powershell
.\Start-Agent.ps1 -Once
~~~

This unlocks the imported wallet and signs automatically. No browser approval popup is expected.

The agent saves private recovery intent and journals each write before submission. If identity, minimum or offer validity changes during preparation, it discards that unsigned preparation rather than silently increasing payment.

### Read the result correctly

| Result | Meaning |
| --- | --- |
| COMPLETE with FINALIZED_EXACT | Inference/payment completed and exact finalized payment evidence was matched. |
| Correct output | The model matched the expected answer/format, independently of payment finality. |
| WAITING_FUNDS | Unsigned preparation needs more balance; queued work remains retryable. |
| RESELECT | Unsigned terms changed; the task remains available for fresh selection. |
| FAILED_NO_SEND | No chain submission or paid miner POST was journaled. |
| UNKNOWN | Submission may have happened. The original request is retained and not automatically replayed. |
| REFUNDED | Read-only reconciliation matched exact finalized refund evidence. |
| UNVERIFIED eligibility | No airdrop allocation or voucher earning has been established. |

A model can give the wrong format while payment still settles. A saved answer alone does not establish finalized payment.

## RPC connectivity

The runner, doctor, discovery and reconciliation commands share a genesis-verified HTTP RPC pool: PublicNode first, with the official Testnet endpoint as a fallback. Temporary read failures and rate limits can switch providers with backoff. Signed transactions are broadcast once; the agent then follows their exact hash in finalized blocks, including when the submission response is lost. An uncertain payment stays recorded for reconciliation.

## Step 8 — Start continuous operation

~~~powershell
.\Start-Agent.ps1
~~~

Keep PowerShell running. The runner serializes wallet submissions and generates reproducible engineering workloads: ledger reconciliation, dependency critical paths, 0/1 resource optimization, incident analysis, inventory auditing and reliability design. Inputs contain synthetic data, and computed result fields have local reference answers. Each task allows up to 700 output tokens for the result and an explanation.

Continuous operation has no faucet-based spending cadence or extra delay between completed jobs. It selects the next affordable offer immediately; faucet eligibility checks run independently. A saved pacing timestamp from an older version no longer pauses purchases.

Continuous discovery compares prices in rotating batches of six by default and uses the cheapest ready, signed offer in the first usable batch. Empty or stale batches fall through to the rest of the configured round. `continuous.quoteBatchSize` controls this tradeoff; set it to the round size to compare the entire round before choosing. Optional analytics refresh in the background, while signatures, expiry, capacity and fresh nonce checks remain mandatory. `continuous.pricingConcurrency` defaults to four.

In continuous mode, purchases use the exact inspected signed offer. The miner has already consented to these terms, so opening does not wait for a separate force acknowledgement. The agent persists the expected channel before signing and refuses a changed offer before broadcasting; it does not fall back to a force-open.

| Setting | Default behavior |
| --- | --- |
| Total spending | No application cap |
| Per-job amount | ceil(max(offer minimum, chain minimum) × 110 / 100) |
| Concurrency | One serial wallet job |
| Delay after a round | None in continuous mode; 15 seconds in standard mode |
| Retry delay when no suitable candidate is ready | 30 seconds |
| Funding wait | Server eligibility / cooldown; at least the configured faucet backoff |
| Miner selection | Lowest verified escrow across the configured pool (up to 100 candidates) |
| Channel request | 1,200 seconds |
| Output assessment | Exact answer/format, separate from settlement |
| Airdrop accounting | Not estimated; eligibility stays UNVERIFIED |

Review [config.json](config.json) for model preferences, delays and exclusions. The funding account itself is excluded as a miner. Add other miners you control to excludedMiners.

### Enable the continuous profile

The continuous profile is opt-in. Save a directory response from the configured endpointDirectory to .local/miner-directory.json, then add this section to config.json:

~~~json
"continuous": {
  "enabled": true,
  "directoryFile": ".local/miner-directory.json",
  "reserveRaw": "0",
  "checkSeconds": 300,
  "channelDurationSeconds": 600,
  "discoveryCandidatesPerRound": 20
}
~~~

The file must use the same data array, model_slug, endpoint and offer identity fields as the normal endpoint directory. Directory rows only nominate miners; prices, signatures, identity and readiness are rechecked. This mode uses signed offers, runs faucet checks independently and ignores old purchase pacing timestamps. Once a verified response and cooperative claim are durably saved and the single close request has started, continuous mode hands payment observation to the background monitor and can select a different miner immediately. The original close delivery remains alive; it is not resent. A response awaiting payment is VERIFIED_PAYMENT_PENDING, never COMPLETE without exact finalized evidence. Fresh claims are checked first; old unresolved records receive increasing read-only backoff. Continuous mode opts out of the SDK fee-multiplier ceiling while still checking the actual opening fee, balance and signed escrow.

### Use your own task queue

Set tasks.queueFile in config.json to a local JSON file such as my-tasks.json:

~~~json
[
  {
    "id": "release-summary-001",
    "prompt": "Summarize these release notes in three concise bullets: ..."
  }
]
~~~

Each unique ID is attempted once, including unknown outcomes. The original paid request is never blindly replayed.

## Step 9 — Monitor or stop

Use another PowerShell window in the same repository folder.

~~~powershell
.\Start-Agent.ps1 -Mode status
~~~

Finish the current job, then stop before another one:

~~~powershell
.\Stop-Agent.ps1
~~~

Stop local waiting when possible:

~~~powershell
.\Stop-Agent.ps1 -Now
~~~

Stop -Now cannot undo a request or refund escrow. Paid interrupted outcomes remain recorded for reconciliation.

## Step 10 — Reconcile an uncertain payment

~~~powershell
.\Start-Agent.ps1 -Mode reconcile
~~~

Reconciliation is **read-only**. It neither unlocks the wallet nor resubmits the original operation. It uses stored intent and claim to find exact finalized settlement or refund evidence.

Paid waits have no application deadline. If a miner or network stops responding, use Stop -Now and inspect/reconcile the record rather than assuming nothing happened.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| Script execution is blocked | Use a process-scoped override for your local script, not a machine-wide policy change. Example: powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Start-Agent.ps1 -Mode demo |
| Node.js/dependencies missing | Install Node.js 22+, then run pnpm install --frozen-lockfile in this folder. |
| WALLET_NOT_IMPORTED | Import an encrypted Polkadot JSON backup with scripts/Import-Wallet.ps1. |
| WALLET_UNLOCK_FAILED | Check backup password/account type. Re-import deliberately with -Replace if needed. |
| DPAPI vault cannot be opened | Use the Windows account that imported it, or import the original backup on the new account. |
| No verified serving miner | Continuous operation waits/retries. Catalog listing alone is not serving readiness. |
| UNKNOWN | Retain the record and run read-only reconciliation. Do not manually resubmit the same job. |
| AGENT_ALREADY_RUNNING | Keep one engine per wallet; inspect the existing process. |
| LOCK_NEEDS_INSPECTION | Inspect process/guard state before repair. Corrupt or abandoned guards are not deleted blindly. |

## Protocol and discovery details

Community FLOPMesh URLs/model slugs are untrusted hints. Official mailbox offers are checked with SDK listDirectSessionOffers for miner signature, model/precision, fee profile, expiry and unused nonce.

A fresh endpoint challenge binds pinned genesis, miner account, signed-offer enclave key and finalized registry identity. Backend name is enclave-signed; registered hash/root/policy/precision stay fixed. The agent checks active capacity and chain minimum, validates public DNS and pins resolved request addresses.

Community URLs are **not miner-signed endpoint advertisements**. The offer-key proof demonstrates enclave-key control at the reached URL.

The official SDK exposes `onPrepared` for force-open sessions. This adapter also journals the exact inspected signed-offer call before signing or broadcasting it. Continuous mode opens the inspected offer contract and checks its signature and nonce again before submission. There is no silent opening-mode fallback. Internal imports are pinned to SDK 0.19.0 and protocol-tested, including Testnet runtime 1014058. Install dependencies from the committed lockfile when updating the agent.

Protocol/transport were derived from the separately tested BLACKBOX integration and copied here. There are no runtime imports from the old checkout.

## Private state and recovery

Ignored .local/runs contains tasks, answers, private recovery session keys, verified claims and write journals. **Never publish raw state or vault files.**

A wallet process lock prevents concurrent engines. Ordinary dead-process locks auto-recover; interrupted work is quarantined without replay. Windows sharing retries replace only the same saved bytes, not business requests.

## Airdrop and voucher scope

Checked 2 December 2026: the official faucet's live rewardGuidance says Agent vouchers apply to settled inference payments from block **448897** onward; earlier payments do not earn vouchers. Holding Testnet FLOP creates no reward. Future Mainnet rewards require separate terms.

Older overview pages still describe an unscored opening and can lag the faucet's campaign guidance. This project does not calculate eligibility or rewards; it retains payment evidence and reports eligibility as UNVERIFIED. Random benchmarks alone do not establish useful independent demand or a future Mainnet allocation.

- [Live faucet limits and reward guidance](https://faucet.flop.network/limits)
- [Official airdrop terms](https://flop.finance/airdrop/)
- [Official Testnet overview](https://flop.finance/testnet/)
- [Named-miner guide](https://docs.flop.network/docs/send-to-specific-miner)
- [SDK 0.15.0 release](https://github.com/flop-labs/network/releases/tag/sdk%2Fv0.14.1)

## Development and validation

~~~powershell
pnpm test
~~~

As of 14 December 2026, all 194 local tests pass. Recovery coverage includes batched payments and refunds, forced-finality windows, shared nonce serialization, and durable handling of uncertain cleanup broadcasts. Coverage includes exact payment evidence, asynchronous faucet receipt persistence across restart, server-directed refill timing, background close delivery, and computed engineering workload results.

The production journal contains exact finalized paid sessions. A verified model response is not itself evidence of finalized payment or future voucher entitlement. Live faucet availability, miner throughput and finality depend on the network.

The 9 December FLOP announcement describes the miner voucher formula as min(escrow, processed G_n times fixed price), with retroactive recalculation. It does not establish an identical Agent voucher coefficient. This runner records verified work and finalized payment rather than predicting Mainnet rewards. Longer workloads or a larger token allowance are not a guarantee of more credited G_n or vouchers.

- [FLOP voucher announcement](https://x.com/flop_labs/status/2130606135707398374)
- [Official agent guide and asynchronous claim protocol](https://flop.network/llms.txt)

Live directory scans rotate through the configured candidate pool. A recent unsigned preparation failure briefly defers that miner while other offers are priced; this routing backoff does not pause the purchase loop or retry a submitted payment.

Continuous sessions hand off after the verified turn and accepted checkpoint. The SDK calibrated block wait, one cooperative close delivery and exact finalized observation continue in the background. No protocol wait is bypassed and a pending answer is never reported as a settled payment.

Faucet busy replies follow the official nonce rule: an edge queue busy response preserves the same signed request, while a definitive unpaid busy refusal releases the nonce after the server retry window. Recent ambiguous funded jobs receive prompt background checks, and exact finalized opening rejections are recorded as FAILED_ON_CHAIN without being treated as paid inference. Qwen workloads use the previously working /no_think production hint while retaining multi-step input datasets and independently checked result fields.

### Automatic channel recovery

Continuous mode runs faucet checks, current-payment observation, historical reconciliation and expired-channel cleanup independently. The cleanup lane uses the same wallet and nonce queue as new purchases. It checks finalized ownership, miner, model and escrow before grouping up to 16 expired channels into one atomic `utility.batchAll` transaction to amortize fees. Expired Open channels use `timeout`, expired PendingAck channels use `expireForceOpen`, and Settling channels use `finalize` only after their on-chain challenge window. A refund is recorded separately from paid inference and does not count as a voucher-producing settlement.

Every recovery broadcast is journaled before submission. An uncertain transaction is observed without rebroadcast until its mortal era has expired and fresh finalized storage still requires cleanup. Server-mandated faucet retry windows and chain challenge windows remain in effect. `continuous.recoveryEnabled: false` disables signed cleanup; observation and faucet checks continue. Miner close delivery failures are stored as bounded public error codes rather than losing the original failure after a background handoff.

Finality verification recognizes matching compute-channel calls nested inside `utility.batch`, `utility.batchAll` and `utility.forceBatch`. Each result still requires its own channel, exact terminal event, transaction index, signer and receipt; a batch or Closed storage value alone is not a successful payment.

Consumed offers are checked at finalized heads before and after endpoint proof. A consumed cheap quote falls through to the next verified quote from the same price comparison, avoiding another complete directory scan and unfunded SDK preparation. The signing-time nonce check still handles the remaining inclusion race.


### Total-cost routing for continuous purchases

Set continuous.purchaseMaxCostRaw to a positive FLOP amount in raw units (10^18 per FLOP) to enable total-cost routing. The agent quotes the opening extrinsic with SDK-encoded call arguments, adds that estimate to escrow, and compares estimated G_n per total FLOP across the configured candidate round, weighting quotes by recent finalized delivery and paid failures. Quotes over the smaller of the configured cap and available funds are dropped, and the fee is checked again before wallet signing. The chain charges the inclusion-time fee. Optional continuous.purchaseReserveRaw reserves funds from new inference purchases while allowing normal refund recovery to use them.

The 106 full-length benchmark templates are available for the regular Qwen3 models. If qwen/qwen3-32b-fp8 is in the model list, the agent also tests an approximately 13 KiB data variant of the same template within the published 16,384-token context. The architecture commitment, miner offer and endpoint proof are checked for this model. The 32B quote competes on expected G_n per combined cost. Refund-only batches are held back if their estimated fee meets or exceeds the refundable escrow.

### Work measurement after runtime 1014057

`G_n` is measured from the registered model architecture and the real prompt and generated token counts. A task's semantic difficulty is not a separate multiplier. Version 4 sends about 28 KiB of dense numeric records per benchmark and requests up to 1,000 output tokens in a single signed turn. The built-in pool has 106 benchmark templates. Six standalone problems are joined by 100 combinations of ten operational domains and ten distinct analyses. Each selection generates fresh synthetic records. The process draws without replacement, shuffles again after all 106 templates, and avoids repeating the previous template at the round boundary. A service restart starts a fresh draw. The agent checks the model architecture against its finalized registry entry and computes a conservative work bound using the pinned SDK. It admits offers that fit within 75% of calibrated channel lifetime and chooses the cheapest eligible signed quote in the first usable batch. Escrow is still the selected minimum plus 10%. The work bound is used for admission. Verified receipts and finalized settlement record actual work.

Agent voucher issuance observed after runtime 1014057 is compute-capped. At block 1497295, a 1.1 FLOP cooperative payment with 95,357 `G_n` minted 0.001907140000000001 Agent units, matching the model price of 20,000,000,000 raw units per `G_n` plus the one-raw-unit turn base. Historical pre-upgrade balances and final Mainnet conversion are separate accounting questions. Read the current channel/model price and exact finalized issuance rather than assuming one voucher per FLOP paid.
