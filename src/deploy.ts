import { createHash } from 'node:crypto';
import type { Config } from './config.js';
import { decodeImage } from './image.js';
import { metadataFile, fileFromBuffer, type PinataClient } from './pinata.js';
import type { PumpDevClient } from './pumpdev.js';
import type { SolanaClient } from './solana.js';
import type { DeployRequest, DeployResult } from './types.js';
import type { IdempotencyStore } from './idempotency.js';

export function buildMetadata(request: DeployRequest, imageUri: string) {
  return {
    name: request.name,
    symbol: request.symbol,
    description: request.description ?? '',
    image: imageUri,
    showName: request.showName ?? true,
    createdOn: request.createdOn ?? 'https://pump.fun',
    ...(request.website ? { website: request.website } : {}),
    ...(request.twitter ? { twitter: request.twitter } : {}),
    ...(request.telegram ? { telegram: request.telegram } : {}),
    ...(request.coin_community ? { coin_community: request.coin_community } : {})
  };
}

export function requestHash(request: DeployRequest): string {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

export function createDeployer(config: Config, deps: { pinata: PinataClient; pumpdev: PumpDevClient; solana: SolanaClient; idempotency: IdempotencyStore }) {
  const inFlight = new Map<string, { requestHash: string; promise: Promise<DeployResult> }>();
  return {
    async deploy(key: string, request: DeployRequest): Promise<DeployResult> {
      const hash = requestHash(request);
      const previous = deps.idempotency.get(key);
      if (previous) {
        if (previous.requestHash !== hash) throw new Error('Idempotency-Key was already used with a different request');
        return previous.result;
      }
      const running = inFlight.get(key);
      if (running) {
        if (running.requestHash !== hash) throw new Error('Idempotency-Key was already used with a different request');
        return running.promise;
      }
      const operation = (async () => {
        const image = decodeImage(request.imageBase64, request.imageMimeType, config);
        const imageUri = await deps.pinata.uploadFile(fileFromBuffer(image.buffer, image.filename, image.mimeType));
        const metadata = buildMetadata(request, imageUri);
        const metadataUri = await deps.pinata.uploadFile(metadataFile(metadata));
        const pumpPayload: Record<string, unknown> = {
          publicKey: deps.solana.publicKey,
          name: request.name,
          symbol: request.symbol,
          uri: metadataUri,
          slippage: config.SLIPPAGE,
          priorityFee: config.PRIORITY_FEE
        };
        if (config.BUY_AMOUNT_SOL > 0) pumpPayload.buyAmountSol = config.BUY_AMOUNT_SOL;
        const created = await deps.pumpdev.createToken(pumpPayload);
        const signature = await deps.solana.signAndSend(created.transaction, created.mintSecretKey);
        const result: DeployResult = { mint: created.mint, signature, metadataUri, tokenUrl: `https://pump.fun/${created.mint}`, buyAmountSol: config.BUY_AMOUNT_SOL, idempotencyKey: key };
        deps.idempotency.save(key, hash, result);
        return result;
      })();
      inFlight.set(key, { requestHash: hash, promise: operation });
      try {
        return await operation;
      } finally {
        inFlight.delete(key);
      }
    }
  };
}
