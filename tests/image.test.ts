import { describe, expect, it } from 'vitest';
import { decodeImage } from '../src/image.js';
import { testConfig } from './test-helpers.js';

describe('base64 image handling', () => {
  it('decodes a data URI', () => {
    const image = decodeImage('data:image/png;base64,aGVsbG8=', undefined, testConfig());
    expect(image.mimeType).toBe('image/png');
    expect(image.filename).toBe('token-image.png');
    expect(image.buffer.toString()).toBe('hello');
  });

  it('accepts raw base64 with an explicit MIME type', () => {
    const image = decodeImage('aGVsbG8=', 'image/jpeg', testConfig());
    expect(image.filename).toBe('token-image.jpg');
  });

  it('rejects unsupported or oversized images', () => {
    expect(() => decodeImage('aGVsbG8=', 'text/plain', testConfig())).toThrow();
    expect(() => decodeImage('aGVsbG8=', 'image/png', testConfig({ MAX_IMAGE_BYTES: 2 }))).toThrow('MAX_IMAGE_BYTES');
  });
});
