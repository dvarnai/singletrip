const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, index) =>
  index.toString(16).padStart(2, "0"),
);

let lastTimestampMs = -1;
let monotonicSequence = 0;

function byteToHex(bytes: Uint8Array, index: number): string {
  return HEX_TABLE[bytes[index] ?? 0] ?? "00";
}

function writeTimestamp48(bytes: Uint8Array, timestampMs: number): void {
  const high16 = Math.floor(timestampMs / 0x1_0000_0000);
  const low32 = timestampMs >>> 0;
  bytes[0] = (high16 >>> 8) & 0xff;
  bytes[1] = high16 & 0xff;
  bytes[2] = (low32 >>> 24) & 0xff;
  bytes[3] = (low32 >>> 16) & 0xff;
  bytes[4] = (low32 >>> 8) & 0xff;
  bytes[5] = low32 & 0xff;
}

export function generateUuidV7(nowMs: number = Date.now()): string {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new Error("UUIDv7 timestamp must be a non-negative finite number.");
  }

  const randomBytes = new Uint8Array(10);
  globalThis.crypto.getRandomValues(randomBytes);

  let effectiveMs = Math.floor(nowMs);
  const seededSeq = (((randomBytes[0] ?? 0) << 8) | (randomBytes[1] ?? 0)) & 0x07ff;

  if (effectiveMs > lastTimestampMs) {
    lastTimestampMs = effectiveMs;
    monotonicSequence = seededSeq;
  } else {
    effectiveMs = lastTimestampMs;
    monotonicSequence += 1;
    if (monotonicSequence > 0x0fff) {
      lastTimestampMs += 1;
      effectiveMs = lastTimestampMs;
      monotonicSequence = seededSeq;
    }
  }

  const uuidBytes = new Uint8Array(16);
  writeTimestamp48(uuidBytes, effectiveMs);
  uuidBytes[6] = 0x70 | ((monotonicSequence >>> 8) & 0x0f);
  uuidBytes[7] = monotonicSequence & 0xff;
  uuidBytes[8] = 0x80 | ((randomBytes[2] ?? 0) & 0x3f);
  for (let offset = 3; offset < 10; offset += 1) {
    uuidBytes[offset + 6] = randomBytes[offset] ?? 0;
  }

  return (
    `${byteToHex(uuidBytes, 0)}${byteToHex(uuidBytes, 1)}${byteToHex(uuidBytes, 2)}${byteToHex(uuidBytes, 3)}-` +
    `${byteToHex(uuidBytes, 4)}${byteToHex(uuidBytes, 5)}-` +
    `${byteToHex(uuidBytes, 6)}${byteToHex(uuidBytes, 7)}-` +
    `${byteToHex(uuidBytes, 8)}${byteToHex(uuidBytes, 9)}-` +
    `${byteToHex(uuidBytes, 10)}${byteToHex(uuidBytes, 11)}${byteToHex(uuidBytes, 12)}` +
    `${byteToHex(uuidBytes, 13)}${byteToHex(uuidBytes, 14)}${byteToHex(uuidBytes, 15)}`
  );
}
