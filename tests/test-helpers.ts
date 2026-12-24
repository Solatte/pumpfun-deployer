import type { Config } from '../src/config.js';

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    PORT: 3000,
    AUTHORIZATION_KEY: 'a'.repeat(32),
    WALLET_ENCRYPTION_KEY: 'a'.repeat(64),
    WALLET_SEED_PHRASE: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    RPC_URL: 'https://rpc.example.com',
    PINATA_JWT: 'pinata-secret',
    PINATA_GATEWAY: 'https://gateway.example.com/ipfs',
    JITO_URL: 'https://jito.example.com',
    HELIUS_SENDER_URL: 'https://mainnet.helius-rpc.com/fast',
    SLIPPAGE: 90,
    PRIORITY_FEE: 0.0005,
    MAX_IMAGE_BYTES: 5 * 1024 * 1024,
    CONFIRMATION: 'confirmed',
    REQUIRE_PUMP_SUFFIX: true,
    DEPLOY_INTERVAL_SECONDS: 120,
    DATA_DIR: './data',
    ...overrides
  };
}
