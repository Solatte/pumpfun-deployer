import { describe, expect, it, vi } from 'vitest';
import { createPinataClient, fileFromBuffer, metadataFile } from '../src/pinata.js';
import { testConfig } from './test-helpers.js';

describe('Pinata Files API', () => {
  it('uploads files through the v3 public Files API and uses data.cid', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(_url).toBe('https://uploads.pinata.cloud/v3/files');
      expect(init?.method).toBe('POST');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer pinata-secret');
      const form = init?.body as FormData;
      expect(form.get('network')).toBe('public');
      expect(form.get('file')).toBeInstanceOf(File);
      return new Response(JSON.stringify({ data: { cid: 'bafy-image' } }), { status: 200 });
    });
    const client = createPinataClient(testConfig(), fetchMock as typeof fetch);
    const uri = await client.uploadFile(fileFromBuffer(new Uint8Array([1, 2, 3]), 'image.png', 'image/png'));
    expect(uri).toBe('https://gateway.example.com/ipfs/bafy-image');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('creates metadata as an application/json File for the same endpoint', async () => {
    const file = metadataFile({ name: 'Example', image: 'https://gateway/image' });
    expect(file.name).toBe('metadata.json');
    expect(file.type).toBe('application/json');
    expect(await file.text()).toContain('"name":"Example"');
  });
});
