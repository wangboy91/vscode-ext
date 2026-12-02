export interface DiffHunk {
  id: number;
  type: 'equal' | 'change';
  leftStart: number; // 0-based line index in left (working tree)
  leftLines: string[];
  rightStart: number; // 0-based line index in right (target ref)
  rightLines: string[];
}

export interface ThreeWayRegion {
  id: number;
  type: 'common' | 'ours-only' | 'theirs-only' | 'conflict';
  oursStart: number;
  oursLines: string[];
  theirsStart: number;
  theirsLines: string[];
  resultLines: string[];
  resolved: boolean;
  resolution?: 'ours' | 'theirs' | 'both-ours-first' | 'both-theirs-first' | 'none' | 'manual';
}

export function splitLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  return text.replace(/\r\n/g, '\n').split('\n');
}

/**
 * Line-based LCS diff producing aligned hunks (equal or change).
 * Optimized with common prefix/suffix trimming so large files stay fast.
 */
export function computeDiffHunks(leftText: string, rightText: string): DiffHunk[] {
  const left = splitLines(leftText);
  const right = splitLines(rightText);

  let prefix = 0;
  const minLen = Math.min(left.length, right.length);
  while (prefix < minLen && left[prefix] === right[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midLeft = left.slice(prefix, left.length - suffix);
  const midRight = right.slice(prefix, right.length - suffix);

  const ops: Array<{ type: 'equal' | 'delete' | 'insert'; line: string }> = [];

  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', line: left[i] });
  }

  // Fallback for huge middle regions to prevent O(N*M) memory blowup
  if (midLeft.length * midRight.length > 2_500_000) {
    for (const l of midLeft) {
      ops.push({ type: 'delete', line: l });
    }
    for (const r of midRight) {
      ops.push({ type: 'insert', line: r });
    }
  } else {
    const n = midLeft.length;
    const m = midRight.length;
    const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));

    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (midLeft[i] === midRight[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midLeft[i] === midRight[j]) {
        ops.push({ type: 'equal', line: midLeft[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'delete', line: midLeft[i] });
        i++;
      } else {
        ops.push({ type: 'insert', line: midRight[j] });
        j++;
      }
    }
    while (i < n) {
      ops.push({ type: 'delete', line: midLeft[i++] });
    }
    while (j < m) {
      ops.push({ type: 'insert', line: midRight[j++] });
    }
  }

  for (let i = left.length - suffix; i < left.length; i++) {
    ops.push({ type: 'equal', line: left[i] });
  }

  // Group ops into hunks
  const hunks: DiffHunk[] = [];
  let leftIdx = 0;
  let rightIdx = 0;
  let hunkId = 0;
  let k = 0;

  while (k < ops.length) {
    if (ops[k].type === 'equal') {
      const startL = leftIdx;
      const startR = rightIdx;
      const lines: string[] = [];
      while (k < ops.length && ops[k].type === 'equal') {
        lines.push(ops[k].line);
        leftIdx++;
        rightIdx++;
        k++;
      }
      hunks.push({
        id: hunkId++,
        type: 'equal',
        leftStart: startL,
        leftLines: lines,
        rightStart: startR,
        rightLines: [...lines]
      });
    } else {
      const startL = leftIdx;
      const startR = rightIdx;
      const lLines: string[] = [];
      const rLines: string[] = [];
      while (k < ops.length && ops[k].type !== 'equal') {
        if (ops[k].type === 'delete') {
          lLines.push(ops[k].line);
          leftIdx++;
        } else {
          rLines.push(ops[k].line);
          rightIdx++;
        }
        k++;
      }
      hunks.push({
        id: hunkId++,
        type: 'change',
        leftStart: startL,
        leftLines: lLines,
        rightStart: startR,
        rightLines: rLines
      });
    }
  }

  return hunks;
}

/**
 * Build 3-way merge regions from ours, theirs, and optional base / working content.
 * If working file has Git conflict markers, we parse directly to preserve exact conflict boundaries;
 * otherwise we diff ours vs theirs into aligned common & conflict regions.
 */
export function computeThreeWayRegions(
  oursText: string,
  theirsText: string,
  workingText: string
): ThreeWayRegion[] {
  const hasMarkers =
    workingText.includes('<<<<<<<') &&
    workingText.includes('=======') &&
    workingText.includes('>>>>>>>');

  if (hasMarkers) {
    return buildRegionsFromConflictMarkers(workingText);
  }

  const hunks = computeDiffHunks(oursText, theirsText);
  return hunks.map((h, idx) => {
    if (h.type === 'equal') {
      return {
        id: idx,
        type: 'common',
        oursStart: h.leftStart,
        oursLines: h.leftLines,
        theirsStart: h.rightStart,
        theirsLines: h.rightLines,
        resultLines: [...h.leftLines],
        resolved: true
      };
    }
    return {
      id: idx,
      type: 'conflict',
      oursStart: h.leftStart,
      oursLines: h.leftLines,
      theirsStart: h.rightStart,
      theirsLines: h.rightLines,
      resultLines: [...h.leftLines],
      resolved: false
    };
  });
}

function buildRegionsFromConflictMarkers(workingText: string): ThreeWayRegion[] {
  const lines = splitLines(workingText);
  const regions: ThreeWayRegion[] = [];
  let regionId = 0;
  let oursLine = 0;
  let theirsLine = 0;
  let i = 0;

  while (i < lines.length) {
    if (lines[i].startsWith('<<<<<<<')) {
      const startO = oursLine;
      const startT = theirsLine;
      const oursLines: string[] = [];
      const theirsLines: string[] = [];
      i++; // skip <<<<<<<
      let inTheirs = false;
      let inBase = false;

      while (i < lines.length && !lines[i].startsWith('>>>>>>>')) {
        if (lines[i].startsWith('|||||||')) {
          inBase = true;
          i++;
          continue;
        }
        if (lines[i].startsWith('=======')) {
          inBase = false;
          inTheirs = true;
          i++;
          continue;
        }
        if (!inBase) {
          if (!inTheirs) {
            oursLines.push(lines[i]);
            oursLine++;
          } else {
            theirsLines.push(lines[i]);
            theirsLine++;
          }
        }
        i++;
      }
      if (i < lines.length && lines[i].startsWith('>>>>>>>')) {
        i++; // skip >>>>>>>
      }

      regions.push({
        id: regionId++,
        type: 'conflict',
        oursStart: startO,
        oursLines,
        theirsStart: startT,
        theirsLines,
        resultLines: [],
        resolved: false
      });
    } else {
      const startO = oursLine;
      const startT = theirsLine;
      const commonLines: string[] = [];
      while (i < lines.length && !lines[i].startsWith('<<<<<<<')) {
        commonLines.push(lines[i]);
        oursLine++;
        theirsLine++;
        i++;
      }
      regions.push({
        id: regionId++,
        type: 'common',
        oursStart: startO,
        oursLines: commonLines,
        theirsStart: startT,
        theirsLines: [...commonLines],
        resultLines: [...commonLines],
        resolved: true
      });
    }
  }

  return regions;
}
