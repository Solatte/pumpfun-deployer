# pumpfun-deployer

Authenticated API for uploading token metadata to Pinata and creating a Pump.fun token through PumpDev.

## Setup

```sh
npm install
cp .env.example .env
npm run dev
```

`CREATOR_PRIVATE_KEY` accepts the base58 secret-key format used by PumpDev's examples. The service never returns or logs it.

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

The request mirrors Pump.fun's create form fields. `description`, `twitter`, `telegram`, `website`, `coin_community`, and `createdOn` are optional; `showName` defaults to `true` and `createdOn` defaults to `https://pump.fun`. Optional fields are included in the uploaded metadata JSON using Pump.fun's field names. PumpDev generates the mint address normally, without vanity-address grinding. The image and generated `metadata.json` are uploaded through Pinata's public Files API (`POST https://uploads.pinata.cloud/v3/files`). `BUY_AMOUNT_SOL=0` creates without a dev buy; a positive value is included in PumpDev's single standard-RPC transaction.

## Checks

```sh
npm test
npm run lint
npm run build
```
