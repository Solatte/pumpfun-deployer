import { describe, expect, it, vi } from 'vitest';
import { buildMetadata, createDeployer } from '../src/deploy.js';
import { testConfig } from './test-helpers.js';
import type { IdempotencyStore } from '../src/idempotency.js';
import { Keypair } from '@solana/web3.js';
import { requestHash, SubmissionInconclusiveError } from '../src/deploy.js';

const keypair = Keypair.generate();
const wallet = (amountSol: number) => ({ publicKey: keypair.publicKey.toBase58(), keypair, amountSol, buyDelaySeconds: 0, sellHoldSeconds: 0, sellPercent: 0 });

function store(): IdempotencyStore {
  const values = new Map<string, { requestHash: string; result: any }>();
  return {
    get: (key) => values.get(key),
    save: (key, requestHash, result) => void values.set(key, { requestHash, result }),
    logRequest: () => undefined,
    getSubmission: () => undefined,
    reserveSubmission: () => undefined,
    setBundleId: () => undefined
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
  it('rechecks a persisted bundle on retry without uploading or resubmitting', async () => {
    const uploadFile = vi.fn();
    const createBundle = vi.fn();
    const submitBundle = vi.fn();
    const idempotency = store();
    idempotency.getSubmission = () => ({ key: 'recover', requestHash: requestHash(request), mint: 'Mint', signatures: ['sig1', 'sig2'], metadataUri: 'https://gateway/metadata', buyAmountSol: 0.1, bundleId: 'bundle-id' });
    const checkBundle = vi.fn(async () => 'confirmed' as const);
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile }, pumpdev: { createToken: vi.fn(), createBundle },
      solana: { signAndSend: vi.fn(), submitBundle, checkBundle }, idempotency,
      wallets: { snapshot: vi.fn() }
    });
    await expect(deployer.deploy('recover', request)).resolves.toMatchObject({ mint: 'Mint', bundleId: 'bundle-id' });
    expect(checkBundle).toHaveBeenCalledOnce();
    expect(uploadFile).not.toHaveBeenCalled();
    expect(createBundle).not.toHaveBeenCalled();
    expect(submitBundle).not.toHaveBeenCalled();
  });

  it('keeps an unresolved bundle blocked on retry', async () => {
    const idempotency = store();
    idempotency.getSubmission = () => ({ key: 'pending', requestHash: requestHash(request), mint: 'Mint', signatures: ['sig'], metadataUri: 'uri', buyAmountSol: 0, bundleId: 'id' });
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn() }, pumpdev: { createToken: vi.fn(), createBundle: vi.fn() },
      solana: { signAndSend: vi.fn(), submitBundle: vi.fn(), checkBundle: vi.fn(async () => 'pending') }, idempotency,
      wallets: { snapshot: vi.fn() }
    });
    await expect(deployer.deploy('pending', request)).rejects.toBeInstanceOf(SubmissionInconclusiveError);
  });
  it('rejects an empty wallet configuration before uploading', async () => {
    const uploadFile = vi.fn();
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile },
      pumpdev: { createToken: vi.fn(), createBundle: vi.fn() },
      solana: { signAndSend: vi.fn(), submitBundle: vi.fn() },
      idempotency: store(),
      wallets: { snapshot: () => ({ mode: 'single', jitoTipSol: 0.03, wallets: [] }) }
    });
    await expect(deployer.deploy('empty', request)).rejects.toThrow('No creator wallet configured');
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('uses positive wallets for bundle and marks uncertain submission before sending', async () => {
    const second = Keypair.generate();
    const third = Keypair.generate();
    let submission: ReturnType<IdempotencyStore['getSubmission']>;
    const idempotency = store();
    idempotency.reserveSubmission = (value, intents) => { submission = value; expect(intents).toEqual([{ walletPublicKey: second.publicKey.toBase58(), buySignature: 'buy-1', sellPercent: 50 }, { walletPublicKey: third.publicKey.toBase58(), buySignature: 'buy-2', sellPercent: 0 }]); };
    idempotency.getSubmission = () => submission;
    idempotency.setBundleId = (_key, bundleId) => { if (submission) submission.bundleId = bundleId; };
    const createBundle = vi.fn(async (payload: Record<string, unknown>) => {
      expect(payload).toMatchObject({ publicKey: wallet(0).publicKey, jitoTip: 0.03, additionalBuyers: [{ publicKey: second.publicKey.toBase58(), amountSol: 0.2 }, { publicKey: third.publicKey.toBase58(), amountSol: 0.3 }] });
      expect(payload).not.toHaveProperty('buyAmountSol');
      return { mint: 'Mint', mintSecretKey: 'secret', transactions: [] };
    });
    const submitBundle = vi.fn(async (_bundle, _wallets, callbacks: { beforeSend(mint: string, signatures: string[]): void; onBundleId(bundleId: string): void }) => {
      callbacks.beforeSend('Mint', ['create-sig', 'buy-1', 'buy-2']);
      expect(submission?.mint).toBe('Mint');
      callbacks.onBundleId('bundle-id');
      return { bundleId: 'bundle-id', signatures: ['create-sig', 'buy-1', 'buy-2'] };
    });
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'https://gateway/metadata' : 'https://gateway/image') },
      pumpdev: { createToken: vi.fn(), createBundle },
      solana: { signAndSend: vi.fn(), submitBundle, checkBundle: vi.fn(async () => 'confirmed') },
      idempotency,
      wallets: { snapshot: () => ({ mode: 'bundle', jitoTipSol: 0.03, wallets: [wallet(0), { publicKey: second.publicKey.toBase58(), keypair: second, amountSol: 0.2, sellHoldSeconds: 10, sellPercent: 50 }, { publicKey: third.publicKey.toBase58(), keypair: third, amountSol: 0.3, sellHoldSeconds: 0, sellPercent: 0 }] }) }
    });
    await expect(deployer.deploy('bundle-key', request)).resolves.toMatchObject({ bundleId: 'bundle-id', signatures: ['create-sig', 'buy-1', 'buy-2'] });
    expect(createBundle).toHaveBeenCalledOnce();
  });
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
      expect(payload).toHaveProperty('publicKey', keypair.publicKey.toBase58());
      expect(payload).not.toHaveProperty('mintKeypair');
      expect(payload).not.toHaveProperty('jitoTip');
      expect(payload).toHaveProperty('uri', 'https://gateway/metadata');
      expect(payload).toHaveProperty('priorityFee', 0.0005);
      expect(payload).toHaveProperty('slippage', 90);
      if (shouldIncludeBuy) expect(payload).toHaveProperty('buyAmountSol', buyAmountSol);
      else expect(payload).not.toHaveProperty('buyAmountSol');
      return { transaction: 'tx', mint: 'Mint', mintSecretKey: 'mint-secret' };
    });
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'https://gateway/metadata' : 'https://gateway/image') },
      pumpdev: { createToken, createBundle: vi.fn() },
      solana: { signAndSend: vi.fn(async () => 'signature'), submitBundle: vi.fn() },
      idempotency: store(),
      wallets: { snapshot: () => ({ mode: 'single', jitoTipSol: 0.03, wallets: [wallet(buyAmountSol)] }) }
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
      pumpdev: { createToken, createBundle: vi.fn() },
      solana: { signAndSend: vi.fn(async () => 'signature'), submitBundle: vi.fn() },
      idempotency: store(),
      wallets: { snapshot: () => ({ mode: 'single', jitoTipSol: 0.03, wallets: [wallet(0)] }) }
    });
    const first = deployer.deploy('same-key', request);
    const second = deployer.deploy('same-key', request);
    await vi.waitFor(() => expect(createToken).toHaveBeenCalledOnce());
    resolveCreate({ transaction: 'tx', mint: 'Mint', mintSecretKey: 'mint-secret' });
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(createToken).toHaveBeenCalledOnce();
  });
  it('creates immediately without buying and reserves separate delayed buys before broadcast', async () => {
    const second = Keypair.generate();
    let reserved: any;
    const idempotency = store();
    idempotency.reserveSubmission = (submission, sells, buys) => {
      reserved = submission;
      expect(sells).toEqual([]);
      expect(buys).toEqual([
        { walletPublicKey: keypair.publicKey.toBase58(), amountSol: 0.1, delaySeconds: 30, sellPercent: 25 },
        { walletPublicKey: second.publicKey.toBase58(), amountSol: 0.2, delaySeconds: 60, sellPercent: 50 }
      ]);
    };
    const createToken = vi.fn(async (payload: Record<string, unknown>) => {
      expect(payload).not.toHaveProperty('buyAmountSol');
      expect(payload).not.toHaveProperty('additionalBuyers');
      expect(payload).not.toHaveProperty('jitoTip');
      return { transaction: 'tx', mint: 'Mint', mintSecretKey: 'secret' };
    });
    const submitBundle = vi.fn();
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'metadata' : 'image') },
      pumpdev: { createToken, createBundle: vi.fn() },
      solana: { signAndSend: vi.fn(async (_tx, _secret, _wallet, beforeSend) => { beforeSend?.('Mint', 'create-sig'); expect(reserved?.signatures).toEqual(['create-sig']); return 'create-sig'; }), submitBundle, checkBundle: vi.fn() },
      idempotency,
      wallets: { snapshot: () => ({ mode: 'bundle', jitoTipSol: 0.03, wallets: [
        { ...wallet(0.1), buyDelaySeconds: 30, sellPercent: 25 },
        { publicKey: second.publicKey.toBase58(), keypair: second, amountSol: 0.2, buyDelaySeconds: 60, sellHoldSeconds: 0, sellPercent: 50 }
      ] }) }
    });
    await expect(deployer.deploy('delayed', request)).resolves.toMatchObject({ mint: 'Mint', buyAmountSol: 0, signature: 'create-sig' });
    expect(submitBundle).not.toHaveBeenCalled();
  });
  it('bundles zero-delay creator and buyer, then schedules only the delayed buyer', async () => {
    const second = Keypair.generate();
    const third = Keypair.generate();
    let submission: ReturnType<IdempotencyStore['getSubmission']>;
    const idempotency = store();
    idempotency.reserveSubmission = (value, sells, buys) => {
      submission = value;
      expect(value.signatures).toEqual(['create-sig', 'creator-buy', 'buyer-buy']);
      expect(sells).toEqual([
        { walletPublicKey: keypair.publicKey.toBase58(), buySignature: 'creator-buy', sellPercent: 25 },
        { walletPublicKey: second.publicKey.toBase58(), buySignature: 'buyer-buy', sellPercent: 50 }
      ]);
      expect(buys).toEqual([{ walletPublicKey: third.publicKey.toBase58(), amountSol: 0.3, delaySeconds: 3, sellPercent: 100 }]);
    };
    idempotency.getSubmission = () => submission;
    idempotency.setBundleId = (_key, bundleId) => { if (submission) submission.bundleId = bundleId; };
    const createBundle = vi.fn(async (payload: Record<string, unknown>) => {
      expect(payload).toMatchObject({ buyAmountSol: 0.1, additionalBuyers: [{ publicKey: second.publicKey.toBase58(), amountSol: 0.2 }] });
      return { mint: 'Mint', mintSecretKey: 'secret', transactions: [] };
    });
    const submitBundle = vi.fn(async (_bundle, wallets, callbacks) => {
      expect(wallets.map((item: { publicKey: string }) => item.publicKey)).toEqual([keypair.publicKey.toBase58(), second.publicKey.toBase58()]);
      callbacks.beforeSend('Mint', ['create-sig', 'creator-buy', 'buyer-buy']);
      callbacks.onBundleId('bundle-id');
      return { bundleId: 'bundle-id', signatures: ['create-sig', 'creator-buy', 'buyer-buy'] };
    });
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'metadata' : 'image') },
      pumpdev: { createToken: vi.fn(), createBundle },
      solana: { signAndSend: vi.fn(), submitBundle, checkBundle: vi.fn(async () => 'confirmed') },
      idempotency,
      wallets: { snapshot: () => ({ mode: 'bundle', jitoTipSol: 0.03, wallets: [
        { ...wallet(0.1), sellPercent: 25 },
        { publicKey: second.publicKey.toBase58(), keypair: second, amountSol: 0.2, buyDelaySeconds: 0, sellHoldSeconds: 0, sellPercent: 50 },
        { publicKey: third.publicKey.toBase58(), keypair: third, amountSol: 0.3, buyDelaySeconds: 3, sellHoldSeconds: 0, sellPercent: 100 }
      ] }) }
    });
    await expect(deployer.deploy('mixed', request)).resolves.toMatchObject({ bundleId: 'bundle-id', signatures: ['create-sig', 'creator-buy', 'buyer-buy'] });
    expect(createBundle).toHaveBeenCalledOnce();
    expect(submitBundle).toHaveBeenCalledOnce();
  });
  it('bundles an immediate additional buyer while the creator waits', async () => {
    const second = Keypair.generate();
    let submission: ReturnType<IdempotencyStore['getSubmission']>;
    const idempotency = store();
    idempotency.reserveSubmission = (value, sells, buys) => {
      submission = value;
      expect(value.buyAmountSol).toBe(0);
      expect(sells).toEqual([{ walletPublicKey: second.publicKey.toBase58(), buySignature: 'buyer-buy', sellPercent: 0 }]);
      expect(buys).toEqual([{ walletPublicKey: keypair.publicKey.toBase58(), amountSol: 0.1, delaySeconds: 10, sellPercent: 0 }]);
    };
    idempotency.getSubmission = () => submission;
    idempotency.setBundleId = (_key, bundleId) => { if (submission) submission.bundleId = bundleId; };
    const createBundle = vi.fn(async (payload: Record<string, unknown>) => {
      expect(payload).not.toHaveProperty('buyAmountSol');
      expect(payload).toHaveProperty('additionalBuyers', [{ publicKey: second.publicKey.toBase58(), amountSol: 0.2 }]);
      return { mint: 'Mint', mintSecretKey: 'secret', transactions: [] };
    });
    const submitBundle = vi.fn(async (_bundle, wallets, callbacks) => {
      expect(wallets[0].amountSol).toBe(0);
      callbacks.beforeSend('Mint', ['create-sig', 'buyer-buy']);
      callbacks.onBundleId('bundle-id');
      return { bundleId: 'bundle-id', signatures: ['create-sig', 'buyer-buy'] };
    });
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'metadata' : 'image') },
      pumpdev: { createToken: vi.fn(), createBundle },
      solana: { signAndSend: vi.fn(), submitBundle, checkBundle: vi.fn(async () => 'confirmed') },
      idempotency,
      wallets: { snapshot: () => ({ mode: 'bundle', jitoTipSol: 0.03, wallets: [
        { ...wallet(0.1), buyDelaySeconds: 10 },
        { publicKey: second.publicKey.toBase58(), keypair: second, amountSol: 0.2, buyDelaySeconds: 0, sellHoldSeconds: 0, sellPercent: 0 }
      ] }) }
    });
    await expect(deployer.deploy('creator-waits', request)).resolves.toMatchObject({ bundleId: 'bundle-id', buyAmountSol: 0, signatures: ['create-sig', 'buyer-buy'] });
  });
});
