/* A device's node key. LastDB recovery phrase version 0: the 24 English BIP-39 words are
   the 32-byte node seed, and the node key is the Ed25519 public key of that seed
   (lastdb contracts/portable_formats/src/recovery.rs). */
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

export function nodeKey(seed: Uint8Array): string {
  if (seed.length !== 32) throw new Error('a node seed is 32 bytes');
  const secret = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519, Buffer.from(seed)]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(secret).export({ format: 'der', type: 'spki' });
  return Buffer.from(spki.subarray(spki.length - 32)).toString('hex');
}

export function phrase(seed: Uint8Array): string {
  return entropyToMnemonic(seed, wordlist);
}

/* A new key for one device. The seed stays in memory: the caller shows it once, as words or as base64url,
   and stores only the public node key. */
export function mint(): { phrase: string; seed: string; nodeKey: string } {
  const seed = randomBytes(32);
  try {
    return { phrase: phrase(seed), seed: seed.toString('base64url'), nodeKey: nodeKey(seed) };
  } finally {
    seed.fill(0);
  }
}
