import { describe, expect, it } from "vitest";
import { generateUuidV7 } from "../../src/index.ts";

const UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

describe("generateUuidV7", () => {
  it("produces RFC 9562 version-7 UUIDs that sort strictly monotonically within the same millisecond", () => {
    const fixedTimestamp = 1_766_580_000_000;
    const generated: string[] = [];
    for (let index = 0; index < 3_000; index += 1) {
      generated.push(generateUuidV7(fixedTimestamp));
    }

    const unique = new Set(generated);
    expect(unique.size).toBe(3_000);

    for (const [index, id] of generated.entries()) {
      expect(id).toMatch(UUID_V7_PATTERN);
      if (index > 0) {
        const previous = generated[index - 1] ?? "";
        expect(id > previous).toBe(true);
      }
    }
  });

  it("rejects negative or non-finite timestamps", () => {
    expect(() => generateUuidV7(-1)).toThrow(/non-negative finite/iu);
    expect(() => generateUuidV7(Number.NaN)).toThrow(/non-negative finite/iu);
  });
});
