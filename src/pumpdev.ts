import type { Config } from './config.js';

type PumpDevResponse = { transaction?: string; mint?: string; mintSecretKey?: string; error?: string };

export type PumpDevClient = {
  createToken(payload: Record<string, unknown>): Promise<Required<PumpDevResponse>>;
};

export function createPumpDevClient(config: Config, fetchImpl: typeof fetch = fetch): PumpDevClient {
  return {
    async createToken(payload) {
      const response = await fetchImpl(`${config.PUMPDEV_API_URL}/api/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const result = (await response.json().catch(() => ({}))) as PumpDevResponse;
      if (!response.ok || !result.transaction || !result.mint || !result.mintSecretKey) {
        const detail = typeof result.error === 'string' ? `: ${result.error}` : '';
        throw new Error(`PumpDev create failed (${response.status})${detail}`);
      }
      return result as Required<PumpDevResponse>;
    }
  };
}
