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
      pinata: { uploadFile }, bundleBuilder: { build: createBundle },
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
      pinata: { uploadFile: vi.fn() },
      solana: { signAndSend: vi.fn(), submitBundle: vi.fn(), checkBundle: vi.fn(async () => 'pending') }, idempotency,
      wallets: { snapshot: vi.fn() }
    });
    await expect(deployer.deploy('pending', request)).rejects.toBeInstanceOf(SubmissionInconclusiveError);
  });
  it('preserves the submission failure after signatures are reserved', async () => {
    const second = Keypair.generate();
    const idempotency = store();
    let pending: ReturnType<IdempotencyStore['getSubmission']>;
    idempotency.reserveSubmission = submission => { pending = submission; };
    idempotency.getSubmission = () => pending;
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async () => 'https://gateway/file') },
      bundleBuilder: { build: vi.fn(async () => ({ mint: 'Mint', mintSecretKey: 'secret', transactions: [] })) },
      solana: {
        signAndSend: vi.fn(),
        submitBundle: vi.fn(async (_bundle, _wallets, callbacks) => {
          callbacks.beforeSend('Mint', ['create-signature', 'buy-signature']);
          throw new Error('Jito sendBundle failed (HTTP 429)');
        }),
        checkBundle: vi.fn()
      },
      idempotency,
      wallets: { snapshot: () => ({ mode: 'bundle', jitoTipSol: 0.0001, wallets: [wallet(0.1), { ...wallet(0.2), publicKey: second.publicKey.toBase58(), keypair: second }] }) }
    });
    await expect(deployer.deploy('rejected', request)).rejects.toThrow('Jito sendBundle failed (HTTP 429)');
    expect(pending?.signatures).toEqual(['create-signature', 'buy-signature']);
  });
  it('rejects an empty wallet configuration before uploading', async () => {
    const uploadFile = vi.fn();
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile },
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
    const createBundle = vi.fn(async (input: any) => {
      expect(input).toMatchObject({ creator: { publicKey: wallet(0).publicKey }, jitoTipSol: 0.03, buyers: [{ publicKey: second.publicKey.toBase58(), amountSol: 0.2 }, { publicKey: third.publicKey.toBase58(), amountSol: 0.3 }] });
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
      bundleBuilder: { build: createBundle },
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

  it('builds create-only single launches for standard RPC', async () => {
    const buyAmountSol = 0;
    const buildSingle = vi.fn(async (input: Record<string, unknown>) => {
      expect(input).toHaveProperty('creator', { ...wallet(buyAmountSol), computeLimit: 700_000, computePrice: 1_000 });
      expect(input).toHaveProperty('uri', 'https://gateway/metadata');
      expect(input).toHaveProperty('buyAmountSol', buyAmountSol);
      return { transaction: 'tx', mint: 'Mint', mintSecretKey: 'mint-secret' };
    });
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'https://gateway/metadata' : 'https://gateway/image') },
      singleBuilder: { buildSingle },
      solana: { signAndSend: vi.fn(async () => 'signature'), submitBundle: vi.fn() },
      idempotency: store(),
      wallets: { snapshot: () => ({ mode: 'single', jitoTipSol: 0.03, wallets: [{ ...wallet(buyAmountSol), computeLimit: 700_000, computePrice: 1_000 }] }) }
    });
    const result = await deployer.deploy(`key-${buyAmountSol}`, request);
    expect(result).toMatchObject({ mint: 'Mint', signature: 'signature', metadataUri: 'https://gateway/metadata' });
  });

  it('submits a single immediate buy as one version-1 Jito transaction', async () => {
    let submission: ReturnType<IdempotencyStore['getSubmission']>;
    const idempotency = store();
    idempotency.reserveSubmission = (value, sells, buys) => {
      submission = value;
      expect(value.signatures).toEqual(['create-buy-sig']);
      expect(sells).toEqual([{ walletPublicKey: keypair.publicKey.toBase58(), buySignature: 'create-buy-sig', sellPercent: 0 }]);
      expect(buys).toEqual([]);
    };
    idempotency.getSubmission = () => submission;
    idempotency.setBundleId = (_key, bundleId) => { if (submission) submission.bundleId = bundleId; };
    const build = vi.fn(async (input: any) => {
      expect(input.buyers).toHaveLength(1);
      expect(input.buyers[0]).toMatchObject({ publicKey: keypair.publicKey.toBase58(), amountSol: 0.8, computeLimit: 150_000, computePrice: 0 });
      expect(input.jitoTipSol).toBe(0.03);
      return { mint: 'Mint', mintSecretKey: 'secret', transactions: [{ transaction: 'v1-signed-bytes', signature: 'create-buy-sig', signers: [] }] };
    });
    const buildSingle = vi.fn();
    const signAndSend = vi.fn();
    const submitBundle = vi.fn(async (_bundle, selectedWallets, callbacks) => {
      expect(selectedWallets).toHaveLength(1);
      callbacks.beforeSend('Mint', ['create-buy-sig']);
      callbacks.onBundleId('bundle-id');
      return { bundleId: 'bundle-id', signatures: ['create-buy-sig'] };
    });
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async () => 'https://gateway/file') },
      bundleBuilder: { build }, singleBuilder: { buildSingle },
      solana: { signAndSend, submitBundle, checkBundle: vi.fn() }, idempotency,
      wallets: { snapshot: () => ({ mode: 'single', jitoTipSol: 0.03, wallets: [{ ...wallet(0.8), computeLimit: 150_000, computePrice: 0 }] }) }
    });
    await expect(deployer.deploy('single-v1', request)).resolves.toMatchObject({ mint: 'Mint', signature: 'create-buy-sig', signatures: ['create-buy-sig'], bundleId: 'bundle-id', buyAmountSol: 0.8 });
    expect(build).toHaveBeenCalledOnce();
    expect(submitBundle).toHaveBeenCalledOnce();
    expect(buildSingle).not.toHaveBeenCalled();
    expect(signAndSend).not.toHaveBeenCalled();
  });

  it('coalesces concurrent requests with the same idempotency key', async () => {
    let resolveCreate!: (value: { transaction: string; mint: string; mintSecretKey: string }) => void;
    const buildSingle = vi.fn(() => new Promise<{ transaction: string; mint: string; mintSecretKey: string }>((resolve) => {
      resolveCreate = resolve;
    }));
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'https://gateway/metadata' : 'https://gateway/image') },
      singleBuilder: { buildSingle },
      solana: { signAndSend: vi.fn(async () => 'signature'), submitBundle: vi.fn() },
      idempotency: store(),
      wallets: { snapshot: () => ({ mode: 'single', jitoTipSol: 0.03, wallets: [wallet(0)] }) }
    });
    const first = deployer.deploy('same-key', request);
    const second = deployer.deploy('same-key', request);
    await vi.waitFor(() => expect(buildSingle).toHaveBeenCalledOnce());
    resolveCreate({ transaction: 'tx', mint: 'Mint', mintSecretKey: 'mint-secret' });
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(buildSingle).toHaveBeenCalledOnce();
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
    const buildSingle = vi.fn(async (input: Record<string, unknown>) => {
      expect(input).toHaveProperty('buyAmountSol', 0);
      return { transaction: 'tx', mint: 'Mint', mintSecretKey: 'secret' };
    });
    const submitBundle = vi.fn();
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'metadata' : 'image') },
      singleBuilder: { buildSingle },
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
      expect(value.signatures).toEqual(['create-sig', 'buyer-buy']);
      expect(sells).toEqual([
        { walletPublicKey: keypair.publicKey.toBase58(), buySignature: 'create-sig', sellPercent: 25 },
        { walletPublicKey: second.publicKey.toBase58(), buySignature: 'buyer-buy', sellPercent: 50 }
      ]);
      expect(buys).toEqual([{ walletPublicKey: third.publicKey.toBase58(), amountSol: 0.3, delaySeconds: 3, sellPercent: 100 }]);
    };
    idempotency.getSubmission = () => submission;
    idempotency.setBundleId = (_key, bundleId) => { if (submission) submission.bundleId = bundleId; };
    const createBundle = vi.fn(async (input: any) => {
      expect(input.buyers.map((buyer: { publicKey: string }) => buyer.publicKey)).toEqual([keypair.publicKey.toBase58(), second.publicKey.toBase58()]);
      return { mint: 'Mint', mintSecretKey: 'secret', transactions: [] };
    });
    const submitBundle = vi.fn(async (_bundle, wallets, callbacks) => {
      expect(wallets.map((item: { publicKey: string }) => item.publicKey)).toEqual([keypair.publicKey.toBase58(), second.publicKey.toBase58()]);
      callbacks.beforeSend('Mint', ['create-sig', 'buyer-buy']);
      callbacks.onBundleId('bundle-id');
      return { bundleId: 'bundle-id', signatures: ['create-sig', 'buyer-buy'] };
    });
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'metadata' : 'image') },
      bundleBuilder: { build: createBundle },
      solana: { signAndSend: vi.fn(), submitBundle, checkBundle: vi.fn(async () => 'confirmed') },
      idempotency,
      wallets: { snapshot: () => ({ mode: 'bundle', jitoTipSol: 0.03, wallets: [
        { ...wallet(0.1), sellPercent: 25 },
        { publicKey: second.publicKey.toBase58(), keypair: second, amountSol: 0.2, buyDelaySeconds: 0, sellHoldSeconds: 0, sellPercent: 50 },
        { publicKey: third.publicKey.toBase58(), keypair: third, amountSol: 0.3, buyDelaySeconds: 3, sellHoldSeconds: 0, sellPercent: 100 }
      ] }) }
    });
    await expect(deployer.deploy('mixed', request)).resolves.toMatchObject({ bundleId: 'bundle-id', signatures: ['create-sig', 'buyer-buy'] });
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
    const createBundle = vi.fn(async (input: any) => {
      expect(input.buyers.map((buyer: { publicKey: string }) => buyer.publicKey)).toEqual([second.publicKey.toBase58()]);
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
      bundleBuilder: { build: createBundle },
      solana: { signAndSend: vi.fn(), submitBundle, checkBundle: vi.fn(async () => 'confirmed') },
      idempotency,
      wallets: { snapshot: () => ({ mode: 'bundle', jitoTipSol: 0.03, wallets: [
        { ...wallet(0.1), buyDelaySeconds: 10 },
        { publicKey: second.publicKey.toBase58(), keypair: second, amountSol: 0.2, buyDelaySeconds: 0, sellHoldSeconds: 0, sellPercent: 0 }
      ] }) }
    });
    await expect(deployer.deploy('creator-waits', request)).resolves.toMatchObject({ bundleId: 'bundle-id', buyAmountSol: 0, signatures: ['create-sig', 'buyer-buy'] });
  });
  it('bundles the first eligible buyers and reserves zero-delay overflow before broadcast', async () => {
    const keys = Array.from({ length: 7 }, () => Keypair.generate());
    const additional = keys.map((key, index) => ({ publicKey: key.publicKey.toBase58(), keypair: key, amountSol: index === 0 ? 0 : index / 10 + 0.1, buyDelaySeconds: index === 1 ? 5 : 0, sellPercent: 10 * (index + 1) }));
    const bundled = additional.slice(2, 5);
    const queued = [additional[1], ...additional.slice(5)];
    let submission: ReturnType<IdempotencyStore['getSubmission']>;
    const idempotency = store();
    idempotency.reserveSubmission = (value, sells, buys) => {
      submission = value;
      expect(value.signatures).toEqual(['creator-create-buy', 'buy-1', 'buy-2', 'buy-3']);
      expect(sells).toEqual([
        { walletPublicKey: keypair.publicKey.toBase58(), buySignature: 'creator-create-buy', sellPercent: 100 },
        ...bundled.map((buyer, index) => ({ walletPublicKey: buyer.publicKey, buySignature: `buy-${index + 1}`, sellPercent: buyer.sellPercent }))
      ]);
      expect(buys).toEqual(queued.map(buyer => ({ walletPublicKey: buyer.publicKey, amountSol: buyer.amountSol, delaySeconds: buyer.buyDelaySeconds, sellPercent: buyer.sellPercent })));
    };
    idempotency.getSubmission = () => submission;
    idempotency.setBundleId = (_key, bundleId) => { if (submission) submission.bundleId = bundleId; };
    const createBundle = vi.fn(async (input: any) => {
      expect(input.buyers.map((buyer: { publicKey: string }) => buyer.publicKey)).toEqual([keypair.publicKey.toBase58(), ...bundled.map(buyer => buyer.publicKey)]);
      return { mint: 'Mint', mintSecretKey: 'secret', transactions: [] };
    });
    const submitBundle = vi.fn(async (_bundle, selectedWallets, callbacks) => {
      expect(selectedWallets.map((item: { publicKey: string }) => item.publicKey)).toEqual([keypair.publicKey.toBase58(), ...bundled.map(buyer => buyer.publicKey)]);
      callbacks.beforeSend('Mint', ['creator-create-buy', 'buy-1', 'buy-2', 'buy-3']);
      expect(submission?.mint).toBe('Mint');
      callbacks.onBundleId('bundle-id');
      return { bundleId: 'bundle-id', signatures: submission!.signatures };
    });
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'metadata' : 'image') },
      bundleBuilder: { build: createBundle },
      solana: { signAndSend: vi.fn(), submitBundle, checkBundle: vi.fn(async () => 'confirmed') },
      idempotency,
      wallets: { snapshot: () => ({ mode: 'bundle', jitoTipSol: 0.03, wallets: [{ ...wallet(0.1), sellPercent: 100 }, ...additional] }) }
    });
    await expect(deployer.deploy('overflow', request)).resolves.toMatchObject({ bundleId: 'bundle-id', signatures: ['creator-create-buy', 'buy-1', 'buy-2', 'buy-3'] });
  });

  it('uses at most three additional bundle buyers when the creator buy is delayed', async () => {
    const keys = Array.from({ length: 4 }, () => Keypair.generate());
    const additional = keys.map((key, index) => ({ publicKey: key.publicKey.toBase58(), keypair: key, amountSol: (index + 1) / 10, buyDelaySeconds: 0, sellPercent: 0 }));
    let submission: ReturnType<IdempotencyStore['getSubmission']>;
    const idempotency = store();
    idempotency.reserveSubmission = (value, sells, buys) => {
      submission = value;
      expect(sells.map(intent => intent.walletPublicKey)).toEqual(additional.slice(0, 3).map(buyer => buyer.publicKey));
      expect(buys).toEqual([
        { walletPublicKey: keypair.publicKey.toBase58(), amountSol: 0.1, delaySeconds: 10, sellPercent: 0 },
        { walletPublicKey: additional[3].publicKey, amountSol: 0.4, delaySeconds: 0, sellPercent: 0 }
      ]);
    };
    idempotency.getSubmission = () => submission;
    idempotency.setBundleId = (_key, bundleId) => { if (submission) submission.bundleId = bundleId; };
    const createBundle = vi.fn(async (input: any) => {
      expect(input.buyers.map((buyer: { publicKey: string }) => buyer.publicKey)).toEqual(additional.slice(0, 3).map(buyer => buyer.publicKey));
      return { mint: 'Mint', mintSecretKey: 'secret', transactions: [] };
    });
    const submitBundle = vi.fn(async (_bundle, selectedWallets, callbacks) => {
      expect(selectedWallets[0].amountSol).toBe(0);
      expect(selectedWallets).toHaveLength(4);
      callbacks.beforeSend('Mint', ['create', 'buy-1', 'buy-2', 'buy-3']);
      callbacks.onBundleId('bundle-id');
      return { bundleId: 'bundle-id', signatures: submission!.signatures };
    });
    const deployer = createDeployer(testConfig(), {
      pinata: { uploadFile: vi.fn(async (file: File) => file.name === 'metadata.json' ? 'metadata' : 'image') },
      bundleBuilder: { build: createBundle },
      solana: { signAndSend: vi.fn(), submitBundle, checkBundle: vi.fn(async () => 'confirmed') },
      idempotency,
      wallets: { snapshot: () => ({ mode: 'bundle', jitoTipSol: 0.03, wallets: [{ ...wallet(0.1), buyDelaySeconds: 10 }, ...additional] }) }
    });
    await expect(deployer.deploy('creator-delayed-overflow', request)).resolves.toMatchObject({ bundleId: 'bundle-id', buyAmountSol: 0 });
  });
});
