import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  BIND_ADDRESS: z.string().ip().default('127.0.0.1'),
  AUTHORIZATION_KEY: z.string().min(16),
  WALLET_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'must be 32 bytes as 64 hex characters'),
  WALLET_SEED_PHRASE: z.string().min(1),
  RPC_URL: z.string().url(),
  PUMP_BUNDLE_ALT: z.string().optional(),
  PINATA_JWT: z.string().min(1),
  PINATA_GATEWAY: z.string().url().default('https://gateway.pinata.cloud/ipfs'),
  JITO_URL: z.string().url().default('https://mainnet.block-engine.jito.wtf'),
  HELIUS_SENDER_URL: z.string().url().default('https://mainnet.helius-rpc.com/fast'),
  SLIPPAGE: z.coerce.number().min(0).default(90),
  PRIORITY_FEE: z.coerce.number().min(0).default(0.0005),
  HOLDER_REWARDS: z.enum(['true', 'false']).transform(value => value === 'true').default('false'),
  REQUIRE_PUMP_SUFFIX: z.enum(['true', 'false']).transform(value => value === 'true').default('true'),
  MAX_IMAGE_BYTES: z.coerce.number().int().positive().default(5 * 1024 * 1024),
  CONFIRMATION: z.enum(['processed', 'confirmed', 'finalized']).default('confirmed'),
  DEPLOY_INTERVAL_SECONDS: z.coerce.number().int().positive().default(120),
  PAYOUT_CLAIM_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),
  PAYOUT_DISBURSE_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),
  PUMPFOMO_API_KEY: z.string().optional(),
  PAYOUT_WORKERS: z.coerce.number().int().min(1).max(5).default(2),
  PAYOUT_RPC_RPS: z.coerce.number().positive().max(20).default(2),
  PAYOUT_DEX_RPS: z.coerce.number().positive().max(5).default(5),
  PAYOUT_PUMPFOMO_RPS: z.coerce.number().positive().max(10).default(1),
  PAYOUT_SENDER_TIP_SOL: z.coerce.number().min(0.000005).default(0.00001),
  PROJECT_VAULT: z.string().optional(),
  DATA_DIR: z.string().default('./data')
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new Error(`Invalid environment configuration: ${result.error.issues.map((issue) => issue.path.join('.') + ' ' + issue.message).join('; ')}`);
  }
  if (Boolean(result.data.PUMPFOMO_API_KEY) !== Boolean(result.data.PROJECT_VAULT)) throw new Error('PUMPFOMO_API_KEY and PROJECT_VAULT must be configured together');
  return { ...result.data, PINATA_GATEWAY: result.data.PINATA_GATEWAY.replace(/\/$/, '') };
}
