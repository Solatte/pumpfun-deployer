import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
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
  DATA_DIR: z.string().default('./data')
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new Error(`Invalid environment configuration: ${result.error.issues.map((issue) => issue.path.join('.') + ' ' + issue.message).join('; ')}`);
  }
  return { ...result.data, PINATA_GATEWAY: result.data.PINATA_GATEWAY.replace(/\/$/, '') };
}
