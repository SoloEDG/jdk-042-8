export const COLS = 32;
export const ROWS = 12;
export const CELL_COUNT = COLS * ROWS;
export type Order = 'rows' | 'columns' | 'radial' | 'scatter';
export interface Scene { id: string; name: string; cells: number[]; hold: number }
export interface FlipRules { order: Order; capacity: number; duration: number; stagger: number }
export interface SoundSettings { enabled: boolean; volume: number; tone: number; spread: number }

// ---------------- 稳健演出规划 ----------------
/** 仿射表达式 base + Σ coef_k · p_k，单位秒。 */
export interface Affine { base: number; coef: number[] }
/** 供应商响应参数：盒式上下界 + 标称值（标称值用于回放理想时刻对照）。 */
export interface RobustParam { id: string; name: string; lb: number; ub: number; nominal: number }
/** 线性关联约束：a·p <= b（p 按 parameters 顺序排列）。 */
export interface LinearLink { a: number[]; b: number; note?: string }
/** 一块控制板的响应模型：最多六个共享参数，板上所有圆片复用同一组系数。 */
export interface BoardModel {
  id: string;
  name: string;
  /** 该板覆盖的圆片索引。 */
  cells: number[];
  /** 启动迟延 = latency.base + Σ latency.coef·p；转动时长同理。 */
  latency: Affine;
  rotation: Affine;
}
export interface RobustSpec {
  /** 整场重复使用的共享参数（至多 6 个）。 */
  parameters: RobustParam[];
  /** 参数之间的线性关联，与盒式上下界共同界定合法参数域（凸多面体）。 */
  links: LinearLink[];
  /** 各板响应模型。 */
  boards: BoardModel[];
  /** 图案可读窗口要求：每个场景切换后，新图案至少稳定可读 readWindow 秒。 */
  readWindow: number;
}
/** 固定启动计划里每条启动指令（按圆片），时刻为计划下发的理想命令时刻。 */
export interface Command { cell: number; sceneId: string; commandAt: number }
/** 一次成功/失败验证的参数见证：必须是合法域内真实存在的一组参数。 */
export interface Witness {
  id: string;
  kind: 'violation' | 'boundary' | 'sample';
  title: string;
  point: number[];                 // 与 parameters 等长
  violated?: 'concurrency' | 'legibility';
  detail: string;
  createdAt: number;
}
export interface RobustPlan {
  /** 原始固定启动计划（命令时刻）。 */
  commands: Command[];
  /** 优化得到的较少等待计划（命令时刻）；null 表示尚未生成。 */
  tightened: Command[] | null;
  witnesses: Witness[];
  /** 各计划的验证状态：未跑完即保持 unconfirmed。 */
  verification: Record<'original' | 'tightened', VerificationStatus>;
}
export type VerificationVerdict = 'unconfirmed' | 'guaranteed' | 'violated' | 'invalid_domain';
export interface VerificationStatus {
  verdict: VerificationVerdict;
  concurrency: 'unconfirmed' | 'safe' | 'violated';
  legibility: 'unconfirmed' | 'safe' | 'violated';
  witnessId?: string;
  /** 保守包络（逐片最坏值拼盘）给出的判定，只作对照，不作为结论。 */
  envelope: { concurrencySafe: boolean; legibilitySafe: boolean };
  checkedAt: number | null;
  note: string;
}

export interface ShowDocument {
  version: 2;
  title: string;
  scenes: Scene[];
  rules: FlipRules;
  sound: SoundSettings;
  robust: RobustSpec;
  plan: RobustPlan;
}
export interface FlipEvent { cell: number; from: number; to: number; start: number; end: number; sceneId: string }
export interface CueSpan { sceneId: string; start: number; settled: number; end: number; flips: number }
export interface PerformancePlan { events: FlipEvent[]; cues: CueSpan[]; duration: number; peak: number }
export interface DiscState { face: number; angle: number; moving: boolean }
