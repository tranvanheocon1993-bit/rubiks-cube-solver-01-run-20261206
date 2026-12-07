// MILO Rubik's Cube solver — fresh two-phase solver (Kociemba-style), written from
// first principles for rubiks-cube-solver-01-run-20261206.
//
// How it works, in one paragraph: a cube is a cubie state (8 corner cubies with
// permutation + orientation, 12 edge cubies with permutation + orientation). Phase 1
// drives the cube into the subgroup G1 (all corners and edges oriented, middle edges
// in the middle layer) with an IDA* search guided by three pattern-database pruning
// tables (flip+slice, twist+slice). Phase 2 finishes the cube inside G1 with only
// the 10 G1 moves, guided by two more pruning tables (corner-perm + middle-perm,
// UD-edge-perm + middle-perm). The search is iterative-deepening on total length,
// so the first solution found at a given bound is the shortest for that bound, and
// it keeps trying shorter bounds until a fixed node budget (never the clock) runs
// out — two runs therefore produce byte-identical output.
//
// Node 22, TypeScript erasable syntax only (plain JavaScript). No dependencies.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// The cube model: cubie permutation + orientation, and the six face turns.
// Faces are U R F D L B (indices 0..5). Corners URF UFL ULB UBR DFR DLF DBL DRB
// (0..7); edges UR UF UL UB DR DF DL DB FR FL BL BR (0..11). A move is a face
// index times 3 plus a power: 0 = quarter turn, 1 = half turn, 2 = counter turn.
// ---------------------------------------------------------------------------

const FACES = 'URFDLB';

// The six face turns as cubie permutations and orientation changes. Applying a
// turn m to a cube: newCp[to] = cp[m.cp[to]], newCo[to] = (co[m.cp[to]] +
// m.co[to]) % 3, and the same shape for the edges with % 2.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// Compose two cubie transforms: apply a, then b (the result of a followed by b).
function compose(a, b) {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let to = 0; to < 8; to++) {
    const from = b.cp[to];
    cp[to] = a.cp[from];
    co[to] = (a.co[from] + b.co[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    const from = b.ep[to];
    ep[to] = a.ep[from];
    eo[to] = (a.eo[from] + b.eo[to]) % 2;
  }
  return { cp, co, ep, eo };
}

// The 18 moves: move m = face * 3 + power. MOVES[m] is the cubie transform of
// applying that face turn (power + 1) times. INV[m] is the move that undoes m.
const MOVES = [];
const INV = new Array(18);
for (let f = 0; f < 6; f++) {
  let t = BASIC[f];
  for (let p = 0; p < 3; p++) {
    MOVES[f * 3 + p] = t;
    t = compose(t, BASIC[f]);
  }
  INV[f * 3 + 0] = f * 3 + 2;
  INV[f * 3 + 1] = f * 3 + 1;
  INV[f * 3 + 2] = f * 3 + 0;
}

const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// A cube state: corner/edge permutation and orientation. Identity when omitted.
function makeCube() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7],
    co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

// Scratch space for applyMove, so the search allocates nothing per node.
// applyMove only uses it while it runs, never across a recursive call.
const SCRATCH = {
  cp: new Array(8),
  co: new Array(8),
  ep: new Array(12),
  eo: new Array(12),
};

// Apply move m to a cube state in place.
function applyMove(c, m) {
  const mv = MOVES[m];
  const s = SCRATCH;
  for (let to = 0; to < 8; to++) {
    const from = mv.cp[to];
    s.cp[to] = c.cp[from];
    s.co[to] = (c.co[from] + mv.co[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    const from = mv.ep[to];
    s.ep[to] = c.ep[from];
    s.eo[to] = (c.eo[from] + mv.eo[to]) % 2;
  }
  for (let i = 0; i < 8; i++) {
    c.cp[i] = s.cp[i];
    c.co[i] = s.co[i];
  }
  for (let i = 0; i < 12; i++) {
    c.ep[i] = s.ep[i];
    c.eo[i] = s.eo[i];
  }
}

function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// Facelet tables: which facelet of the string each cubie position reads, and
// which colours each cubie carries. Used only to parse cube.txt into a state.
const F = (face, n) => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [F('U', 9), F('R', 1), F('F', 3)], [F('U', 7), F('F', 1), F('L', 3)],
  [F('U', 1), F('L', 1), F('B', 3)], [F('U', 3), F('B', 1), F('R', 3)],
  [F('D', 3), F('F', 9), F('R', 7)], [F('D', 1), F('L', 9), F('F', 7)],
  [F('D', 7), F('B', 9), F('L', 7)], [F('D', 9), F('R', 9), F('B', 7)],
];
const EDGE_FACELET = [
  [F('U', 6), F('R', 2)], [F('U', 8), F('F', 2)], [F('U', 4), F('L', 2)], [F('U', 2), F('B', 2)],
  [F('D', 6), F('R', 8)], [F('D', 2), F('F', 8)], [F('D', 4), F('L', 8)], [F('D', 8), F('B', 8)],
  [F('F', 6), F('R', 4)], [F('F', 4), F('L', 6)], [F('B', 6), F('L', 4)], [F('B', 4), F('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// Parse a 54-letter facelet string (Kociemba order) into a cubie state.
function cubeFromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = makeCube();
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  return c;
}

// ---------------------------------------------------------------------------
// Coordinates: small numbers that summarise a cube state, with move tables.
// Phase 1: twist (corner orientation, 3^7 = 2187), flip (edge orientation,
// 2^11 = 2048), slice (which 4 of the 12 edge slots hold a middle edge,
// C(12,4) = 495). Phase 2 (inside G1): cp (corner permutation, 8! = 40320),
// ep (UD-edge permutation, 8! = 40320), mp (middle-edge permutation, 4! = 24).
// A coordinate's move table is valid because the coordinate after a move
// depends only on the coordinate before it and the move (orientation updates
// read only the orientation array and the move; permutations read only the
// permutation array and the move). Tables are built at startup from the cube
// model above, so no lookup data is shipped in the repository.
// ---------------------------------------------------------------------------

// Binomial coefficient C(n, k) for n <= 12.
function Cnk(n, k) {
  if (k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

// Factorials 0!..8!.
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

// Lehmer code: permutation array (values 0..n-1) <-> index 0..n!-1.
function permToIndex(p) {
  const n = p.length;
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let smaller = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) smaller++;
    idx += smaller * FACT[n - 1 - i];
  }
  return idx;
}
function indexToPerm(idx, n, out) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (idx / f) | 0;
    out[i] = avail[q];
    avail.splice(q, 1);
    idx -= q * f;
  }
  return out;
}

// Twist: base-3 number of co[0..6] (co[7] follows from the sum being 0 mod 3).
function getTwist(c) {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + c.co[i];
  return t;
}
function decodeTwist(t, co) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    co[i] = t % 3;
    sum += co[i];
    t = (t / 3) | 0;
  }
  co[7] = (3 - (sum % 3)) % 3;
}

// Flip: base-2 number of eo[0..10] (eo[11] follows from the sum being even).
function getFlip(c) {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + c.eo[i];
  return f;
}
function decodeFlip(f, eo) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) {
    eo[i] = f % 2;
    sum += eo[i];
    f = (f / 2) | 0;
  }
  eo[11] = sum % 2;
}

// Slice: the 4 slots holding a middle edge (ep value 8..11), as a combination
// index. The combination {c1<c2<c3<c4} has index C(c1,1)+C(c2,2)+C(c3,3)+C(c4,4).
// Slot numbers are reversed (11 - slot) so the solved state, middle edges in
// slots 8, 9, 10, 11, has index 0.
function getSlice(c) {
  let idx = 0;
  let rank = 1;
  for (let slot = 11; slot >= 0; slot--) {
    if (c.ep[slot] >= 8) {
      idx += Cnk(11 - slot, rank);
      rank++;
    }
  }
  return idx;
}
function sliceToMask(s) {
  let mask = 0;
  let k = 4;
  let n = 11;
  while (k > 0) {
    while (Cnk(n, k) > s) n--;
    mask |= 1 << (11 - n);
    s -= Cnk(n, k);
    k--;
    n--;
  }
  return mask;
}
function maskToSlice(mask) {
  let idx = 0;
  let rank = 1;
  for (let slot = 11; slot >= 0; slot--) {
    if (mask & (1 << slot)) {
      idx += Cnk(11 - slot, rank);
      rank++;
    }
  }
  return idx;
}

// Corner permutation (Lehmer code of cp), UD-edge permutation (Lehmer code of
// the 8 UD edges in the 8 UD slots), middle-edge permutation (Lehmer code of
// the 4 middle edges in the 4 middle slots, values shifted down by 8).
function getCp(c) {
  return permToIndex(c.cp);
}
function getEp(c) {
  return permToIndex(c.ep.slice(0, 8));
}
function getMp(c) {
  return permToIndex([c.ep[8] - 8, c.ep[9] - 8, c.ep[10] - 8, c.ep[11] - 8]);
}

// The 10 moves of G1: U U2 U' D D2 D' R2 L2 F2 B2 (move indices).
const P2MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// Move tables, built once at startup. Indexed [coord * stride + move].
let TWIST_MOVE, FLIP_MOVE, SLICE_MOVE, CP_MOVE, EP_MOVE, MP_MOVE;

function buildMoveTables() {
  TWIST_MOVE = new Uint16Array(2187 * 18);
  FLIP_MOVE = new Uint16Array(2048 * 18);
  SLICE_MOVE = new Uint16Array(495 * 18);
  CP_MOVE = new Uint16Array(40320 * 10);
  EP_MOVE = new Uint16Array(40320 * 10);
  MP_MOVE = new Uint16Array(24 * 10);
  const co = new Array(8);
  const eo = new Array(12);
  const p = new Array(8);
  const q = new Array(8);
  const r4 = new Array(4);
  const s4 = new Array(4);
  for (let t = 0; t < 2187; t++) {
    decodeTwist(t, co);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      let nt = 0;
      for (let i = 0; i < 7; i++) nt = nt * 3 + ((co[mv.cp[i]] + mv.co[i]) % 3);
      TWIST_MOVE[t * 18 + m] = nt;
    }
  }
  for (let f = 0; f < 2048; f++) {
    decodeFlip(f, eo);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      let nf = 0;
      for (let i = 0; i < 11; i++) nf = nf * 2 + ((eo[mv.ep[i]] + mv.eo[i]) % 2);
      FLIP_MOVE[f * 18 + m] = nf;
    }
  }
  for (let s = 0; s < 495; s++) {
    const mask = sliceToMask(s);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      let nm = 0;
      for (let to = 0; to < 12; to++) if (mask & (1 << mv.ep[to])) nm |= 1 << to;
      SLICE_MOVE[s * 18 + m] = maskToSlice(nm);
    }
  }
  for (let cp = 0; cp < 40320; cp++) {
    indexToPerm(cp, 8, p);
    for (let j = 0; j < 10; j++) {
      const mv = MOVES[P2MOVES[j]];
      for (let to = 0; to < 8; to++) q[to] = p[mv.cp[to]];
      CP_MOVE[cp * 10 + j] = permToIndex(q);
    }
  }
  for (let ep = 0; ep < 40320; ep++) {
    indexToPerm(ep, 8, p);
    for (let j = 0; j < 10; j++) {
      const mv = MOVES[P2MOVES[j]];
      for (let to = 0; to < 8; to++) q[to] = p[mv.ep[to]];
      EP_MOVE[ep * 10 + j] = permToIndex(q);
    }
  }
  for (let mp = 0; mp < 24; mp++) {
    indexToPerm(mp, 4, r4);
    for (let j = 0; j < 10; j++) {
      const mv = MOVES[P2MOVES[j]];
      for (let k = 0; k < 4; k++) s4[k] = r4[mv.ep[8 + k] - 8];
      MP_MOVE[mp * 10 + j] = permToIndex(s4);
    }
  }
}

// ---------------------------------------------------------------------------
// Pruning tables: exact depths in relaxed problems, built by breadth-first
// search from the solved state. Each is an admissible heuristic (a lower
// bound on the true distance), so the search never overestimates.
//   Phase 1: flip+slice (2048*495) and twist+slice (2187*495), 18 moves.
//   Phase 2: corner-perm + middle-perm (40320*24) and UD-edge-perm +
//   middle-perm (40320*24), 10 G1 moves.
// A table value of 255 means unreached (never happens: every coordinate is
// reachable); depths stay far below 255.
// ---------------------------------------------------------------------------

let FLIP_SLICE, TWIST_SLICE, TWIST_FLIP, CP_MP, EP_MP;

// Breadth-first search over a pair of coordinates. moveA/moveB are the two
// coordinate move tables (flat, stride = number of moves). Returns a
// Uint8Array of depths indexed [a * sizeB + b].
function bfs2(sizeA, sizeB, moveA, strideA, moveB, strideB, numMoves) {
  const total = sizeA * sizeB;
  const table = new Uint8Array(total);
  table.fill(255);
  table[0] = 0;
  const qa = new Uint32Array(total);
  const qb = new Uint32Array(total);
  let head = 0;
  let tail = 0;
  qa[tail] = 0;
  qb[tail] = 0;
  tail++;
  while (head < tail) {
    const a = qa[head];
    const b = qb[head];
    head++;
    const nd = table[a * sizeB + b] + 1;
    for (let m = 0; m < numMoves; m++) {
      const na = moveA[a * strideA + m];
      const nb = moveB[b * strideB + m];
      const ns = na * sizeB + nb;
      if (table[ns] === 255) {
        table[ns] = nd;
        qa[tail] = na;
        qb[tail] = nb;
        tail++;
      }
    }
  }
  return table;
}

function buildPruneTables() {
  FLIP_SLICE = bfs2(2048, 495, FLIP_MOVE, 18, SLICE_MOVE, 18, 18);
  TWIST_SLICE = bfs2(2187, 495, TWIST_MOVE, 18, SLICE_MOVE, 18, 18);
  TWIST_FLIP = bfs2(2187, 2048, TWIST_MOVE, 18, FLIP_MOVE, 18, 18);
  CP_MP = bfs2(40320, 24, CP_MOVE, 10, MP_MOVE, 10, 10);
  EP_MP = bfs2(40320, 24, EP_MOVE, 10, MP_MOVE, 10, 10);
}

// Phase-1 heuristic: distance to G1 (twist = flip = slice = 0).
function h1(twist, flip, slice) {
  const a = FLIP_SLICE[flip * 495 + slice];
  const b = TWIST_SLICE[twist * 495 + slice];
  const c = TWIST_FLIP[twist * 2048 + flip];
  let m = a > b ? a : b;
  return c > m ? c : m;
}

// Phase-2 heuristic: distance to solved inside G1.
function h2(cp, ep, mp) {
  const a = CP_MP[cp * 24 + mp];
  const b = EP_MP[ep * 24 + mp];
  return a > b ? a : b;
}

// Is the cube in G1 (phase 1 done)?
function inG1(twist, flip, slice) {
  return twist === 0 && flip === 0 && slice === 0;
}

// ---------------------------------------------------------------------------
// Search: two stages, each an IDA* with its own pruning tables.
//   Phase 1 drives the cube into G1 (twist = flip = slice = 0) with the 18
//   moves, guided by h1. Phase 2 finishes inside G1 with the 10 G1 moves,
//   guided by h2. Splitting the search keeps each stage tightly pruned: a
//   single search over total length wanders deep into phase 1 because h1
//   alone says nothing about the phase-2 cost. Two pruning rules keep each
//   tree small without losing any state: never turn the same face twice in a
//   row (two turns of one face are a single move), and of two opposite faces
//   only the canonical order is tried (opposite faces commute). Work is
//   budgeted by nodes, never by the clock, so two runs agree byte for byte.
// ---------------------------------------------------------------------------

let nodes = 0;
let nodeLimit = 0;
let outOfBudget = false;

function cloneCube(c) {
  return { cp: c.cp.slice(), co: c.co.slice(), ep: c.ep.slice(), eo: c.eo.slice() };
}

// Phase-1 depth-first search: collects move lists that reach G1, up to
// `limit` of them, at depth at most maxDepth. Returns true when enough
// solutions were collected or the budget ran out.
function phase1DFS(c, depth, maxDepth, prevFace, path, solutions, limit) {
  if (outOfBudget) return true;
  nodes++;
  if (nodes > nodeLimit) {
    outOfBudget = true;
    return true;
  }
  const twist = getTwist(c);
  const flip = getFlip(c);
  const slice = getSlice(c);
  if (twist === 0 && flip === 0 && slice === 0) {
    solutions.push(path.slice());
    return solutions.length >= limit;
  }
  const remaining = maxDepth - depth;
  if (remaining === 0) return false;
  if (h1(twist, flip, slice) > remaining) return false;
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    if (face === (prevFace + 3) % 6 && face < prevFace) continue;
    applyMove(c, m);
    path.push(m);
    const done = phase1DFS(c, depth + 1, maxDepth, face, path, solutions, limit);
    path.pop();
    applyMove(c, INV[m]);
    if (done) return true;
    if (outOfBudget) return true;
  }
  return false;
}

// Phase-2 depth-first search: finds a completion to solved inside G1.
// Returns true when the cube is solved (path holds the moves).
function phase2DFS(c, depth, maxDepth, prevFace, path) {
  if (outOfBudget) return false;
  nodes++;
  if (nodes > nodeLimit) {
    outOfBudget = true;
    return false;
  }
  if (isSolved(c)) return true;
  const remaining = maxDepth - depth;
  if (remaining === 0) return false;
  const cp = getCp(c);
  const ep = getEp(c);
  const mp = getMp(c);
  if (h2(cp, ep, mp) > remaining) return false;
  for (let j = 0; j < 10; j++) {
    const m = P2MOVES[j];
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    if (face === (prevFace + 3) % 6 && face < prevFace) continue;
    applyMove(c, m);
    path.push(m);
    if (phase2DFS(c, depth + 1, maxDepth, face, path)) return true;
    path.pop();
    applyMove(c, INV[m]);
    if (outOfBudget) return false;
  }
  return false;
}

// Shortest phase-2 completion (iterative deepening from the h2 lower bound),
// or null when none exists up to maxD2.
function phase2Solve(c, maxD2) {
  const lb = h2(getCp(c), getEp(c), getMp(c));
  const path = [];
  for (let d = lb; d <= maxD2; d++) {
    path.length = 0;
    if (phase2DFS(c, 0, d, -1, path)) return path.slice();
    if (outOfBudget) break;
  }
  return null;
}

// Solve one cube. Tries phase-1 depths from the h1 lower bound upward; for
// each phase-1 solution found, runs phase 2 and keeps the shortest total.
// A longer phase 1 can give a shorter total, so several phase-1 depths are
// tried while the budget lasts. Returns the move list (empty when the cube
// is already solved, or when the budget runs out before any solution).
function solveCube(c, budget) {
  nodes = 0;
  nodeLimit = budget;
  outOfBudget = false;
  if (isSolved(c)) return [];
  const lb1 = h1(getTwist(c), getFlip(c), getSlice(c));
  let best = null;
  let bestLen = Infinity;
  for (let d1 = lb1; d1 <= lb1 + 8 && !outOfBudget; d1++) {
    // A phase 1 alone this long cannot beat the best total.
    if (best !== null && d1 >= bestLen) break;
    const solutions = [];
    const path = [];
    phase1DFS(c, 0, d1, -1, path, solutions, 200);
    for (const p1 of solutions) {
      const c2 = cloneCube(c);
      for (const m of p1) applyMove(c2, m);
      const maxD2 = best === null ? 14 : Math.min(14, bestLen - p1.length - 1);
      if (maxD2 < 0) continue;
      const p2 = phase2Solve(c2, maxD2);
      if (p2 !== null) {
        const total = p1.length + p2.length;
        if (total < bestLen) {
          bestLen = total;
          best = p1.concat(p2);
        }
      }
      if (outOfBudget) break;
    }
  }
  return best === null ? [] : best;
}

// ---------------------------------------------------------------------------
// Main: build the tables once, then solve every instance in /input.
// ---------------------------------------------------------------------------

const PER_CUBE_NODES = 15000000;

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

buildMoveTables();
buildPruneTables();

for (const id of readdirSync(IN_DIR).sort()) {
  const facelets = readFileSync(join(IN_DIR, id, 'cube.txt'), 'utf8').trim();
  const c = cubeFromFacelets(facelets);
  const moves = c ? solveCube(c, PER_CUBE_NODES) : [];
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}
