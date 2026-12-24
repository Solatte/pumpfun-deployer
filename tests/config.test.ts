import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const required = {
  AUTHORIZATION_KEY: 'a'.repeat(32),
  WALLET_ENCRYPTION_KEY: 'a'.repeat(64),
  WALLET_SEED_PHRASE: 'test seed phrase',
  RPC_URL: 'https://rpc.example.com',
  PINATA_JWT: 'pinata-test'
};

describe('environment booleans', () => {
  it('parses holder rewards false and true literally', () => {
    expect(loadConfig({ ...required, HOLDER_REWARDS: 'false' }).HOLDER_REWARDS).toBe(false);
    expect(loadConfig({ ...required, HOLDER_REWARDS: 'true' }).HOLDER_REWARDS).toBe(true);
    expect(loadConfig(required).HOLDER_REWARDS).toBe(false);
  });

  it('rejects ambiguous holder reward values', () => {
    expect(() => loadConfig({ ...required, HOLDER_REWARDS: '1' })).toThrow('HOLDER_REWARDS');
  });
});
