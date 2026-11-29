import { CELL_COUNT, type ShowDocument, type RobustSpec, type RobustPlan } from './types';
import { createRobustSpec, createEmptyPlan } from './defaults';
import { feasiblePoint } from '../features/robust/lib/lp';

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}
function finiteArray(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every(v => typeof v === 'number' && Number.isFinite(v));
}

function validateRobust(value: unknown, paramCount: { n: number }): RobustSpec {
  if (!value || typeof value !== 'object') throw new Error('稳健响应参数缺失。');
  const spec = value as RobustSpec;
  if (!Array.isArray(spec.parameters) || spec.parameters.length < 1 || spec.parameters.length > 6) {
    throw new Error('每块板最多共享六个参数，且至少需要一个参数。');
  }
  const ids = new Set<string>();
  for (const p of spec.parameters) {
    if (!p || typeof p.id !== 'string' || !p.id || ids.has(p.id)) throw new Error('参数标识重复或缺失。');
    ids.add(p.id);
    if (typeof p.name !== 'string' || p.name.length > 40) throw new Error('参数名称无效。');
    if (!inRange(p.lb, -100, 100) || !inRange(p.ub, -100, 100) || p.lb > p.ub) throw new Error('参数上下界无效（下界不得大于上界）。');
    if (!inRange(p.nominal, p.lb, p.ub)) throw new Error(`参数 ${p.name} 的标称值超出上下界。`);
  }
  const n = spec.parameters.length;
  paramCount.n = n;
  if (!Array.isArray(spec.links) || spec.links.length > 24) throw new Error('线性关联数量超出支持范围。');
  for (const link of spec.links) {
    if (!link || !finiteArray(link.a, n) || !inRange(link.b, -1000, 1000)) throw new Error('线性关联必须是与参数等长的有限系数向量。');
  }
  if (!Array.isArray(spec.boards) || spec.boards.length < 1 || spec.boards.length > 16) throw new Error('需要 1–16 块控制板模型。');
  const covered = new Set<number>();
  const boardIds = new Set<string>();
  for (const board of spec.boards) {
    if (!board || typeof board.id !== 'string' || !board.id || boardIds.has(board.id)) throw new Error('控制板标识重复或缺失。');
    boardIds.add(board.id);
    if (typeof board.name !== 'string' || board.name.length > 40) throw new Error('控制板名称无效。');
    if (!Array.isArray(board.cells) || !board.cells.length || board.cells.some(c => !Number.isInteger(c) || c < 0 || c >= CELL_COUNT)) {
      throw new Error('控制板覆盖的圆片索引无效。');
    }
    for (const c of board.cells) {
      if (covered.has(c)) throw new Error(`圆片 ${c} 被多块控制板重复覆盖。`);
      covered.add(c);
    }
    if (!board.latency || !finiteArray(board.latency.coef, n) || !inRange(board.latency.base, 0, 5)) throw new Error('启动迟延仿射式无效。');
    if (!board.rotation || !finiteArray(board.rotation.coef, n) || !inRange(board.rotation.base, 0.01, 5)) throw new Error('转动时长仿射式无效。');
  }
  if (!inRange(spec.readWindow, 0.05, 5)) throw new Error('可读窗口需在 0.05–5 秒之间。');
  const cloned = structuredClone(spec);
  // 参数域可行性：上下界与线性关联共同界定的多面体必须非空，否则属于非法参数域，拒绝导入。
  const lb = cloned.parameters.map(p => p.lb);
  const ub = cloned.parameters.map(p => p.ub);
  const rows = cloned.links.map(link => ({ a: link.a.slice(), b: link.b }));
  if (!domainNonEmpty(rows, lb, ub)) throw new Error('参数域为空：上下界与线性关联相互矛盾，导入已拒绝。');
  return cloned;
}

function domainNonEmpty(rows: { a: number[]; b: number }[], lb: number[], ub: number[]): boolean {
  try { return feasiblePoint(rows, lb, ub) !== null; }
  catch { return false; }
}

function validatePlan(value: unknown, n: number): RobustPlan {
  if (!value || typeof value !== 'object') throw new Error('固定启动计划缺失。');
  const plan = value as RobustPlan;
  if (!Array.isArray(plan.commands)) throw new Error('启动指令序列无效。');
  const sceneIds = new Set<string>();
  for (const command of plan.commands) {
    if (!command || typeof command.sceneId !== 'string' || !command.sceneId) throw new Error('启动指令缺少场景标识。');
    sceneIds.add(command.sceneId);
    if (!Number.isInteger(command.cell) || command.cell < 0 || command.cell >= CELL_COUNT) throw new Error('启动指令的圆片索引无效。');
    if (!inRange(command.commandAt, 0, 100000)) throw new Error('启动命令时刻无效。');
  }
  if (plan.tightened !== null) {
    if (!Array.isArray(plan.tightened)) throw new Error('收紧计划格式无效。');
    for (const command of plan.tightened) {
      if (!command || typeof command.sceneId !== 'string' || !Number.isInteger(command.cell) || !inRange(command.commandAt, 0, 100000)) {
        throw new Error('收紧计划中的启动指令无效。');
      }
    }
  }
  if (!Array.isArray(plan.witnesses)) throw new Error('参数见证列表无效。');
  for (const w of plan.witnesses) {
    if (!w || !finiteArray(w.point, n)) throw new Error('参数见证必须与参数等长。');
    if (!['violation', 'boundary', 'sample'].includes(w.kind)) throw new Error('见证类型无效。');
  }
  return structuredClone(plan);
}

export function validateDocument(value: unknown): ShowDocument {
  if (!value || typeof value !== 'object') throw new Error('请选择有效的演出文件。');
  const data = value as Record<string, unknown>;
  // v1 文件迁移：补齐稳健规划字段，原始编舞内容保留。
  const migrated: ShowDocument = data.version === 1
    ? migrateV1(value as unknown as ShowDocument)
    : (value as ShowDocument);
  if (migrated.version !== 2) throw new Error('这份演出文件的版本暂不支持。');
  if (typeof migrated.title !== 'string' || migrated.title.length > 80) throw new Error('演出名称无效。');
  if (!Array.isArray(migrated.scenes) || !migrated.scenes.length || migrated.scenes.length > 12) throw new Error('演出需要 1–12 个场景。');
  const ids = new Set<string>();
  for (const scene of migrated.scenes) {
    if (!scene || typeof scene.id !== 'string' || !scene.id || ids.has(scene.id)) throw new Error('场景标识重复或缺失。');
    ids.add(scene.id);
    if (typeof scene.name !== 'string' || scene.name.length > 80 || !inRange(scene.hold, 0.2, 5)) throw new Error('场景名称或驻留时间无效。');
    if (!Array.isArray(scene.cells) || scene.cells.length !== CELL_COUNT || !scene.cells.every(v => v === 0 || v === 1)) throw new Error('点阵数据需要完整的 32 × 12 个二值圆片。');
  }
  const r = migrated.rules, s = migrated.sound;
  if (!r || !['rows', 'columns', 'radial', 'scatter'].includes(r.order) || !inRange(r.capacity, 1, 48) || !Number.isInteger(r.capacity) || !inRange(r.duration, 80, 400) || !inRange(r.stagger, 0, 40)) throw new Error('翻转规则超出支持范围。');
  if (!s || typeof s.enabled !== 'boolean' || !inRange(s.volume, 0, 1) || !inRange(s.tone, 0, 1) || !inRange(s.spread, 0, 1)) throw new Error('声场参数无效。');

  const paramCount = { n: 0 };
  const robust = validateRobust(migrated.robust, paramCount);
  const plan = validatePlan(migrated.plan, paramCount.n);
  return structuredClone({ ...migrated, robust, plan });
}

function migrateV1(data: ShowDocument): ShowDocument {
  return {
    ...data,
    version: 2,
    robust: createRobustSpec(),
    plan: createEmptyPlan(),
  };
}
