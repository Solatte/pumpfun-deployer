import { createHash } from 'node:crypto';
import type { Config } from './config.js';
import { decodeImage } from './image.js';
import { metadataFile, fileFromBuffer, type PinataClient } from './pinata.js';
import type { SolanaClient } from './solana.js';
import type { DeployRequest, DeployResult } from './types.js';
import type { IdempotencyStore, RequestAudit, BundleSubmission } from './idempotency.js';
import { createPumpBundleBuilder, type BundleBuilder } from './pump-bundle.js';
import type { WalletStore } from './wallets.js';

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

export class SubmissionInconclusiveError extends Error {
  constructor(readonly submission: BundleSubmission, cause?: unknown) {
    const detail = cause instanceof Error ? cause.message.replace(/([?&](?:api-key|uuid|token)=)[^&\s]+/gi, '$1[redacted]').slice(0, 500) : null;
    super(`Bundle submission is unresolved${detail ? `: ${detail}` : ''}; inspect saved signatures before retrying`);
  }
}

export class DeploymentConfigurationError extends Error {}

export function completedBundle(submission: BundleSubmission): DeployResult {
  return { mint: submission.mint, signature: submission.signatures[0], signatures: submission.signatures, ...(submission.bundleId ? { bundleId: submission.bundleId } : {}), metadataUri: submission.metadataUri, tokenUrl: `https://pump.fun/${submission.mint}`, buyAmountSol: submission.buyAmountSol, idempotencyKey: submission.key };
}

export function createDeployer(config: Config, deps: { pinata: PinataClient; solana: SolanaClient; idempotency: IdempotencyStore; wallets: Pick<WalletStore, 'snapshot'>; bundleBuilder?: Pick<BundleBuilder, 'build'>; singleBuilder?: Pick<BundleBuilder, 'buildSingle'> }) {
  const defaultBuilder = createPumpBundleBuilder(config);
  const bundleBuilder = deps.bundleBuilder ?? defaultBuilder;
  const singleBuilder = deps.singleBuilder ?? defaultBuilder;
  const inFlight = new Map<string, { requestHash: string; promise: Promise<DeployResult> }>();
  return {
    startMintPool() { defaultBuilder.startMintPool(); },
    logRequest(audit: RequestAudit): void {
      deps.idempotency.logRequest(audit);
    },
    async deploy(key: string, request: DeployRequest, queuedRequestHash?: string, assertClaim?: () => void, progress?: (step: string, data?: Record<string, unknown>) => void): Promise<DeployResult> {
      const hash = queuedRequestHash ?? requestHash(request);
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
      const submission = deps.idempotency.getSubmission(key);
      if (submission) {
        if (submission.requestHash !== hash) throw new Error('Idempotency-Key was already used with a different request');
        if (!submission.mint || !submission.signatures.length) throw new Error('Idempotency-Key has a legacy unresolved submission; manual reconciliation is required');
        if (await deps.solana.checkBundle(submission) === 'confirmed') {
          const result = completedBundle(submission);
          deps.idempotency.save(key, hash, result);
          return result;
        }
        throw new SubmissionInconclusiveError(submission);
      }
      const operation = (async () => {
        progress?.('reading wallet settings');
        const settings = deps.wallets.snapshot();
        const [creator, ...additional] = settings.wallets;
        if (!creator) throw new DeploymentConfigurationError('No creator wallet configured; add wallet 1 using the CLI');
        const buyers = additional.filter(wallet => wallet.amountSol > 0);
        if (settings.mode === 'bundle' && (Number(creator.amountSol > 0) + buyers.length < 2)) throw new DeploymentConfigurationError('Bundle mode requires at least two wallets with positive buy amounts');
        const activeBuyers = settings.mode === 'bundle' ? [creator, ...buyers].filter(wallet => wallet.amountSol > 0) : creator.amountSol > 0 ? [creator] : [];
        const creatorBuysAtCreation = creator.amountSol > 0 && !(creator.buyDelaySeconds > 0);
        const bundledBuyers = settings.mode === 'bundle' ? buyers.filter(wallet => !(wallet.buyDelaySeconds > 0)).slice(0, 3) : [];
        const immediateBuyers = settings.mode === 'bundle'
          ? [...(creatorBuysAtCreation ? [creator] : []), ...bundledBuyers]
          : creatorBuysAtCreation ? [creator] : [];
        if (settings.mode === 'single' && creatorBuysAtCreation && !creator.computePrice) throw new DeploymentConfigurationError('Single immediate buys require a nonzero compute price for Helius Sender');
        const bundledKeys = new Set(immediateBuyers.map(wallet => wallet.publicKey));
        const queuedBuyers = activeBuyers.filter(wallet => !bundledKeys.has(wallet.publicKey));
        const image = decodeImage(request.imageBase64, request.imageMimeType, config);
        progress?.('uploading image');
        const imageUri = await deps.pinata.uploadFile(fileFromBuffer(image.buffer, image.filename, image.mimeType));
        const metadata = buildMetadata(request, imageUri);
        progress?.('uploading metadata');
        const metadataUri = await deps.pinata.uploadFile(metadataFile(metadata));
        progress?.('metadata ready', { metadataUri });
        let result: DeployResult;
        if (settings.mode === 'bundle' && immediateBuyers.length > 0) {
          const bundleWallets = [{ ...creator, amountSol: creatorBuysAtCreation ? creator.amountSol : 0 }, ...bundledBuyers];
          progress?.('building bundle', { immediateBuyerCount: immediateBuyers.length });
          const created = await bundleBuilder.build({ name: request.name, symbol: request.symbol, uri: metadataUri, creator, buyers: immediateBuyers, jitoTipSol: settings.jitoTipSol, progress });
          progress?.('bundle built', { mint: created.mint, transactionCount: created.transactions.length });
          try {
            await deps.solana.submitBundle(created, bundleWallets, {
              progress,
              beforeSend(mint, signatures) {
                assertClaim?.();
                const creatorSignature = signatures[0];
                const additionalBuyers = immediateBuyers.filter(wallet => wallet.publicKey !== creator.publicKey);
                deps.idempotency.reserveSubmission({ key, requestHash: hash, mint, signatures, metadataUri, buyAmountSol: creatorBuysAtCreation ? creator.amountSol : 0 }, immediateBuyers.map(wallet => ({ walletPublicKey: wallet.publicKey, buySignature: wallet.publicKey === creator.publicKey ? creatorSignature : signatures[additionalBuyers.findIndex(item => item.publicKey === wallet.publicKey) + 1], sellPercent: wallet.sellPercent })), queuedBuyers.map(wallet => ({ walletPublicKey: wallet.publicKey, amountSol: wallet.amountSol, delaySeconds: wallet.buyDelaySeconds ?? 0, sellPercent: wallet.sellPercent, ...(wallet.computeLimit !== undefined ? { computeLimit: wallet.computeLimit } : {}), ...(wallet.computePrice !== undefined ? { computePrice: wallet.computePrice } : {}) })));
              },
              onBundleId(bundleId) { deps.idempotency.setBundleId(key, bundleId); progress?.('Jito accepted bundle', { bundleId }); }
            });
          } catch (error) {
            const pending = deps.idempotency.getSubmission(key);
            if (pending) throw new SubmissionInconclusiveError(pending, error);
            throw error;
          }
          result = completedBundle(deps.idempotency.getSubmission(key)!);
        } else {
          const created = await singleBuilder.buildSingle({ name: request.name, symbol: request.symbol, uri: metadataUri, creator, buyAmountSol: creatorBuysAtCreation ? creator.amountSol : 0 });
          let signature: string;
          try {
            signature = await deps.solana.signAndSend(created.transaction, created.mintSecretKey, creator, (mint, signed) => {
              assertClaim?.();
              deps.idempotency.reserveSubmission({ key, requestHash: hash, mint, signatures: [signed], metadataUri, buyAmountSol: creatorBuysAtCreation ? creator.amountSol : 0 }, settings.mode === 'single' && creatorBuysAtCreation ? [{ walletPublicKey: creator.publicKey, buySignature: signed, sellPercent: creator.sellPercent }] : [], queuedBuyers.map(wallet => ({ walletPublicKey: wallet.publicKey, amountSol: wallet.amountSol, delaySeconds: wallet.buyDelaySeconds ?? 0, sellPercent: wallet.sellPercent, ...(wallet.computeLimit !== undefined ? { computeLimit: wallet.computeLimit } : {}), ...(wallet.computePrice !== undefined ? { computePrice: wallet.computePrice } : {}) })));
            }, creatorBuysAtCreation ? settings.jitoTipSol : undefined);
          } catch (error) {
            const pending = deps.idempotency.getSubmission(key);
            if (pending) throw new SubmissionInconclusiveError(pending, error);
            throw error;
          }
          result = { mint: created.mint, signature, metadataUri, tokenUrl: `https://pump.fun/${created.mint}`, buyAmountSol: creatorBuysAtCreation ? creator.amountSol : 0, idempotencyKey: key };
        }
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
