import type { Config } from '../src/config.js';

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    PORT: 3000,
    AUTHORIZATION_KEY: 'a'.repeat(32),
    CREATOR_PRIVATE_KEY: 'secret',
    RPC_URL: 'https://rpc.example.com',
    PUMPDEV_API_URL: 'https://pumpdev.example.com',
    PINATA_JWT: 'pinata-secret',
    PINATA_GATEWAY: 'https://gateway.example.com/ipfs',
    BUY_AMOUNT_SOL: 0,
    SLIPPAGE: 90,
    PRIORITY_FEE: 0.0005,
    MAX_IMAGE_BYTES: 5 * 1024 * 1024,
    CONFIRMATION: 'confirmed',
    DATA_DIR: './data',
    ...overrides
  };
}
