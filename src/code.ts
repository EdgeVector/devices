/* The device code: what a device needs to become its node and open what it was granted.
   One token, shown as text and as a QR code. It holds the node's recovery phrase, so it
   is a secret; a code made by `devices grant` carries links only and no phrase. */
import QRCode from 'qrcode';

export const PREFIX = 'lastdb-device-v1.';

export interface CodeDatabase {
  name: string | null;
  role: string;
  /** A LastDB share link (`lastdb-read-v2.`). It names the database id. */
  link: string;
}

export interface DeviceCode {
  v: 1;
  name: string;
  kind: string;
  /** The node's 24-word recovery phrase. Absent on a code that only adds databases. */
  phrase?: string;
  /** On a code with no phrase: the node the links are for. */
  node_key?: string;
  databases: CodeDatabase[];
}

export function encode(code: DeviceCode): string {
  return PREFIX + Buffer.from(JSON.stringify(code), 'utf8').toString('base64url');
}

export function decode(text: string): DeviceCode {
  const token = text.trim();
  if (!token.startsWith(PREFIX)) throw new Error('not a device code');
  const code = JSON.parse(Buffer.from(token.slice(PREFIX.length), 'base64url').toString('utf8'));
  if (code?.v !== 1 || !Array.isArray(code.databases)) throw new Error('not a version 1 device code');
  return code as DeviceCode;
}

/* A QR code a phone camera reads off a terminal. Above the largest QR size the caller
   falls back to the text. */
export async function qr(token: string): Promise<string | null> {
  try {
    return await QRCode.toString(token, { type: 'terminal', small: true, errorCorrectionLevel: 'L' });
  } catch {
    return null;
  }
}
