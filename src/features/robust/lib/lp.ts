// 规范的完整表格式两阶段单纯形求解器（Bland 反循环规则）。
// 稳健验证里所有「可证边界」都通过线性规划得到：合法参数域是凸多面体，
// 线性目标的极值一定在多面体顶点取得，因此 LP 给出的是精确结论，而非抽样估计。
//
// 表 T 尺寸 (m+1) × (N+1)：前 m 行为约束，最后一行为目标行，最后一列为右端项。
// 变量顺序：n 个结构变量 → m 个松弛变量 → q 个人工变量。

export type Vec = number[];
export interface LPRow { a: Vec; b: number }
export interface LPResult {
  status: 'optimal' | 'infeasible' | 'unbounded' | 'failed';
  point?: Vec;
  value?: number;
}

const EPS = 1e-9;

function clean(x: number): number {
  return Math.abs(x) < 1e-12 ? 0 : x;
}

/** 求解 min c·x  s.t. A x <= b 且 lb <= x <= ub。所有向量必须同维。 */
export function solveLP(objective: Vec, rows: LPRow[], lb: Vec, ub: Vec): LPResult {
  const n = objective.length;
  if (n === 0) return { status: 'failed' };
  if (lb.length !== n || ub.length !== n || rows.some(r => r.a.length !== n)) {
    // 维度不一致属于程序错误，显式失败而不是静默给出错误结论。
    return { status: 'failed' };
  }
  if (lb.some((v, j) => v > ub[j] + 1e-12)) return { status: 'infeasible' };

  // 变量平移 x = z + lb，使 z >= 0；上界变为 z <= ub-lb。单纯形要求非负变量。
  const shift = lb.slice();
  const zUb = ub.map((v, j) => v - lb[j]);
  const constant = objective.reduce((sum, cj, j) => sum + cj * shift[j], 0);
  const norm: LPRow[] = [
    ...rows.map(r => ({
      a: r.a.slice(),
      b: r.b - r.a.reduce((sum, aj, j) => sum + aj * shift[j], 0),
    })),
    ...zUb.map((v, j) => ({ a: unit(n, j, 1), b: v })), // z_j <= ub_j-lb_j
  ];
  if (norm.some(row => !Number.isFinite(row.b) || row.a.some(v => !Number.isFinite(v)))) {
    return { status: 'failed' };
  }
  const m = norm.length;
  const flipped = norm.map(row => row.b < -EPS);
  const artificialOf = flipped.map(() => -1);
  const artificialCount = flipped.filter(Boolean).length;
  const N = n + m + artificialCount;

  // 建表，右端项全部归一为非负。
  const T: number[][] = Array.from({ length: m + 1 }, () => Array(N + 1).fill(0));
  const basis = Array(m).fill(-1);
  let artCursor = n + m;
  for (let i = 0; i < m; i++) {
    const sign = flipped[i] ? -1 : 1;
    for (let j = 0; j < n; j++) T[i][j] = clean(norm[i].a[j]) * sign;
    T[i][n + i] = sign; // 松弛列
    T[i][N] = norm[i].b * sign; // 右端项 >= 0
    if (flipped[i]) {
      T[i][artCursor] = 1;
      artificialOf[i] = artCursor;
      basis[i] = artCursor;
      artCursor++;
    } else {
      basis[i] = n + i;
    }
  }

  // ---------- 第一阶段：最小化人工变量之和 ----------
  if (artificialCount > 0) {
    const cost = Array(N).fill(0);
    for (const col of artificialOf) if (col >= 0) cost[col] = 1;
    installObjective(T, basis, cost, m, N);
    const phase1 = runSimplex(T, basis, N, N);
    if (phase1 !== 'optimal') return { status: 'failed' };
    // 规范化目标行右端项为 -z，故人工变量之和的最优值 z = -T[m][N]。
    if (-T[m][N] > 1e-7) return { status: 'infeasible' };
    // 人工变量仍在基中：取值非零则不可行；为零时换入一个结构/松弛列。
    for (let i = 0; i < m; i++) {
      if (basis[i] === artificialOf[i]) {
        if (Math.abs(T[i][N]) > 1e-8) return { status: 'infeasible' };
        const enter = T[i].findIndex((v, col) => col < n + m && Math.abs(v) > 1e-10);
        if (enter < 0) continue; // 冗余行：留人工列，第二阶段其检验数恒 0，不影响
        pivot(T, i, enter, N);
        basis[i] = enter;
      }
    }
  }

  // ---------- 第二阶段：最小化原目标（人工列不允许入基） ----------
  const cost = Array(N).fill(0);
  for (let j = 0; j < n; j++) cost[j] = clean(objective[j]);
  installObjective(T, basis, cost, m, N);
  const phase2 = runSimplex(T, basis, N, n + m);
  if (phase2 === 'unbounded') return { status: 'unbounded' };
  if (phase2 === 'failed') return { status: 'failed' };

  // 从基解取 z，再平移回 x = z + lb。
  const z = Array(n).fill(0);
  for (let i = 0; i < m; i++) if (basis[i] < n) z[basis[i]] = clean(T[i][N]);
  const point = z.map((v, j) => clean(v + shift[j]));
  const value = constant + objective.reduce((sum, cj, j) => sum + cj * z[j], 0);
  return { status: 'optimal', point, value };
}

/** 把目标写入表的最后一行，并按当前基做规范化（消去基变量的检验数）。 */
function installObjective(T: number[][], basis: number[], cost: Vec, m: number, N: number) {
  for (let j = 0; j < N; j++) T[m][j] = cost[j];
  T[m][N] = 0;
  for (let i = 0; i < m; i++) {
    const cBase = cost[basis[i]] ?? 0;
    if (Math.abs(cBase) <= EPS) continue;
    for (let j = 0; j <= N; j++) T[m][j] -= cBase * T[i][j];
  }
}

/** 在给定表上按 Bland 规则转轴，假定目标行已对当前基规范化。 */
function runSimplex(T: number[][], basis: number[], N: number, enterLimit: number): 'optimal' | 'unbounded' | 'failed' {
  const m = T.length - 1;
  let iterations = 0;
  const maxIter = 12000;
  while (iterations++ < maxIter) {
    // 最小化：负检验数入基，取编号最小（Bland）。
    let enter = -1;
    for (let j = 0; j < enterLimit; j++) {
      if (T[m][j] < -1e-8) { enter = j; break; }
    }
    if (enter < 0) return 'optimal';
    let leave = -1, best = Infinity;
    for (let i = 0; i < m; i++) {
      if (T[i][enter] > 1e-10) {
        const ratio = T[i][N] / T[i][enter];
        if (ratio < best - 1e-12 ||
          (Math.abs(ratio - best) <= 1e-12 && (leave < 0 || basis[i] < basis[leave]))) {
          best = ratio; leave = i;
        }
      }
    }
    if (leave < 0) return 'unbounded';
    pivot(T, leave, enter, N);
    basis[leave] = enter;
  }
  return 'failed';
}

/** 以 (leave, enter) 为主元做高斯-约当转轴，目标行（最后一行）同步更新。 */
function pivot(T: number[][], leave: number, enter: number, N: number) {
  const pv = T[leave][enter];
  for (let j = 0; j <= N; j++) T[leave][j] /= pv;
  for (let i = 0; i < T.length; i++) {
    if (i === leave) continue;
    const factor = T[i][enter];
    if (Math.abs(factor) <= EPS) continue;
    for (let j = 0; j <= N; j++) T[i][j] -= factor * T[leave][j];
  }
}

function unit(n: number, j: number, v: number): Vec {
  const a = Array(n).fill(0);
  a[j] = v;
  return a;
}

/** 判断线性不等式组在盒式域内是否可行，可行时返回一个见证点。 */
export function feasiblePoint(rows: LPRow[], lb: Vec, ub: Vec): Vec | null {
  const result = solveLP(Array(lb.length).fill(0), rows, lb, ub);
  return result.status === 'optimal' && result.point ? result.point : null;
}

/** 在合法参数域上求一个仿射表达式的精确上下界，以及取得边界的见证点。 */
export function extrema(expr: Vec, rows: LPRow[], lb: Vec, ub: Vec) {
  return {
    min: solveLP(expr.map(v => v), rows, lb, ub),
    max: solveLP(expr.map(v => -v), rows, lb, ub),
  };
}
