# pumpfun-deployer

Authenticated API for uploading token metadata to Pinata and creating a Pump.fun token through PumpDev.

## Setup

```sh
npm install
cp .env.example .env
npm run dev
```

Set `WALLET_ENCRYPTION_KEY` to 64 random hexadecimal characters (`openssl rand -hex 32`) and keep a secure backup. A lost key makes encrypted wallets unrecoverable. The fresh `data/deployer.sqlite` is used for configuration and logs; the previous `data/idempotency.sqlite` is left untouched.

Configure wallets before deploying. Wallet 1 creates the token. Private keys are entered through a hidden prompt or standard input, never as command arguments.

```sh
npm run config -- wallet add 0.1
npm run config -- wallet add 0.2
npm run config -- wallet list
npm run config -- wallet set-amount 2 0.25
npm run config -- wallet set-buy-delay 1 30
npm run config -- wallet set-buy-delay 2 60
npm run config -- wallet move 2 1
npm run config -- wallet remove 2
npm run config -- wallet set-sell 1 30 50
npm run config -- wallet set-sell 2 0 100
npm run config -- wallet set-sell 1 30 50 90 4
npm run config -- mode bundle
npm run config -- tip 0.03
npm run config -- show
```

Single mode uses wallet 1 through standard RPC; amount `0` creates without a buy. Bundle mode uses Jito with up to four wallets and requires at least two positive buy amounts. Any wallet set to `0` remains configured but skips its buy. Use `mode single` to switch back.

`wallet set-buy-delay <position> <seconds>` sets a per-wallet delay from the token creation transaction's confirmed block time. In bundle mode, every positive-amount wallet with delay `0` buys in the same Jito bundle and slot as token creation, including wallet 1 when configured. Positive-delay wallets are queued as separate RPC transactions after the creation bundle confirms. If every buyer has a positive delay, creation uses standard RPC with no Jito bundle. In single mode, wallet 1 buys in the creation transaction when its delay is `0`, or separately when positive. The deploy response confirms the creation bundle or transaction; delayed buys may still be pending. `buyAmountSol: 0` means wallet 1 did not buy in that creation path, even if it has a queued delayed buy. Buy amounts and delays are captured when the deployment is submitted. Removing a wallet cancels its pending buy, but an already submitted signature is still inspected.

Buy jobs survive restarts in SQLite. The worker stores each signed transaction before broadcasting it, checks its signature on-chain, and never builds another transaction while that signature remains unresolved. A confirmed buy creates that wallet's sell job. If the blockhash expires and RPC has no status for the signature, the job becomes `expired` for manual reconciliation; it is never bought again automatically. Buy and sell workers check one job per polling cycle and back off after RPC rate limits.

```sh
npm run config -- buys list
npm run config -- buys inspect 1
```

The sell rule uses `<hold-seconds> <percent> [<duration-seconds> <count>]` per wallet. The hold starts when that wallet's buy confirms on-chain; `0` seconds means start as soon as the buy confirms, and `0` percent disables auto-sell. Without duration and count, the rule makes one sale. For example, `wallet set-sell 1 30 50 90 4` starts after 30 seconds, then sells four equal portions of **50% of the token balance captured before the first sale** at 0, 30, 60, and 90 seconds. Count must be 1–100. A single sale uses duration 0; multiple sales need at least one second between them. Each sale must confirm before the next begins, so network delays can shift later sales beyond their planned times. The balance and schedule are fixed when the first sale starts. Settings changed before that first sale affect the pending job; setting the wallet's sell percentage to 0 pauses later steps. Removing a wallet cancels its pending sells. The server stores each signed sale and its signature in SQLite before broadcast, inspects uncertain signatures on restart, and never builds the next sale until the prior one confirms.

```sh
npm run config -- sells list
npm run config -- sells inspect 1
```

## Deploy a token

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

The request mirrors Pump.fun's create form fields. `description`, `twitter`, `telegram`, `website`, `coin_community`, and `createdOn` are optional; `showName` defaults to `true` and `createdOn` defaults to `https://pump.fun`. Optional fields are included in the uploaded metadata JSON using Pump.fun's field names. PumpDev generates the mint address normally. The image and generated `metadata.json` are uploaded through Pinata's public Files API (`POST https://uploads.pinata.cloud/v3/files`). Buy amounts are configured per wallet in SQLite, not in the request.

Each authenticated and valid deployment request is recorded in the `request_log` table in `data/deployer.sqlite`. The log includes the request fields, idempotency key, request hash, image MIME type, image base64 length, and timestamp. The image base64 content and all authentication or wallet secrets are excluded.

Before sending a Jito bundle, the service stores its mint and signed transaction signatures in `uncertain_submission`, then records the bundle ID when Jito accepts it. The API returns `200` only after Solana RPC confirms the create and buy transactions and finds the mint account. If confirmation is unresolved, it returns `202` with the saved identifiers. A retry with the same idempotency key checks the saved submission and never sends another bundle.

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
