import type { Config } from './config.js';

type PumpDevResponse = { transaction?: string; mint?: string; mintSecretKey?: string; error?: string };
export type BundleResponse = { mint: string; mintSecretKey: string; transactions: { transaction: string; signers: string[]; type: string; publicKey?: string; error?: string | null }[] };

export type PumpDevClient = {
  createToken(payload: Record<string, unknown>): Promise<Required<PumpDevResponse>>;
  createBundle(payload: Record<string, unknown>): Promise<BundleResponse>;
  createSell(payload: Record<string, unknown>): Promise<Uint8Array>;
  createTrade(payload: Record<string, unknown>): Promise<Uint8Array>;
};

export function createPumpDevClient(config: Config, fetchImpl: typeof fetch = fetch): PumpDevClient {
  const post = async (endpoint: string, payload: Record<string, unknown>) => {
    const response = await fetchImpl(`${config.PUMPDEV_API_URL}${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const result = (await response.json().catch(() => ({}))) as PumpDevResponse & Partial<BundleResponse>;
    if (!response.ok) throw new Error(`PumpDev request failed (${response.status})`);
    return result;
  };
  return {
    async createToken(payload) {
      const result = await post('/api/create', payload);
      if (!result.transaction || !result.mint || !result.mintSecretKey) throw new Error('PumpDev create response is incomplete');
      return result as Required<PumpDevResponse>;
    },
    async createBundle(payload) {
      const result = await post('/api/create-bundle', payload);
      if (!result.mint || !result.mintSecretKey || !Array.isArray(result.transactions) || result.transactions.length < 2 || result.transactions.length > 5 || result.transactions.some(tx => !tx.transaction || !Array.isArray(tx.signers) || tx.error)) throw new Error('PumpDev bundle response is incomplete');
      return result as BundleResponse;
    },
    async createTrade(payload) {
      const response = await fetchImpl(`${config.PUMPDEV_API_URL}/api/trade-local`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      if (!response.ok) throw new Error(`PumpDev trade build failed (${response.status})`);
      return new Uint8Array(await response.arrayBuffer());
    },
    async createSell(payload) {
      const response = await fetchImpl(`${config.PUMPDEV_API_URL}/api/trade-local`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      if (!response.ok) throw new Error(`PumpDev sell build failed (${response.status})`);
      return new Uint8Array(await response.arrayBuffer());
    }
  };
}
