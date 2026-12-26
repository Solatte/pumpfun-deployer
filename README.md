# pumpfun-deployer

Authenticated API for uploading token metadata to Pinata and creating a Pump.fun token. Token creation, individual buys, and scheduled sells are built locally with the official Pump SDK.

## Setup

```sh
npm install
cp .env.example .env
npm run dev
```

The API binds to `127.0.0.1` by default. Set `BIND_ADDRESS` only when the server must listen on another interface; for public HTTPS access, proxy to its local port through Nginx.

Set `WALLET_ENCRYPTION_KEY` to 64 random hexadecimal characters (`openssl rand -hex 32`) and keep a secure backup. A lost key makes encrypted wallets unrecoverable. The fresh `data/deployer.sqlite` is used for configuration and logs; the previous `data/idempotency.sqlite` is left untouched.

`PUMP_BUNDLE_ALT` is optional and applies to locally built version-0 create-only transactions in single mode. Version-1 Jito transactions do not use address lookup tables; their account addresses are encoded directly in the transaction.

Set `WALLET_SEED_PHRASE` in `.env` to a backed-up BIP-39 recovery phrase. Wallet keys are derived locally and deterministically with the Solana path `m/44'/501'/{index}'/0'`; the phrase is not written to the database or logs. Never commit or share `.env`.

Generate wallet positions before deploying. Wallet 1 creates the token. Wallet positions cannot be removed or reordered; strategies are configured by position.

```sh
npm run config -- wallet generate 10
npm run config -- wallet list
npm run config -- wallet set-amount 1 0.25
npm run config -- wallet set-buy-delay 1 30
npm run config -- wallet set-buy-delay 2 60
npm run config -- wallet set-sell 1 60 4
npm run config -- wallet set-sell-hold 1 300
npm run config -- wallet clear-sell 1
npm run config -- mode bundle
npm run config -- tip 0.0001
npm run config -- wallet set-compute-limit 1 600000
npm run config -- wallet set-compute-price 1 5000
npm run config -- wallet set-compute-limit 2 450000
npm run config -- wallet set-compute-price 2 10000
npm run config -- show
```

Single mode uses wallet 1. Creation and an immediate buy are built locally with `@pump-fun/pump-sdk` as one signed version-1 transaction, simulated and submitted through Jito. If wallet 1 does not buy immediately, creation uses standard RPC without a buy. Bundle mode requires at least two positive buy amounts. It builds the token creation and up to four immediate buys locally with the same SDK, then sends them in one Jito bundle as signed version-1 transactions encoded in base64. When wallet 1 buys immediately, its buy instructions and token creation share the first transaction; additional buyers each use a separate transaction. The configured Jito tip is a System Program transfer in the first transaction. Set each buyer's compute limit and price with `wallet set-compute-limit <position> <units>` and `wallet set-compute-price <position> <micro-lamports-per-unit>`; `0` omits that manual setting. Wallet 1's values apply to its combined creation and immediate-buy transaction only when it buys. Each other bundle buyer uses its own values. Queued buys add nonzero values as Compute Budget instructions. Version-1 transactions encode the limit and total priority fee in message configuration, since they do not support Compute Budget instructions; when a wallet's limit is `0`, the bundle retains its required 700,000-unit creator-buy or 400,000-unit other-transaction limit. The price is converted to a total fee using that transaction's limit and rounded up to lamports. A zero price adds no priority fee. The loaded-account data limit remains configured for bundles. Version-1 transactions support up to 4,096 serialized bytes; bundle transactions exceeding that limit are rejected before submission. Bundles use at most four transactions: creation with the immediate creator buy plus up to three additional buys, or creation plus up to three additional buys when wallet 1 does not buy immediately. The first three eligible additional buyers get bundle slots. You can configure more wallets; additional buyers use separate queued transactions. Any wallet set to `0` remains configured but skips its buy. Use `mode single` to switch back.

`wallet set-buy-delay <position> <seconds>` sets a per-wallet delay from the token creation transaction's confirmed block time. In bundle mode, wallet order determines priority for the three additional bundle slots: wallets with amount `0` or a positive delay do not take a slot. If wallet 1 does not buy immediately, the bundle has at most three buyers. Remaining zero-delay buyers enter the existing buy queue with delay `0` and send separately through Helius Sender after creation confirms; they are not part of the creation slot. Positive-delay wallets keep their configured delay. If every buyer has a positive delay, creation uses standard RPC with no Jito bundle. In single mode, wallet 1 buys in the creation transaction when its delay is `0`, or separately when positive; other wallets are ignored. A confirmed deploy job covers the creation bundle or transaction, while queued buys may still be pending. `buyAmountSol: 0` means wallet 1 did not buy in that creation path, even if it has a queued delayed buy. Buy amounts and delays are captured when the queued launch starts. Removing a wallet cancels its pending buy, but an already submitted signature is still inspected.

Buy jobs survive restarts in SQLite. The worker stores each signed transaction before broadcasting it, checks its signature on-chain, and never builds another transaction while that signature remains unresolved. A confirmed buy creates that wallet's sell job. If the blockhash expires and RPC has no status for the signature, the job becomes `expired` for manual reconciliation; it is never bought again automatically. Buy and sell workers check one job per polling cycle and back off after RPC rate limits.

Individual buys and sells use Helius Sender's SWQOS-only endpoint. `RPC_URL` must contain a mainnet Helius `api-key`; the service uses it for the configurable `HELIUS_SENDER_URL`. The `tip` setting is paid per individual trade to a Helius Sender tip account, and per Jito bundle on the bundle path, including a single immediate creator buy. It defaults to `0.0001` SOL. `PRIORITY_FEE` (`0.0005` SOL by default) remains the standard sell fee. Buy transactions use each wallet's compute settings, including queued buys whose settings are captured when the launch starts. Set a nonzero compute price for a queued buy, because Helius Sender requires a compute price instruction. Pump.fun protocol fees, any same-block fee, network fees, and routing tips still apply. Signed sell bytes are stored before broadcast; while the blockhash is valid, an uncertain send may rebroadcast the same bytes. An expired interval signature is retried only when RPC shows no status and the wallet holds the expected balance; otherwise it needs review. An expired unresolved final sale is retained in the attempt history, and the worker retries from the current wallet balance.

Set `HOLDER_REWARDS=true` to create holder-rewards coins so creator-fee proceeds accrue to token holders; the default `false` routes them to the creator. This is permanent for each coin and applies to both single and bundle creation.

Set `REQUIRE_PUMP_SUFFIX=false` to use a newly generated mint keypair immediately for both single and bundle launches. The default `true` keeps searching for an address ending in `pump`. The suffix search code remains available; change this environment variable and restart the service to switch modes. A mint without the suffix can still be used for the Pump creation flow.

`POST /api/fees/sweep` sweeps and distributes fees for legacy tokens recorded by the deployer; enrolled payout mints are skipped, using wallet 1 as payer and signer. It returns per-token signatures and failures; requests are serialized to prevent concurrent sweeps.

```sh
npm run config -- buys list
npm run config -- buys inspect 1
```

Use `wallet set-sell <position> <duration-seconds> <count>` to enable automatic selling and `wallet set-sell-hold <position> <seconds>` to wait after the buy confirms before the first sale. The hold defaults to `0`. A count of 1–100 and duration of at least one second per sale are required. `wallet set-sell 2 15 1` sells wallet 2's full token balance in one sale 15 seconds after its buy confirms, plus any separate sell hold. With hold `300`, duration `300`, and count `10`, sales target 300, 330, 360, …, 570 seconds after buy confirmation. New multi-sale jobs capture the starting token balance and sell equal raw-token portions in the earlier slots; the last slot sells the current raw balance. Each submitted interval sale confirms before the next is sent. Temporary network or server errors retry the same slot; deterministic build errors or confirmed transaction failures skip that slot. An expired interval signature is archived and retried only when RPC shows no status and the wallet balance still matches the expected unsold amount. Once started, the amounts and times are fixed. Already started jobs retain their original 30% schedule.

The worker builds SDK sales with integer raw-token amounts for both bonding-curve tokens and graduated tokens on PumpSwap. For every final full-balance attempt, it fetches the current balance and simulates the signed transaction. A failed simulation is never broadcast; the worker refreshes the balance and rebuilds after five seconds. A successful simulation is broadcast and confirmed on-chain, followed by another balance check. The worker repeats until the balance is zero. Every broadcast final attempt and signature is retained in SQLite and shown by `npm run config -- sells inspect <job-id>`. If an earlier final signature remains unresolved after its blockhash expires, a new attempt may incur extra fees if the old one appears later.

`wallet clear-sell <position>` disables the rule, cancels unsent scheduled sales, and queues one 100% liquidation for each mint with an active sell job for that wallet. The command prints queued mints and returns before the trades finish. The server checks any already submitted sale before liquidating the same mint. It does not trade unrelated token mints or SOL. Inspect the durable liquidation and its signature with `sells list` and `sells inspect <job-id>`.

```sh
npm run config -- sells list
npm run config -- sells inspect 1
```

## Deploy a token

Bundle workflow: build instructions → simulate the prepared bundle through the configured RPC and report transaction errors and logs → fetch a fresh blockhash and re-sign → verify signatures and transaction size → save the refreshed signatures → submit those exact signed transactions to the Jito block engine in `JITO_URL` → confirm on-chain. A failed or unavailable simulation ends the job as failed before signatures are saved; it is not retried automatically. The bundle path does not call `isBlockhashValid`. Jito accepting `sendBundle` does not guarantee auction selection or landing.

Inspect a deployment's saved progress with `npm run config -- deploy inspect <job-id>`. The event history shows queue state changes and launch milestones with timestamps, including which build or submission step began before a delay. It records mint and signature identifiers but not wallet secrets, signed transaction bytes, or image data. Progress events are available for launches processed after this version starts; older jobs retain their existing status and submission records.

```sh
curl -X POST http://localhost:3000/api/deploy \
  -H 'Authorization: Bearer replace-with-a-long-random-secret' \
  -H 'Idempotency-Key: launch-example-001' \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "Example Token",
    "symbol": "EXAMPLE",
    "description": "An example token",
    "imageBase64": "data:image/png;base64,...",
    "twitter": "https://x.com/example",
    "telegram": "https://t.me/example",
    "website": "https://example.com",
    "showName": true,
    "createdOn": "https://pump.fun",
    "coin_community": "https://coincommunities.org/communities/example"
  }'
```

The request mirrors Pump.fun's create form fields. `description`, `twitter`, `telegram`, `website`, `coin_community`, and `createdOn` are optional; `showName` defaults to `true` and `createdOn` defaults to `https://pump.fun`. Optional fields are included in the uploaded metadata JSON using Pump.fun's field names. The service searches locally until it generates a mint address ending in `pump`; this can make deployment take longer while the worker searches. The image and generated `metadata.json` are uploaded through Pinata's public Files API (`POST https://uploads.pinata.cloud/v3/files`). Buy amounts are configured per wallet in SQLite, not in the request.

Each authenticated and valid deployment request is recorded in the `request_log` table in `data/deployer.sqlite`. The log includes the request fields, idempotency key, request hash, image MIME type, image base64 length, and timestamp. The image base64 content and all authentication or wallet secrets are excluded.

`POST /api/deploy` validates and saves the request, then immediately returns HTTP `202` with `jobId` and `state: "queued"`. The image bytes are kept privately in SQLite until the launch finishes. Poll `GET /api/deploy/<jobId>` with the same Bearer authorization for job status and the confirmed `result`. Sending the same body and `Idempotency-Key` again returns the existing job; a different body with that key returns `409`.

Launches start one at a time in request order. Set `DEPLOY_INTERVAL_SECONDS` in `.env` to space them; its default is `120`. The next launch starts that many seconds after the previous one confirms or becomes inconclusive. Errors before signing go to the back of the deployment queue with a delay, up to five attempts. Delayed buy and sell workers continue independently. Wallet settings are read when each launch starts.

Before sending a Jito bundle, the service stores its mint and signed transaction signatures in `uncertain_submission`, then records the bundle ID when Jito accepts it. A job becomes `confirmed` only after Solana RPC confirms the create and buy transactions and finds the mint account. If confirmation remains unresolved, it becomes `inconclusive`; the worker does not check or resubmit it automatically. Inspect its saved submission manually with `npm run config -- submission <idempotency-key>`.

Inspect an unresolved submission without modifying the database:

```sh
npm run config -- submission <idempotency-key>
```

The Butler Blue V submission from before this fix has no saved mint or signatures. It remains blocked as a legacy unresolved row; obtain its mint or create signature from the token page for manual reconciliation. Do not retry it with a new key.

## Checks

```sh
npm test
npm run lint
npm run build
```

`npm run lint` runs the TypeScript type check. Tests and builds use mocked or locally compiled transactions; they do not submit live token launches or trades.

## Integrated fee payouts

Set `PUMPFOMO_API_KEY` and `PROJECT_VAULT` to enable the payout worker. `PROJECT_VAULT` is a Solana public address. `PAYOUT_CLAIM_INTERVAL_MINUTES` and `PAYOUT_DISBURSE_INTERVAL_MINUTES` default to 60; these intervals are saved when a new mint is enrolled. Wallet 1 pays for and signs Pump fee-sharing setup. Setup replaces Pump's initial 100% wallet 1 share with a 100% share for the per-mint game wallet; Pump finalizes the share list in that update. An unexpected admin or initial share stops setup for review. The one-time share update uses `PRIORITY_FEE` as its transaction priority fee. Claims use Helius Sender with the same priority fee and a `PAYOUT_SENDER_TIP_SOL` tip (default `0.00001` SOL); wallet 1 funds both. The per-mint game-wallet secret is encrypted with `WALLET_ENCRYPTION_KEY` in `data/deployer.sqlite`.

Newly confirmed launches are enrolled automatically. Setup may take several worker cycles while signed transactions confirm; inspect `GET /api/deploy/:jobId` for the separate payout status. Earlier launches are not automatically enrolled. To recover one, call `POST /api/payouts/enroll` with `{ "mint": "..." }`. An active enrollment returns `skipped`; a pending enrollment resumes setup. The mint must be a SOL-paired Pump mint owned by wallet 1. Graduated mints wait until their canonical PumpSwap pool is visible before setup continues.

Authenticated payout endpoints: `GET /api/payouts/queue`, `GET /api/payouts/:mint`, `POST /api/payouts/:mint/pause`, `POST /api/payouts/:mint/resume`, and `GET /api/payouts/:mint/transactions?limit=50&before=<id>`. The transaction list is newest first and includes claim market-cap snapshots, recipients, amounts in lamports, signatures, and retry states. The queue endpoint reports depth, oldest due time, retries, and provider errors. Each mint response includes pending payment states. Claims use the configured payout priority fee. Confirmed failed transfers can be retried with a new recorded attempt; unknown transaction outcomes are held for review rather than replaced with a new payment. A payout waiting on an unknown claim is blocked until that claim is reconciled, then resumes automatically. Payout windows wait for all preceding claim windows. A project transfer below the rent minimum for a new recipient waits until more fees accrue. A payout window whose share cannot fund a new recipient's rent is carried forward. After fixing PumpFomo credentials or credits, call the mint resume endpoint to wake blocked provider jobs.

Only per-mint fees that accrue after the on-chain sharing config is active enter the payout system. Claims use DexScreener's Pump SOL market cap: game wallet 30% below $20,000, 40% from $20,000 through $200,000, and 50% above $200,000. The remaining share goes to `PROJECT_VAULT`. Completed callout windows pay distinct posting wallets equally; empty windows pay `PROJECT_VAULT`. Each payout window is checked against PumpFomo’s paginated per-coin callouts API. If a complete response is unavailable, the window waits for retry.

Payout work uses two workers by default (`PAYOUT_WORKERS`), with one active financial job per mint. Its own Helius RPC calls are paced to `PAYOUT_RPC_RPS=2`; DexScreener calls use `PAYOUT_DEX_RPS=5`; PumpFomo uses `PAYOUT_PUMPFOMO_RPS=1`. These limits are per deployer process and leave capacity for launch and trading traffic on a shared Helius key. HTTP 429 responses honor `Retry-After`; temporary failures retry with backoff. Run one deployer process for this configuration.

At the end of each payout interval the worker reserves the game funds available for that window. A zero amount closes immediately without a PumpFomo request. An incomplete callout read keeps that reservation until the read succeeds. Later claims cannot enlarge an earlier window. If the reserved amount is positive but smaller than the number of distinct eligible wallets in lamports, the amount carries into the next window.
