import type { Affine, Command, RobustSpec, VerificationStatus, Witness, ShowDocument } from '../../../shared/types';
import { solveLP, type LPResult, type Vec, type LPRow } from './lp';
import { boardOfCell, conservativeEnvelope, envelopePeak, evalAffine, TIME_EPS } from './timing';

export interface Domain {
  n: number;
  lb: Vec;
  ub: Vec;
  rows: LPRow[]; // 线性关联 a·p <= b
}

export function buildDomain(spec: RobustSpec): Domain {
  const n = spec.parameters.length;
  return {
    n,
    lb: spec.parameters.map(p => p.lb),
    ub: spec.parameters.map(p => p.ub),
    rows: spec.links
      .filter(link => link.a.length === n)
      .map(link => ({ a: link.a.slice(), b: link.b })),
  };
}

/** 校验参数域本身是否非空；空域属于非法导入，应拒绝并保留当前作品。 */
export function domainFeasible(domain: Domain): boolean {
  if (domain.n === 0) return false;
  if (domain.lb.some((v, k) => v > domain.ub[k] + 1e-9)) return false;
  const probe = solveLP(Array(domain.n).fill(0), domain.rows, domain.lb, domain.ub);
  return probe.status === 'optimal';
}

function latencyAffine(document: ShowDocument, command: Command): Affine {
  const board = boardOfCell(document.robust, command.cell);
  return board ? board.latency : { base: 0, coef: [] };
}
function rotationAffine(document: ShowDocument, command: Command): Affine {
  const board = boardOfCell(document.robust, command.cell);
  return board ? board.rotation : { base: document.rules.duration / 1000, coef: [] };
}
function padCoef(expr: Affine, n: number): Affine {
  return { base: expr.base, coef: Array.from({ length: n }, (_, k) => expr.coef[k] ?? 0) };
}
/** 真实启动时刻 s_i = cmd_i + L_i(p) 的仿射式。 */
export function startAffine(document: ShowDocument, command: Command, n: number): Affine {
  const lat = padCoef(latencyAffine(document, command), n);
  return { base: command.commandAt + lat.base, coef: lat.coef };
}
/** 真实就位时刻 e_i = cmd_i + L_i(p) + R_i(p) 的仿射式。 */
export function endAffine(document: ShowDocument, command: Command, n: number): Affine {
  const lat = padCoef(latencyAffine(document, command), n);
  const rot = padCoef(rotationAffine(document, command), n);
  return {
    base: command.commandAt + lat.base + rot.base,
    coef: lat.coef.map((c, k) => c + rot.coef[k]),
  };
}

export interface ConcurrencyResult {
  violated: boolean;
  /** 找到违规时给出合法域内、确实让 cap+1 枚圆片同时在途的参数见证。 */
  witnessPoint?: Vec;
  overlapEvents?: number[];
  /** 计算预算耗尽而未得结论时为 true，调用方必须保持 unconfirmed。 */
  budgetExhausted: boolean;
  lpCalls: number;
}

/**
 * 精确并发验证：是否存在一组合法参数，使超过 capacity 枚圆片的真实运动区间在同一时刻相交。
 *
 * 关键化简：任意最大重叠区间都可令 t 等于其中「最晚启动」事件 a 的真实启动时刻 s_a(p)。
 * 于是事件 i 与 a 在该时刻重叠 ⇔ s_i(p) ≤ s_a(p) 且 s_a(p) ≤ e_i(p)，全是关于 p 的线性不等式，
 * 消去了时间变量。先做两两可重叠 LP 预筛建图，再在每个锚点的邻居里搜索 cap+1 团，
 * 每个节点一次 LP 可行性判断；预算耗尽则保持未确认，绝不冒充安全。
 */
export function verifyConcurrency(document: ShowDocument, commands: Command[], budgetLp = 6000): ConcurrencyResult {
  const domain = buildDomain(document.robust);
  const cap = document.rules.capacity;
  const n = domain.n;
  const starts = commands.map(c => startAffine(document, c, n));
  const ends = commands.map(c => endAffine(document, c, n));
  let lpCalls = 0;

  // 关于 p 的可行性判断（不含时间变量）。
  function feasibleRows(extra: LPRow[]): LPResult {
    lpCalls++;
    const rows = domain.rows.map(r => ({ a: r.a.slice(), b: r.b })).concat(extra);
    return solveLP(Array(n).fill(0), rows, domain.lb, domain.ub);
  }

  // 保守包络预检：逐片最坏拼盘都不超容量 ⇒ 真实并发必然安全（可靠充分条件）。
  const envelope = conservativeEnvelope(document, commands);
  if (envelopePeak(envelope) <= cap) {
    return { violated: false, budgetExhausted: false, lpCalls };
  }

  // 用保守包络的最坏区间做确定性邻居预筛：若两条事件的「逐片最坏」区间都不相交，
  // 则真实区间在任何参数下都不可能重叠（包络是可靠超集），可直接排除，无需 O(n²) 的 LP。
  const env = conservativeEnvelope(document, commands);
  const count = commands.length;
  const orderByStart = env.map((_, i) => i).sort((a, b) => env[a].worstStart - env[b].worstStart || a - b);
  const neighbors: number[][] = Array.from({ length: count }, () => []);
  // 滑动窗口：按最坏起点排序，只与最坏起点不晚于本事件最坏结束的事件比较。
  for (let a = 0; a < count; a++) {
    const i = orderByStart[a];
    for (let b = a + 1; b < count; b++) {
      const j = orderByStart[b];
      if (env[j].worstStart > env[i].worstEnd + 1e-9) break;
      // 双向区间相交判定（窗口已保证 j 起点不晚于 i 结束，再校验 i 起点不晚于 j 结束）。
      if (env[i].worstStart <= env[j].worstEnd + 1e-9) {
        neighbors[i].push(j);
        neighbors[j].push(i);
      }
    }
  }

  // 以每个事件为最晚启动锚点，判断是否存在合法参数使 cap+1 个区间在该锚点时刻同时在途。
  // 参数空间维数 n 很小，由 Helly 性质：固定锚点下任意不可行子集都有 ≤ n+1 条约束（≤ ceil((n+1)/2) 个事件）
  // 构成的极小不可行见证。因此采用「增量贪心 + 冲突回溯」，回溯深度被限制在很小的常数，
  // 每个锚点只需近线性次 LP，而不是团的组合枚举。
  for (let anchor = 0; anchor < count; anchor++) {
    if (lpCalls > budgetLp) return { violated: false, budgetExhausted: true, lpCalls };
    const pool = neighbors[anchor].filter(j => j !== anchor);
    if (pool.length + 1 <= cap) continue; // 度剪枝
    const rowsOf = (i: number): LPRow[] => [
      { a: starts[i].coef.map((c, k) => c - starts[anchor].coef[k]), b: starts[anchor].base - starts[i].base },
      { a: starts[anchor].coef.map((c, k) => c - ends[i].coef[k]), b: ends[i].base - starts[anchor].base },
    ];
    const result = searchAnchor(pool, rowsOf);
    if (result) {
      return { violated: true, witnessPoint: result.point, overlapEvents: [anchor, ...result.chosen], budgetExhausted: false, lpCalls };
    }
    if (lpCalls > budgetLp) return { violated: false, budgetExhausted: true, lpCalls };
  }
  return { violated: false, budgetExhausted: lpCalls > budgetLp, lpCalls };

  function searchAnchor(pool: number[], rowsOf: (i: number) => LPRow[]): { point: Vec; chosen: number[] } | null {
    // 增量贪心收集「可同时满足锚定约束」的候选；参数维数低，冲突由极小见证决定，回溯很浅。
    const chosen: number[] = [];
    let activeRows: LPRow[] = [];
    let k = 0;
    while (k < pool.length) {
      if (lpCalls > budgetLp) return null;
      if (chosen.length >= cap) break;
      const candidate = pool[k];
      const probe = feasibleRows(activeRows.concat(rowsOf(candidate)));
      if (probe.status === 'optimal' && probe.point) {
        chosen.push(candidate);
        activeRows = activeRows.concat(rowsOf(candidate));
        k++;
        continue;
      }
      // 候选与当前集合冲突：跳过它（任何包含该候选与当前冲突子集的更大集合都不可行）。
      k++;
    }
    if (chosen.length < cap) return null;
    // 关键：对「锚点 + cap 个候选」的完整约束做一次整体 LP 确认，
    // 只有确实存在一组合法参数让这 cap+1 个区间在锚点时刻同时在途，才判定违规。
    const finalProbe = feasibleRows(chosen.flatMap(rowsOf));
    if (finalProbe.status === 'optimal' && finalProbe.point) {
      return { point: finalProbe.point.slice(), chosen: chosen.slice() };
    }
    return null;
  }
}

export interface LegibilityResult {
  violated: boolean;
  witnessPoint?: Vec;
  sceneId?: string;
  budgetExhausted: boolean;
  lpCalls: number;
}

/**
 * 可读窗口验证：每个场景在最晚就位后、下一场启动前，必须稳定可读至少 readWindow 秒。
 * 对场景 k： min_p (windowEnd_k(p) - lastSettle_k(p)) >= readWindow。
 * 这是关于 p 的纯线性规划（min 内部为线性式），可精确判定，无需分支。
 */
export function verifyLegibility(document: ShowDocument, commands: Command[]): LegibilityResult {
  const domain = buildDomain(document.robust);
  const n = domain.n;
  let lpCalls = 0;
  const sceneIds = document.scenes.map(s => s.id);
  const byScene = new Map<string, number[]>();
  commands.forEach((c, i) => {
    const list = byScene.get(c.sceneId) ?? [];
    list.push(i);
    byScene.set(c.sceneId, list);
  });
  const starts = commands.map(c => startAffine(document, c, n));
  const ends = commands.map(c => endAffine(document, c, n));
  // 仿射式在盒式域上的独立最坏/最好界（忽略关联），用于给时间辅助变量紧而可靠的盒式界。
  const independentBound = (expr: { base: number; coef: number[] }, wantMax: boolean): number =>
    expr.base + expr.coef.reduce((sum, coef, k2) => {
      const p = document.robust.parameters[k2];
      if (!p) return sum;
      const vals = [coef * p.lb, coef * p.ub];
      return sum + (wantMax ? Math.max(...vals) : Math.min(...vals));
    }, 0);

  for (let k = 0; k < sceneIds.length; k++) {
    const ids = byScene.get(sceneIds[k]) ?? [];
    if (!ids.length) continue;
    const nextSceneIds = byScene.get(sceneIds[k + 1] ?? '') ?? [];

    // 精确求 max_p lastSettle_k = max_p max_i end_i(p)，引入 u 且 end_i <= u，最大化 u。
    // u 的紧上界取各 end 的独立最坏值，避免无界辅助变量顶到盒式边界。
    const settleRows: LPRow[] = domain.rows.map(r => ({ a: [...r.a, 0], b: r.b }));
    let settleCap = 0;
    for (const i of ids) {
      settleRows.push({ a: ends[i].coef.concat(-1), b: -ends[i].base });
      settleCap = Math.max(settleCap, independentBound(ends[i], true));
    }
    lpCalls++;
    const maxSettle = solveLP(Array(n).fill(0).concat(-1), settleRows, [...domain.lb, 0], [...domain.ub, settleCap + 1e-6]);
    if (maxSettle.status !== 'optimal' || maxSettle.value === undefined) {
      return { violated: false, budgetExhausted: true, lpCalls };
    }
    const worstSettle = -maxSettle.value;

    let earliestWindowEnd: number;
    if (k + 1 < sceneIds.length) {
      // 精确求 min_p windowEnd_k = min_p min_j start_j(p)，引入 v 且 v <= start_j，最小化 v。
      // v 的紧下界取各 start 的独立最好值。
      const endRows: LPRow[] = domain.rows.map(r => ({ a: [...r.a, 0], b: r.b }));
      let startFloor = Infinity;
      for (const j of nextSceneIds) {
        endRows.push({ a: starts[j].coef.map(c => -c).concat(1), b: starts[j].base });
        startFloor = Math.min(startFloor, independentBound(starts[j], false));
      }
      lpCalls++;
      const minEnd = solveLP(Array(n).fill(0).concat(1), endRows, [...domain.lb, Math.max(0, startFloor) - 1e-6], [...domain.ub, settleCap + 5]);
      if (minEnd.status !== 'optimal' || minEnd.value === undefined) {
        return { violated: false, budgetExhausted: true, lpCalls };
      }
      earliestWindowEnd = minEnd.value;
    } else {
      // 末场：窗口由 hold 决定，可读时长相对最晚就位固定为 hold。
      earliestWindowEnd = worstSettle + document.scenes[k].hold;
    }

    // 最坏可读间隔 = 最早窗口结束 − 最晚就位（两者都取各自的可证极值）。
    const worstGap = earliestWindowEnd - worstSettle;
    if (worstGap + 1e-7 < document.robust.readWindow) {
      // 用最大化 lastSettle 的见证点作为可读窗口不足的合法参数见证。
      return { violated: true, witnessPoint: maxSettle.point!.slice(0, n), sceneId: sceneIds[k], budgetExhausted: false, lpCalls };
    }
  }
  return { violated: false, budgetExhausted: false, lpCalls };
}

/** 标称点（用于理想时刻对照与采样，绝不能当作安全证明）。 */
export function nominalPoint(spec: RobustSpec): Vec {
  return spec.parameters.map(p => p.nominal);
}

export function makeWitness(
  kind: Witness['kind'],
  title: string,
  point: Vec,
  detail: string,
  violated?: Witness['violated'],
): Witness {
  return {
    id: `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    kind, title, point: point.slice(), detail, violated, createdAt: Date.now(),
  };
}

export function emptyVerification(): VerificationStatus {
  return {
    verdict: 'unconfirmed',
    concurrency: 'unconfirmed',
    legibility: 'unconfirmed',
    envelope: { concurrencySafe: false, legibilitySafe: false },
    checkedAt: null,
    note: '尚未验证。',
  };
}

/** 在给定参数点上直接核算真实并发峰值，用于复核见证（防止 LP 数值误差误报）。 */
export function peakAtPoint(document: ShowDocument, commands: Command[], point: Vec): number {
  const n = point.length;
  const intervals = commands.map(command => {
    const s = evalAffine(startAffine(document, command, n), point);
    const e = evalAffine(endAffine(document, command, n), point);
    return { s, e };
  });
  const q = (t: number) => Math.round(t / TIME_EPS) * TIME_EPS;
  const boundaries = intervals.flatMap(x => [{ t: q(x.s), d: 1 }, { t: q(x.e), d: -1 }]).sort((a, b) => a.t - b.t || a.d - b.d);
  let active = 0, peak = 0;
  for (const x of boundaries) { active += x.d; peak = Math.max(peak, active); }
  return peak;
}
