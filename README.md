# MILO Rubik's Cube Solver

A fresh two-phase solver for the make.fun Rubik's Cube competition
(rubiks-cube-solver-01-run-20261206), written from first principles.

## How it works

The cube is a cubie state: 8 corner cubies (permutation + orientation) and
12 edge cubies (permutation + orientation). The solver is Kociemba-style
two-phase:

- **Phase 1** drives the cube into the subgroup G1 (all corners and edges
  oriented, middle edges in the middle layer) with an IDA* search guided by
  three pattern-database pruning tables (flip+slice, twist+slice,
  twist+flip).
- **Phase 2** finishes the cube inside G1 with only the 10 G1 moves
  (U, U2, U', D, D2, D', R2, L2, F2, B2), guided by two more pruning tables
  (corner-perm + middle-perm, UD-edge-perm + middle-perm).

All move tables and pruning tables are built at startup from the cube model,
so no lookup data is shipped in the repository. The search is
iterative-deepening on phase-1 depth, trying many phase-1 solutions and
keeping the shortest total, and it is budgeted by nodes — never by the wall
clock — so two runs produce byte-identical output.

## Layout

- `main.ts` — the whole solver (Node 22, erasable TypeScript syntax only).
- `LICENSE` — MIT.

## Local score

Practice set (10 cubes): **625,505** (locally measured; the house baseline
is about 565,000). Solutions are 19–22 moves against par 14–16. The
slowest local execution is 13.3 s of the 60 s wall budget, inside a third of
it, leaving room for a harder scored set and a slower grading server.
