import express, { type Request, type Response, type NextFunction } from 'express';
import { timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Config } from './config.js';
import { createDeployer } from './deploy.js';
import { createIdempotencyStore } from './idempotency.js';
import { createPinataClient } from './pinata.js';
import { createPumpDevClient } from './pumpdev.js';
import { createSolanaClient } from './solana.js';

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

export function createApp(config: Config) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: Math.ceil(config.MAX_IMAGE_BYTES * 1.4) + 'b' }));
  const deployer = createDeployer(config, {
    pinata: createPinataClient(config),
    pumpdev: createPumpDevClient(config),
    solana: createSolanaClient(config),
    idempotency: createIdempotencyStore(config.DATA_DIR)
  });
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.post('/api/deploy', auth(config.AUTHORIZATION_KEY), async (req, res) => {
    const key = req.header('idempotency-key');
    if (!key) return res.status(400).json({ error: 'Idempotency-Key header is required' });
    const parsed = requestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid request', details: parsed.error.flatten().fieldErrors });
    try {
      return res.status(200).json(await deployer.deploy(key, parsed.data));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Deployment failed';
      const conflict = message.includes('Idempotency-Key');
      return res.status(conflict ? 409 : 502).json({ error: message });
    }
  });
  return app;
}
