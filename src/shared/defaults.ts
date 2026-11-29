import { CELL_COUNT, COLS, ROWS, type RobustSpec, type RobustPlan, type ShowDocument, type VerificationStatus } from './types';

export function createDocument(): ShowDocument {
  const bars = Array.from({ length: CELL_COUNT }, (_, i) => {
    const x = i % COLS, y = Math.floor(i / COLS);
    return Number((x + y * 2) % 9 < 3 && y > 1 && y < ROWS - 2);
  });
  const scenes = [
    { id: 'opening', name: '开场 · 斜向涟漪', cells: bars, hold: 1.2 },
    { id: 'signal', name: '信号 · 矩形回声', cells: Array.from({ length: CELL_COUNT }, (_, i) => {
      const x = i % COLS, y = Math.floor(i / COLS);
      return Number(x > 4 && x < 27 && y > 1 && y < 10 && (x < 7 || x > 24 || y < 4 || y > 7));
    }), hold: 1.4 },
    { id: 'close', name: '谢幕 · 全屏脉冲', cells: Array(CELL_COUNT).fill(1), hold: 1.0 },
  ];
  return {
    version: 2, title: '黄铜序曲',
    scenes,
    rules: { order: 'radial', capacity: 20, duration: 180, stagger: 12 },
    sound: { enabled: true, volume: 0.32, tone: 0.55, spread: 0.8 },
    robust: createRobustSpec(),
    plan: createEmptyPlan(),
  };
}

/**
 * 供应商响应参数域：
 *  p0 供电裕量（影响各板启动迟延，负相关）
 *  p1 总线拥塞（影响迟延，正相关）
 *  p2 温度漂移（影响转动时长，正相关）
 *  p3 批次一致性（抑制时长分散）
 * 线性关联把四个参数绑成一个凸多面体，因此逐片最慢值无法同时发生。
 */
export function createRobustSpec(): RobustSpec {
  const parameters = [
    { id: 'p0', name: '供电裕量', lb: -1, ub: 1, nominal: 0 },
    { id: 'p1', name: '总线拥塞', lb: 0, ub: 1, nominal: 0.3 },
    { id: 'p2', name: '温度漂移', lb: -1, ub: 1, nominal: 0 },
    { id: 'p3', name: '批次一致性', lb: 0, ub: 1, nominal: 0.6 },
  ];
  const links = [
    { a: [1, 1, 0, 0], b: 1.4, note: '供电裕量与总线拥塞互斥：p0 + p1 ≤ 1.4' },
    { a: [0, 0, 1, -1], b: 0.3, note: '温度受批次约束：p2 − p3 ≤ 0.3' },
    { a: [0, 1, 0, 1], b: 1.5, note: '拥塞与一致性上限：p1 + p3 ≤ 1.5' },
  ];
  // 32×12 圆片按列均分到四块控制板，每块 8 列。
  const boardCells = (fromCol: number, toCol: number) =>
    Array.from({ length: CELL_COUNT }, (_, i) => (i % COLS >= fromCol && i % COLS < toCol ? i : -1)).filter(i => i >= 0);
  const boards = [
    {
      id: 'b0', name: '控制板 A · 左段', cells: boardCells(0, 8),
      latency: { base: 0.030, coef: [-0.012, 0.045, 0, 0] },
      rotation: { base: 0.180, coef: [0, 0, 0.030, -0.010] },
    },
    {
      id: 'b1', name: '控制板 B · 中左', cells: boardCells(8, 16),
      latency: { base: 0.034, coef: [-0.010, 0.052, 0, 0] },
      rotation: { base: 0.188, coef: [0, 0, 0.034, -0.012] },
    },
    {
      id: 'b2', name: '控制板 C · 中右', cells: boardCells(16, 24),
      latency: { base: 0.032, coef: [-0.011, 0.048, 0, 0] },
      rotation: { base: 0.184, coef: [0, 0, 0.032, -0.011] },
    },
    {
      id: 'b3', name: '控制板 D · 右段', cells: boardCells(24, 32),
      latency: { base: 0.036, coef: [-0.009, 0.055, 0, 0] },
      rotation: { base: 0.192, coef: [0, 0, 0.036, -0.013] },
    },
  ];
  return { parameters, links, boards, readWindow: 0.35 };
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

export function createEmptyPlan(): RobustPlan {
  return {
    commands: [],
    tightened: null,
    witnesses: [],
    verification: { original: emptyVerification(), tightened: emptyVerification() },
  };
}
