import { createHmac, timingSafeEqual } from 'node:crypto';
import { Errors } from '../../lib/errors.js';

export interface ParsedSignatureHeader {
  timestamp: number;
  v1: string;
}

export function parseSignatureHeader(header: string | undefined): ParsedSignatureHeader {
  if (!header || typeof header !== 'string') {
    throw Errors.invalidSignature('Missing X-Signature header');
  }

  const parts = header.split(',').map((p) => p.trim());
  let tStr: string | undefined;
  let v1: string | undefined;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') tStr = val;
    if (key === 'v1') v1 = val;
  }

  if (!tStr || !v1 || !/^\d+$/.test(tStr) || !/^[0-9a-fA-F]+$/.test(v1)) {
    throw Errors.invalidSignature(
      'Malformed X-Signature header. Expected t=<unix seconds>,v1=<hex HMAC-SHA256>'
    );
  }

  return { timestamp: Number(tStr), v1: v1.toLowerCase() };
}

export function computeWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: string
): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

export function verifyWebhookSignature(params: {
  header: string | undefined;
  rawBody: string;
  secret: string;
  toleranceSeconds: number;
  nowEpochSeconds?: number;
}): { timestamp: number } {
  const parsed = parseSignatureHeader(params.header);
  const now = params.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
  const skew = Math.abs(now - parsed.timestamp);

  if (skew > params.toleranceSeconds) {
    throw Errors.invalidSignature(
      'Webhook timestamp outside allowed tolerance window (possible replay)',
      {
        skew_seconds: skew,
        tolerance_seconds: params.toleranceSeconds,
      }
    );
  }

  const expectedHex = computeWebhookSignature(params.secret, parsed.timestamp, params.rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(parsed.v1, 'hex');

  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    throw Errors.invalidSignature('Webhook signature verification failed');
  }

  return { timestamp: parsed.timestamp };
}
