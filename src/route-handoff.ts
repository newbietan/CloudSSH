import { isHostKeyFingerprint } from './known-hosts-schema';
import {
  getCipherSpec,
  getMacAlgorithmsForCipher,
  getMacSpec,
  normalizeHostKeyType,
  SUPPORTED_ENCRYPTION_ALGORITHMS,
} from './ssh/algorithms';
import { concat, encodeString, encodeUint32, readUint32 } from './ssh/utils';
import type { SessionKeys } from './types';

// Leave room for the SSH identification, algorithm names and keys inside sealRoutePacket.
export const MAX_ROUTE_TAIL_BYTES = 64 * 1024;
const VERSION = 1;

interface RouteHandoff {
  sendSequence: number;
  receiveSequence: number;
  peerVersion: string;
  fingerprint: string;
  hostKeyType: string;
  cipherC2S: string;
  cipherS2C: string;
  macC2S: string;
  macS2C: string;
  keys: SessionKeys;
  tail: Uint8Array;
}

// Only the first, unused IVs and the negotiated key widths from the *second* KEX.
// Keep secret fields binary so the entire transfer buffer can be erased after sealing.
export function encodeRouteHandoff(state: RouteHandoff): Uint8Array {
  const { keys, cipherC2S, cipherS2C, tail } = state;
  const tx = getCipherSpec(cipherC2S);
  const rx = getCipherSpec(cipherS2C);
  if (tail.length > MAX_ROUTE_TAIL_BYTES) throw new Error('SSH route tail too large');
  return concat(
    Uint8Array.of(VERSION),
    encodeUint32(state.sendSequence),
    encodeUint32(state.receiveSequence),
    encodeString(state.peerVersion),
    encodeString(state.fingerprint),
    encodeString(state.hostKeyType),
    encodeString(cipherC2S),
    encodeString(cipherS2C),
    encodeString(state.macC2S),
    encodeString(state.macS2C),
    encodeUint32(tail.length),
    keys.sessionID,
    keys.ivClientToServer,
    keys.ivServerToClient,
    keys.encKeyClientToServer.subarray(0, tx.keyLength),
    keys.encKeyServerToClient.subarray(0, rx.keyLength),
    tx.aead ? new Uint8Array() : keys.integrityKeyC2S,
    rx.aead ? new Uint8Array() : keys.integrityKeyS2C,
    tail
  );
}

/** Key views borrow the input until WebCrypto import. Only session ID and ciphertext survive. */
export function decodeRouteHandoff(data: Uint8Array, expectedFingerprint?: string): RouteHandoff {
  let offset = 0;
  const take = (length: number) => {
    if (length > data.length - offset) throw new Error('Truncated SSH route handoff');
    offset += length;
    return data.subarray(offset - length, offset);
  };
  const uint32 = () => readUint32(take(4), 0);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const text = () => {
    const length = uint32();
    if (length > 255) throw new Error('Invalid SSH route field');
    return decoder.decode(take(length));
  };
  if (data.length > MAX_ROUTE_TAIL_BYTES + 2048 || take(1)[0] !== VERSION) {
    throw new Error('Invalid SSH route handoff');
  }
  const sendSequence = uint32();
  const receiveSequence = uint32();
  const peerVersion = text();
  const fingerprint = text();
  const hostKeyType = normalizeHostKeyType(text());
  const cipherC2S = text();
  const cipherS2C = text();
  const macC2S = text();
  const macS2C = text();
  const tailLength = uint32();
  if (
    !isHostKeyFingerprint(expectedFingerprint) ||
    fingerprint !== expectedFingerprint ||
    !hostKeyType ||
    !/^SSH-[^\r\n\0]+$/.test(peerVersion) ||
    tailLength > MAX_ROUTE_TAIL_BYTES ||
    !SUPPORTED_ENCRYPTION_ALGORITHMS.includes(cipherC2S) ||
    !SUPPORTED_ENCRYPTION_ALGORITHMS.includes(cipherS2C) ||
    !getMacAlgorithmsForCipher(cipherC2S).includes(macC2S) ||
    !getMacAlgorithmsForCipher(cipherS2C).includes(macS2C)
  ) {
    throw new Error('Invalid SSH route parameters');
  }

  const tx = getCipherSpec(cipherC2S);
  const rx = getCipherSpec(cipherS2C);
  const keys = {
    sessionID: new Uint8Array(take(32)), // Both supported KEX algorithms use SHA-256.
    ivClientToServer: take(tx.ivLength),
    ivServerToClient: take(rx.ivLength),
    encKeyClientToServer: take(tx.keyLength),
    encKeyServerToClient: take(rx.keyLength),
    integrityKeyC2S: take(tx.aead ? 0 : getMacSpec(macC2S).keyLength),
    integrityKeyS2C: take(rx.aead ? 0 : getMacSpec(macS2C).keyLength),
  };
  const tail = new Uint8Array(take(tailLength));
  if (offset !== data.length) throw new Error('Trailing SSH route data');
  return {
    sendSequence,
    receiveSequence,
    peerVersion,
    fingerprint,
    hostKeyType,
    cipherC2S,
    cipherS2C,
    macC2S,
    macS2C,
    keys,
    tail,
  };
}
