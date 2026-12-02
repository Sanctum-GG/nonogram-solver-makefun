// Nonogram solver — original implementation, written from scratch.
//
// Approach:
//   * Line solving by dynamic programming: for one line (row or column) with
//     known cells, a forward pass and a backward pass over "first j blocks in
//     the first i cells" decide, for every cell, whether it can be filled and
//     whether it can be empty in any placement consistent with the clue.
//     Cells forced to one value in every placement are fixed.
//   * Constraint propagation: forced cells are queued across rows/columns
//     until a fixed point is reached.
//   * Search: depth-first backtracking over single cells. Each node first
//     settles the grid with probing — every unknown cell is tried both
//     ways, a value that contradicts is ruled out, and cells both trials
//     agree on are forced — then branches on the first unknown cell of
//     the line with the fewest unknown cells, filled first.
//   * Determinism: the search is budgeted only by work counts (line
//     solves), never by the wall clock, and every choice follows a fixed
//     order, so two runs on the same input produce byte-identical output.
//
// Usage: node main.ts
//   Reads  MAKEFUN_INPUT_DIR  (default /input)  — <id>/puzzle.txt per set.
//   Writes MAKEFUN_OUTPUT_DIR (default /output) — <id>/solution.txt per set.
//   solution.txt: one line per row, '#' filled, '.' empty, newline per line.
//
// No dependencies, no I/O outside the input/output directories, no clock,
// no randomness.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 2;
const EMPTY = 0;
const FILLED = 1;

// ---------------------------------------------------------------------------
// Puzzle parsing
// ---------------------------------------------------------------------------

function parsePuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].trim().split(/\s+/).map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  const rows = [];
  const cols = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y]));
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x]));
  return { width, height, rows, cols };
}

// ---------------------------------------------------------------------------
// Per-line dynamic programming over block placements.
// Buffers are reused across calls; all sizes are bounded by the puzzle.
// ---------------------------------------------------------------------------

class LineDP {
  constructor(maxN, maxK) {
    const cells = (maxN + 1) * (maxK + 1);
    this.f = new Uint8Array(cells); // forward feasibility
    this.g = new Uint8Array(cells); // backward feasibility
    this.cnt = new Uint32Array(cells); // placement counts (capped)
    this.prefEmpty = new Uint16Array(maxN + 1);
    this.canFill = new Uint8Array(maxN);
    this.out = new Uint8Array(maxN); // forced values per cell
  }

  // Force every cell of the line that is the same in all consistent
  // placements. Returns -1 on contradiction, else 0. Results in this.out:
  // EMPTY / FILLED / UNKNOWN per cell.
  solve(clue, known, n) {
    const k = clue.length;
    const W = k + 1;
    const f = this.f;
    const g = this.g;
    // Forward: f[i*W+j] = first j blocks fit in the first i cells.
    f[0] = 1;
    for (let j = 1; j <= k; j++) f[j] = 0;
    for (let i = 1; i <= n; i++) {
      const base = i * W;
      const prev = (i - 1) * W;
      f[base] = f[prev] && known[i - 1] !== FILLED ? 1 : 0;
      for (let j = 1; j <= k; j++) {
        let v = 0;
        if (known[i - 1] !== FILLED && f[prev + j]) v = 1;
        if (!v) {
          const len = clue[j - 1];
          const s = i - len;
          if (s >= 0) {
            let ok = 1;
            for (let t = s; t < i; t++) {
              if (known[t] === EMPTY) { ok = 0; break; }
            }
            if (ok) {
              if (s === 0) v = f[j - 1];
              else if (known[s - 1] !== FILLED) v = f[(s - 1) * W + (j - 1)];
            }
          }
        }
        f[base + j] = v;
      }
    }
    if (!f[n * W + k]) return -1;
    // Backward: g[i*W+j] = blocks j..k-1 fit in cells [i, n).
    g[n * W + k] = 1;
    for (let j = 0; j < k; j++) g[n * W + j] = 0;
    for (let i = n - 1; i >= 0; i--) {
      const base = i * W;
      const next = (i + 1) * W;
      g[base + k] = g[next + k] && known[i] !== FILLED ? 1 : 0;
      for (let j = k - 1; j >= 0; j--) {
        let v = 0;
        if (known[i] !== FILLED && g[next + j]) v = 1;
        if (!v) {
          const len = clue[j];
          const e = i + len;
          if (e <= n) {
            let ok = 1;
            for (let t = i; t < e; t++) {
              if (known[t] === EMPTY) { ok = 0; break; }
            }
            if (ok) {
              if (e === n) v = g[n * W + (j + 1)];
              else if (known[e] !== FILLED) v = g[(e + 1) * W + (j + 1)];
            }
          }
        }
        g[base + j] = v;
      }
    }
    // Prefix counts of known-empty cells, for O(1) block-range checks.
    const pe = this.prefEmpty;
    pe[0] = 0;
    for (let i = 0; i < n; i++) pe[i + 1] = pe[i] + (known[i] === EMPTY ? 1 : 0);
    // Cells coverable by some valid placement of some block.
    const cf = this.canFill;
    cf.fill(0, 0, n);
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      for (let s = 0; s + len <= n; s++) {
        const e = s + len;
        if (pe[e] - pe[s] > 0) continue;
        if (s > 0 && known[s - 1] === FILLED) continue;
        if (!f[(s === 0 ? 0 : s - 1) * W + j]) continue;
        if (e < n && known[e] === FILLED) continue;
        if (!g[(e === n ? n : e + 1) * W + (j + 1)]) continue;
        for (let t = s; t < e; t++) cf[t] = 1;
      }
    }
    // Decide each cell.
    const out = this.out;
    for (let i = 0; i < n; i++) {
      let canEmpty = 0;
      if (known[i] !== FILLED) {
        for (let j = 0; j <= k; j++) {
          if (f[i * W + j] && g[(i + 1) * W + j]) { canEmpty = 1; break; }
        }
      }
      const canF = cf[i];
      if (!canEmpty && !canF) return -1;
      out[i] = canF ? (canEmpty ? UNKNOWN : FILLED) : EMPTY;
    }
    return 0;
  }

}

// ---------------------------------------------------------------------------
// Whole-puzzle solver: propagation + depth-first search.
// ---------------------------------------------------------------------------

class PuzzleSolver {
  constructor(puzzle) {
    this.W = puzzle.width;
    this.H = puzzle.height;
    this.rowClues = puzzle.rows;
    this.colClues = puzzle.cols;
    let maxK = 0;
    for (const c of puzzle.rows) maxK = Math.max(maxK, c.length);
    for (const c of puzzle.cols) maxK = Math.max(maxK, c.length);
    this.dp = new LineDP(Math.max(this.W, this.H), maxK);
    this.colKnown = new Uint8Array(this.H);
    this.changedBuf = []; // cells propagate() set, newest call only
    this.nodes = 0;
    this.work = 0; // line solves run (the deterministic work unit)
    this.workBudget = 400000;
    this.exhausted = false;
  }

  // Propagate forced cells to a fixed point. Returns 1 solved, 0 stalled
  // with unknowns left, -1 contradiction. Mutates grid in place.
  // `seed` lists the lines to start from (null = all lines); a child node
  // seeds only the lines crossing cells its branch changed, since the rest
  // of the grid was already at a fixed point.
  propagate(grid, seed) {
    const { W, H } = this;
    const changed = this.changedBuf;
    changed.length = 0;
    const q = [];
    const inQ = new Uint8Array(H + W);
    if (seed) {
      for (const l of seed) {
        if (!inQ[l]) { q.push(l); inQ[l] = 1; }
      }
    } else {
      for (let l = 0; l < H + W; l++) { q.push(l); inQ[l] = 1; }
    }
    let unknown = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) unknown++;
    let head = 0;
    while (head < q.length) {
      const l = q[head++];
      inQ[l] = 0;
      if (l < H) {
        const y = l;
        const known = grid.subarray(y * W, (y + 1) * W);
        this.work++;
        if (this.dp.solve(this.rowClues[y], known, W) < 0) return -1;
        const out = this.dp.out;
        for (let x = 0; x < W; x++) {
          const v = out[x];
          if (v !== UNKNOWN && grid[y * W + x] === UNKNOWN) {
            grid[y * W + x] = v;
            unknown--;
            changed.push(y * W + x);
            const cl = H + x;
            if (!inQ[cl]) { q.push(cl); inQ[cl] = 1; }
          }
        }
      } else {
        const x = l - H;
        const known = this.colKnown;
        for (let y = 0; y < H; y++) known[y] = grid[y * W + x];
        this.work++;
        if (this.dp.solve(this.colClues[x], known, H) < 0) return -1;
        const out = this.dp.out;
        for (let y = 0; y < H; y++) {
          const v = out[y];
          if (v !== UNKNOWN && grid[y * W + x] === UNKNOWN) {
            grid[y * W + x] = v;
            unknown--;
            changed.push(y * W + x);
            if (!inQ[y]) { q.push(y); inQ[y] = 1; }
          }
        }
      }
    }
    return unknown === 0 ? 1 : 0;
  }

  // One trial: set a single cell to a value on a copy of the grid and
  // propagate from that cell's row and column. Returns { grid, status,
  // changed } with status 1 solved, 0 stuck, -1 contradiction, and
  // changed the cells propagation set.
  trial(grid, cell, value) {
    const g = grid.slice();
    g[cell] = value;
    const r = this.propagate(g, this.crossingLines([cell]));
    return { grid: g, status: r, changed: this.changedBuf.slice() };
  }

  // Probing: propagate, then try every unknown cell both ways. A value
  // that contradicts rules itself out (the other trial's grid is adopted);
  // when both values survive, the cells both trials agree on are forced.
  // Passes repeat until one moves nothing. Returns 1 solved, 0 stuck,
  // -1 contradiction. Mutates grid in place. Sets `exhausted` and returns
  // 0 when the work budget runs out mid-pass.
  probe(grid, seed) {
    let r = this.propagate(grid, seed);
    if (r !== 0) return r;
    for (let moved = true; moved; ) {
      moved = false;
      for (let cell = 0; cell < grid.length; cell++) {
        if (grid[cell] !== UNKNOWN) continue;
        const a = this.trial(grid, cell, FILLED);
        if (a.status === 1) { grid.set(a.grid); return 1; }
        const b = this.trial(grid, cell, EMPTY);
        if (b.status === 1) { grid.set(b.grid); return 1; }
        if (this.work > this.workBudget) { this.exhausted = true; return 0; }
        if (a.status === -1 && b.status === -1) return -1;
        let changed = false;
        if (a.status === -1) {
          grid.set(b.grid);
          changed = true;
        } else if (b.status === -1) {
          grid.set(a.grid);
          changed = true;
        } else {
          // Cells both trials forced to the same value are forced here.
          // Only cells the filled trial forced can qualify: the empty
          // trial must have forced them to the same value.
          const changedCells = [];
          for (const i of a.changed) {
            if (b.grid[i] === a.grid[i]) {
              grid[i] = a.grid[i];
              changedCells.push(i);
              changed = true;
            }
          }
          if (changed) {
            r = this.propagate(grid, this.crossingLines(changedCells));
            if (r !== 0) return r;
          }
        }
        if (changed) moved = true;
        if (this.work > this.workBudget) { this.exhausted = true; return 0; }
      }
    }
    return 0;
  }

  // The cell to branch on: the first unknown cell of the line with the
  // fewest unknown cells (rows first, then columns; lowest index wins).
  branchCell(grid) {
    const { W, H } = this;
    let best = -1;
    let bestN = Infinity;
    for (let y = 0; y < H; y++) {
      let n = 0;
      let first = -1;
      for (let x = 0; x < W; x++) {
        if (grid[y * W + x] === UNKNOWN) { n++; if (first < 0) first = y * W + x; }
      }
      if (n > 0 && n < bestN) { bestN = n; best = first; }
    }
    for (let x = 0; x < W; x++) {
      let n = 0;
      let first = -1;
      for (let y = 0; y < H; y++) {
        if (grid[y * W + x] === UNKNOWN) { n++; if (first < 0) first = y * W + x; }
      }
      if (n > 0 && n < bestN) { bestN = n; best = first; }
    }
    return best;
  }

  // Lines crossing a set of changed cells (the line across from each cell).
  crossingLines(changed) {
    const { W, H } = this;
    const seen = new Uint8Array(H + W);
    const out = [];
    for (const idx of changed) {
      const y = Math.floor(idx / W);
      const x = idx - y * W;
      if (!seen[y]) { seen[y] = 1; out.push(y); }
      if (!seen[H + x]) { seen[H + x] = 1; out.push(H + x); }
    }
    return out;
  }

  // Depth-first search: settle the grid with probing, then branch on one
  // cell (filled first). Every step is deterministic and budgeted by work
  // counts only (line solves), never by the wall clock.
  dfs(grid, depth, seed) {
    this.nodes++;
    if (this.work > this.workBudget || depth > 1000) {
      this.exhausted = true;
      return null;
    }
    const r = this.probe(grid, seed);
    if (this.exhausted) return null;
    if (r < 0) return null;
    if (r === 1) return grid;
    const cell = this.branchCell(grid);
    for (const v of [FILLED, EMPTY]) {
      const g2 = grid.slice();
      g2[cell] = v;
      const res = this.dfs(g2, depth + 1, this.crossingLines([cell]));
      if (res) return res;
      if (this.exhausted) return null;
    }
    return null;
  }

  solve() {
    const grid = new Uint8Array(this.W * this.H).fill(UNKNOWN);
    const res = this.dfs(grid, 0, null);
    if (res) return res;
    // Search failed or ran out of budget: fall back to propagation only,
    // so the output is still a well-formed grid.
    const g2 = new Uint8Array(this.W * this.H).fill(UNKNOWN);
    this.propagate(g2, null);
    return g2;
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

// Work budgets, counted in line solves only (never wall time), so runs
// are deterministic. Per puzzle, and across the whole set. The small and
// medium puzzles settle far below the per-puzzle cap; the cap keeps a
// hard large puzzle from eating the set's whole wall budget.
const PER_PUZZLE_WORK = 100000;
const SET_WORK = 550000;

function gridText(puzzle, grid) {
  const W = puzzle.width;
  const H = puzzle.height;
  const lines = [];
  for (let y = 0; y < H; y++) {
    let s = '';
    for (let x = 0; x < W; x++) s += grid[y * W + x] === FILLED ? '#' : '.';
    lines.push(s);
  }
  return lines.join('\n') + '\n';
}

function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(I).sort();
  let usedWork = 0;
  for (const id of ids) {
    const dir = join(I, id);
    let text = null;
    let puzzle = null;
    try {
      text = readFileSync(join(dir, 'puzzle.txt'), 'utf8');
      puzzle = parsePuzzle(text);
    } catch {
      puzzle = null;
    }
    mkdirSync(join(O, id), { recursive: true });
    if (!puzzle) continue; // no readable puzzle: leave no (malformed) answer
    try {
      const solver = new PuzzleSolver(puzzle);
      const remaining = SET_WORK - usedWork;
      solver.workBudget = Math.max(0, Math.min(PER_PUZZLE_WORK, remaining));
      const grid = solver.solve();
      usedWork += solver.work;
      if (process.env.MAKEFUN_DEBUG) {
        console.error(`${id} nodes=${solver.nodes} work=${solver.work} exhausted=${solver.exhausted}`);
      }
      writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
    } catch {
      // Never crash the whole set for one bad instance: answer all-empty.
      const empty = new Uint8Array(puzzle.width * puzzle.height).fill(EMPTY);
      writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, empty));
    }
  }
}

main();
