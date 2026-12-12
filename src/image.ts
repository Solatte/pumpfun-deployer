import { Buffer } from 'node:buffer';
import type { Config } from './config.js';

const supportedMimeTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export type DecodedImage = { buffer: Buffer; mimeType: string; filename: string };

export function decodeImage(input: string, explicitMimeType: string | undefined, config: Config): DecodedImage {
  const dataUri = input.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/);
  const mimeType = dataUri?.[1] ?? explicitMimeType;
  const encoded = dataUri?.[2] ?? input;
  if (!mimeType || !supportedMimeTypes.has(mimeType)) throw new Error('imageBase64 must be a supported image and imageMimeType is required for raw base64');
  if (!/^[A-Za-z0-9+/=\s]+$/.test(encoded)) throw new Error('imageBase64 is not valid base64');
  const buffer = Buffer.from(encoded.replace(/\s/g, ''), 'base64');
  if (buffer.length === 0) throw new Error('imageBase64 is empty');
  if (buffer.length > config.MAX_IMAGE_BYTES) throw new Error(`image exceeds MAX_IMAGE_BYTES (${config.MAX_IMAGE_BYTES})`);
  const extension = mimeType.split('/')[1].replace('jpeg', 'jpg');
  return { buffer, mimeType, filename: `token-image.${extension}` };
}
