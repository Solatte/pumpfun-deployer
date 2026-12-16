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
npm run config -- wallet set-sell 1 60 4
npm run config -- wallet clear-sell 1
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

Use `wallet set-sell <position> <total-duration-seconds> <count>` to enable automatic selling. Existing rules are disabled when this version first opens the database; configure them again explicitly. A count of 3–100 and duration of at least one second per sale are required. For `wallet set-sell 1 60 4`, the four sales target 15, 30, 45, and 60 seconds after the buy confirms. The first sells 30% of the token balance captured before selling begins. The remaining 70% is divided equally among the other sales, with raw-token rounding settled in the last sale. Each sale confirms before the next is sent; a delayed confirmation can make later sales catch up immediately. Once started, the amounts and times are fixed. After the scheduled sales confirm, the service checks the balance and, if positive, sends one additional 100% cleanup sale. If cleanup is uncertain or tokens remain, the job waits for inspection. SQLite stores every signed sale before broadcasting and resumes signature checks after restart.

`wallet clear-sell <position>` disables the rule, cancels unsent scheduled sales, and queues one 100% liquidation for each mint with an active sell job for that wallet. The command prints queued mints and returns before the trades finish. The server checks any already submitted sale before liquidating the same mint. It does not trade unrelated token mints or SOL. Inspect the durable liquidation and its signature with `sells list` and `sells inspect <job-id>`.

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
