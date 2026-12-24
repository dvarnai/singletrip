import type { DecodedSourceMapAnchor } from "./types/decoded-source-map-anchor.ts";
import type { SourceMapV3 } from "./types/source-map-v3.ts";
import type { TextEditPatch } from "./types/text-edit-patch.ts";

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function encodeVlq(value: number): string {
  let vlq = value < 0 ? (-value << 1) | 1 : value << 1;
  let encoded = "";
  do {
    let digit = vlq & 0x1f;
    vlq >>>= 5;
    if (vlq > 0) {
      digit |= 0x20;
    }
    encoded += BASE64_CHARS[digit] ?? "A";
  } while (vlq > 0);
  return encoded;
}

export function decodeVlqSegment(segment: string): readonly number[] {
  const values: number[] = [];
  let index = 0;
  while (index < segment.length) {
    let vlq = 0;
    let shift = 0;
    let continuation = true;
    while (continuation && index < segment.length) {
      const charCode = BASE64_CHARS.indexOf(segment[index] ?? "");
      if (charCode < 0) {
        return values;
      }
      index += 1;
      continuation = (charCode & 0x20) !== 0;
      vlq += (charCode & 0x1f) << shift;
      shift += 5;
    }
    const isNegative = (vlq & 1) === 1;
    const magnitude = vlq >>> 1;
    values.push(isNegative ? -magnitude : magnitude);
  }
  return values;
}

export function decodeSourceMapLines(
  map: SourceMapV3,
): readonly (readonly DecodedSourceMapAnchor[])[] {
  const rawLines = map.mappings.split(";");
  const result: DecodedSourceMapAnchor[][] = [];
  let sourceIdx = 0;
  let origLine = 0;
  let origCol = 0;

  for (const rawLine of rawLines) {
    const lineAnchors: DecodedSourceMapAnchor[] = [];
    let genCol = 0;
    if (rawLine.length > 0) {
      for (const seg of rawLine.split(",")) {
        const fields = decodeVlqSegment(seg);
        if (fields.length >= 4) {
          genCol += fields[0] ?? 0;
          sourceIdx += fields[1] ?? 0;
          origLine += fields[2] ?? 0;
          origCol += fields[3] ?? 0;
          lineAnchors.push({ genCol, sourceIdx, origLine, origCol });
        }
      }
    }
    result.push(lineAnchors);
  }
  return result;
}

function encodeAnchorLines(
  lines: readonly (readonly DecodedSourceMapAnchor[])[],
): string {
  let prevSourceIdx = 0;
  let prevOrigLine = 0;
  let prevOrigCol = 0;
  const encodedLines: string[] = [];

  for (const lineAnchors of lines) {
    let prevGenCol = 0;
    const segs: string[] = [];
    for (const anchor of lineAnchors) {
      const seg =
        encodeVlq(anchor.genCol - prevGenCol) +
        encodeVlq(anchor.sourceIdx - prevSourceIdx) +
        encodeVlq(anchor.origLine - prevOrigLine) +
        encodeVlq(anchor.origCol - prevOrigCol);
      segs.push(seg);
      prevGenCol = anchor.genCol;
      prevSourceIdx = anchor.sourceIdx;
      prevOrigLine = anchor.origLine;
      prevOrigCol = anchor.origCol;
    }
    encodedLines.push(segs.join(","));
  }
  return encodedLines.join(";");
}

function computeLineStartOffsets(text: string): readonly number[] {
  const starts = [0];
  for (let idx = 0; idx < text.length; idx += 1) {
    if (text[idx] === "\n") {
      starts.push(idx + 1);
    }
  }
  return starts;
}

function locateLineAndColumn(
  lineStarts: readonly number[],
  offset: number,
): { readonly line: number; readonly column: number } {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const start = lineStarts[mid] ?? 0;
    if (start <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const line = Math.max(0, high);
  return { line, column: offset - (lineStarts[line] ?? 0) };
}

function leadingIndentLength(lineText: string): number {
  let idx = 0;
  while (idx < lineText.length && (lineText[idx] === " " || lineText[idx] === "\t")) {
    idx += 1;
  }
  return idx < lineText.length ? idx : 0;
}

export function buildPatchedSourceMap(options: {
  readonly originalCode: string;
  readonly patches: readonly TextEditPatch[];
  readonly fileName: string;
}): SourceMapV3 {
  const { originalCode, patches, fileName } = options;
  const ascPatches = [...patches].sort((a, b) => a.start - b.start);
  const origLineStarts = computeLineStartOffsets(originalCode);
  const origLines = originalCode.split("\n");
  const lines: DecodedSourceMapAnchor[][] = [[]];
  let genLine = 0;
  let genCol = 0;

  const ensureLine = (lineIdx: number): DecodedSourceMapAnchor[] => {
    while (lines.length <= lineIdx) {
      lines.push([]);
    }
    return lines[lineIdx] ?? [];
  };

  const pushAnchor = (gLine: number, gCol: number, oLine: number, oCol: number): void => {
    const clampedOrigLine = Math.max(0, Math.min(origLines.length - 1, oLine));
    const bucket = ensureLine(gLine);
    const last = bucket.at(-1);
    if (last?.genCol === gCol) {
      bucket[bucket.length - 1] = {
        genCol: gCol,
        sourceIdx: 0,
        origLine: clampedOrigLine,
        origCol: Math.max(0, oCol),
      };
      return;
    }
    bucket.push({
      genCol: gCol,
      sourceIdx: 0,
      origLine: clampedOrigLine,
      origCol: Math.max(0, oCol),
    });
  };

  const appendUnpatchedSlice = (fromOffset: number, toOffset: number): void => {
    if (toOffset <= fromOffset) {
      return;
    }
    const slice = originalCode.slice(fromOffset, toOffset);
    const startPos = locateLineAndColumn(origLineStarts, fromOffset);
    pushAnchor(genLine, genCol, startPos.line, startPos.column);
    const pieces = slice.split("\n");
    genCol += (pieces[0] ?? "").length;
    for (let idx = 1; idx < pieces.length; idx += 1) {
      genLine += 1;
      genCol = 0;
      const piece = pieces[idx] ?? "";
      const targetOrigLine = startPos.line + idx;
      pushAnchor(genLine, 0, targetOrigLine, 0);
      const indent = leadingIndentLength(piece);
      if (indent > 0) {
        pushAnchor(genLine, indent, targetOrigLine, indent);
      }
      genCol = piece.length;
    }
  };

  let cursor = 0;
  for (const patch of ascPatches) {
    appendUnpatchedSlice(cursor, patch.start);
    const fallbackPos = locateLineAndColumn(origLineStarts, patch.start);
    const repPieces = patch.replacement.split("\n");

    const firstMapped = patch.lineMappings
      ? (patch.lineMappings[0] ?? null)
      : fallbackPos.line;
    if (firstMapped !== null) {
      const firstOrigCol = patch.lineMappings ? 0 : fallbackPos.column;
      pushAnchor(genLine, genCol, firstMapped, firstOrigCol);
    }
    genCol += (repPieces[0] ?? "").length;

    for (let idx = 1; idx < repPieces.length; idx += 1) {
      genLine += 1;
      genCol = 0;
      const piece = repPieces[idx] ?? "";
      const mappedOrig = patch.lineMappings
        ? (patch.lineMappings[idx] ?? null)
        : fallbackPos.line;
      if (mappedOrig !== null) {
        pushAnchor(genLine, 0, mappedOrig, 0);
        const gIndent = leadingIndentLength(piece);
        if (gIndent > 0) {
          const oIndent = leadingIndentLength(origLines[mappedOrig] ?? "");
          pushAnchor(genLine, gIndent, mappedOrig, oIndent);
        }
      }
      genCol = piece.length;
    }

    cursor = patch.end;
  }

  appendUnpatchedSlice(cursor, originalCode.length);

  return {
    version: 3,
    file: fileName,
    sources: [fileName],
    sourcesContent: [originalCode],
    names: [],
    mappings: encodeAnchorLines(lines),
  };
}

export function composeV3SourceMaps(
  upstream: SourceMapV3,
  downstream: SourceMapV3,
): SourceMapV3 {
  const upstreamLines = decodeSourceMapLines(upstream);
  const downstreamLines = decodeSourceMapLines(downstream);
  const composedLines: DecodedSourceMapAnchor[][] = [];

  for (const downLine of downstreamLines) {
    const outAnchors: DecodedSourceMapAnchor[] = [];
    for (const downAnchor of downLine) {
      const upCandidates = upstreamLines[downAnchor.origLine];
      if (!upCandidates || upCandidates.length === 0) {
        continue;
      }
      let best = upCandidates[0];
      for (const cand of upCandidates) {
        if (cand.genCol <= downAnchor.origCol) {
          best = cand;
        } else {
          break;
        }
      }
      if (best) {
        const colDelta = Math.max(0, downAnchor.origCol - best.genCol);
        outAnchors.push({
          genCol: downAnchor.genCol,
          sourceIdx: 0,
          origLine: best.origLine,
          origCol: best.origCol + colDelta,
        });
      }
    }
    composedLines.push(outAnchors);
  }

  return {
    version: 3,
    ...(downstream.file
      ? { file: downstream.file }
      : upstream.file
        ? { file: upstream.file }
        : {}),
    sources: [...upstream.sources],
    ...(upstream.sourcesContent ? { sourcesContent: [...upstream.sourcesContent] } : {}),
    names: [],
    mappings: encodeAnchorLines(composedLines),
  };
}

export function encodeInlineSourceMapComment(map: SourceMapV3): string {
  const base64 = Buffer.from(JSON.stringify(map), "utf8").toString("base64");
  return `//# sourceMappingURL=data:application/json;charset=utf-8;base64,${base64}`;
}
