import { describe, expect, it, vi } from 'vitest';
import { buildMetadata, createDeployer } from '../src/deploy.js';
import { testConfig } from './test-helpers.js';
import type { IdempotencyStore } from '../src/idempotency.js';

function store(): IdempotencyStore {
  const values = new Map<string, { requestHash: string; result: any }>();
  return {
    get: (key) => values.get(key),
    save: (key, requestHash, result) => void values.set(key, { requestHash, result })
  };
}

const request = {
  name: 'Example',
  symbol: 'EXAMPLE',
  description: 'Description',
  imageBase64: 'data:image/png;base64,aGVsbG8=',
  twitter: 'https://x.com/example',
  telegram: 'https://t.me/example',
  website: 'https://example.com',
  coin_community: 'https://coincommunities.org/communities/example'
};

describe('deployment orchestration', () => {
  it('builds Pump.fun-compatible metadata fields and defaults', () => {
    expect(buildMetadata({ name: 'The Investoooor', symbol: 'SUNNY', imageBase64: 'aGVsbG8=' }, 'https://gateway/image')).toEqual({
      name: 'The Investoooor',
      symbol: 'SUNNY',
      description: '',
      image: 'https://gateway/image',
      showName: true,
      createdOn: 'https://pump.fun'
    });
    expect(buildMetadata(request, 'https://gateway/image')).toMatchObject({
      twitter: 'https://x.com/example',
      telegram: 'https://t.me/example',
      website: 'https://example.com',
      coin_community: 'https://coincommunities.org/communities/example'
    });
  });

  it.each([
    [0, false],
    [0.25, true]
  ])('sets buyAmountSol only when configured buy is positive', async (buyAmountSol, shouldIncludeBuy) => {
    const createToken = vi.fn(async (payload: Record<string, unknown>) => {
      expect(payload).toHaveProperty('publicKey', 'CreatorPublicKey');
      expect(payload).not.toHaveProperty('mintKeypair');
      expect(payload).not.toHaveProperty('jitoTip');
      expect(payload).toHaveProperty('uri', 'https://gateway/metadata');
      expect(payload).toHaveProperty('priorityFee', 0.0005);
      expect(payload).toHaveProperty('slippage', 90);
      if (shouldIncludeBuy) expect(payload).toHaveProperty('buyAmountSol', buyAmountSol);
      else expect(payload).not.toHaveProperty('buyAmountSol');
      return { transaction: 'tx', mint: 'Mint', mintSecretKey: 'mint-secret' };
    });
    const deployer = createDeployer(testConfig({ BUY_AMOUNT_SOL: buyAmountSol }), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'https://gateway/metadata' : 'https://gateway/image') },
      pumpdev: { createToken },
      solana: { publicKey: 'CreatorPublicKey', signAndSend: vi.fn(async () => 'signature') },
      idempotency: store()
    });
    const result = await deployer.deploy(`key-${buyAmountSol}`, request);
    expect(result).toMatchObject({ mint: 'Mint', signature: 'signature', metadataUri: 'https://gateway/metadata' });
  });

  it('coalesces concurrent requests with the same idempotency key', async () => {
    let resolveCreate!: (value: { transaction: string; mint: string; mintSecretKey: string }) => void;
    const createToken = vi.fn(() => new Promise<{ transaction: string; mint: string; mintSecretKey: string }>((resolve) => {
      resolveCreate = resolve;
    }));
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'https://gateway/metadata' : 'https://gateway/image') },
      pumpdev: { createToken },
      solana: { publicKey: 'CreatorPublicKey', signAndSend: vi.fn(async () => 'signature') },
      idempotency: store()
    });
    const first = deployer.deploy('same-key', request);
    const second = deployer.deploy('same-key', request);
    await vi.waitFor(() => expect(createToken).toHaveBeenCalledOnce());
    resolveCreate({ transaction: 'tx', mint: 'Mint', mintSecretKey: 'mint-secret' });
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(createToken).toHaveBeenCalledOnce();
  });
});
