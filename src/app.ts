import express, { type Request, type Response, type NextFunction } from 'express';
import { timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Config } from './config.js';
import { createDeployer, requestHash } from './deploy.js';
import { createDeployQueueStore, createDeployQueueWorker } from './deploy-queue.js';
import { createIdempotencyStore } from './idempotency.js';
import { createPinataClient } from './pinata.js';
import { createPumpTradeBuilder } from './pump-trades.js';
import { createSolanaClient } from './solana.js';
import { createWalletStore } from './wallets.js';
import { createSellStore, createSellWorker } from './sells.js';
import { createBuyStore, createBuyWorker } from './buys.js';
import { createFeeSweeper } from './fees.js';

const optionalUrl = z.preprocess((value) => value === '' ? undefined : value, z.string().url().optional());

const requestSchema = z.object({
  name: z.string().trim().min(1).max(32),
  symbol: z.string().trim().min(1).max(10),
  description: z.string().trim().max(1000).optional().default(''),
  imageBase64: z.string().min(1),
  imageMimeType: z.string().optional(),
  twitter: optionalUrl,
  telegram: optionalUrl,
  website: optionalUrl,
  showName: z.boolean().optional().default(true),
  createdOn: z.string().url().optional().default('https://pump.fun'),
  coin_community: optionalUrl
});

function auth(expected: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const value = req.header('authorization');
    const supplied = value?.startsWith('Bearer ') ? value.slice(7) : '';
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.status(401).json({ error: 'Unauthorized' });
    next();
  };
}

function timingSafeEqual(a: string, b: string): boolean {
  return nodeTimingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function createApp(config: Config, startWorker = false) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: Math.ceil(config.MAX_IMAGE_BYTES * 1.4) + 'b' }));
  const trades = createPumpTradeBuilder(config);
  const solana = createSolanaClient(config);
  const wallets = createWalletStore(config);
  const fees = createFeeSweeper(config, wallets);
  const idempotency = createIdempotencyStore(config.DATA_DIR);
  const queue = createDeployQueueStore(config.DATA_DIR);
  const deployer = createDeployer(config, {
    pinata: createPinataClient(config),
    solana,
    idempotency,
    wallets
  });
  if (startWorker) {
    deployer.startMintPool();
    createDeployQueueWorker(config, queue, deployer, idempotency, solana).start();
    const sells = createSellStore(config.DATA_DIR);
    createBuyWorker(config, createBuyStore(config.DATA_DIR), wallets, trades, sells).start();
    createSellWorker(config, sells, wallets, trades).start();
  }
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.post('/api/fees/sweep', auth(config.AUTHORIZATION_KEY), async (_req, res) => {
    try { return res.json(await fees.sweepAll()); }
    catch (error) { return res.status(409).json({ error: error instanceof Error ? error.message : 'Fee sweep failed' }); }
  });
  app.get('/api/deploy/:jobId', auth(config.AUTHORIZATION_KEY), (req, res) => {
    const id = Number(req.params.jobId);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid deployment job ID' });
    const job = queue.get(id);
    if (!job) return res.status(404).json({ error: 'Deployment job not found' });
    const submission = job.state === 'inconclusive' ? idempotency.getSubmission(job.idempotencyKey) : undefined;
    return res.json({ ...job, ...(submission ? { submission: { mint: submission.mint, bundleId: submission.bundleId ?? null, signatures: submission.signatures } } : {}) });
  });
  app.post('/api/deploy', auth(config.AUTHORIZATION_KEY), async (req, res) => {
    const key = req.header('idempotency-key');
    if (!key) return res.status(400).json({ error: 'Idempotency-Key header is required' });
    const parsed = requestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid request', details: parsed.error.flatten().fieldErrors });
    const { imageBase64, ...requestWithoutImage } = parsed.data;
    try {
      deployer.logRequest({
        idempotencyKey: key,
        requestHash: requestHash(parsed.data),
        request: { ...requestWithoutImage, imageBase64Length: imageBase64.length }
      });
      return res.status(202).json(queue.enqueue(key, parsed.data, config));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Deployment failed';
      const conflict = message.includes('Idempotency-Key');
      return res.status(conflict ? 409 : 400).json({ error: message });
    }
  });
  return app;
}
