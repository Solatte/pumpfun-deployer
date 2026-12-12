import type { Config } from './config.js';

type PinataResponse = { data?: { cid?: string } };

export type PinataClient = {
  uploadFile(file: File): Promise<string>;
};

export function createPinataClient(config: Config, fetchImpl: typeof fetch = fetch): PinataClient {
  return {
    async uploadFile(file) {
      const form = new FormData();
      form.append('file', file);
      form.append('network', 'public');
      const response = await fetchImpl('https://uploads.pinata.cloud/v3/files', {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.PINATA_JWT}` },
        body: form
      });
      const payload = (await response.json().catch(() => ({}))) as PinataResponse;
      const cid = payload.data?.cid;
      if (!response.ok || !cid) throw new Error(`Pinata upload failed (${response.status})`);
      return `${config.PINATA_GATEWAY}/${cid}`;
    }
  };
}

export function fileFromBuffer(buffer: Uint8Array, filename: string, mimeType: string): File {
  const arrayBuffer = new ArrayBuffer(buffer.byteLength);
  new Uint8Array(arrayBuffer).set(buffer);
  return new File([arrayBuffer], filename, { type: mimeType });
}

export function metadataFile(metadata: unknown): File {
  return fileFromBuffer(Buffer.from(JSON.stringify(metadata)), 'metadata.json', 'application/json');
}
