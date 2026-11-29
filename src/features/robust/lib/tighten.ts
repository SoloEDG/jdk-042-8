import type { Command, ShowDocument } from '../../../shared/types';
import { independentWorst } from './timing';

export interface TightenResult {
  commands: Command[];
  /** 每个场景相对原计划削减的等待（秒）。 */
  savings: { sceneId: string; seconds: number }[];
  totalSaved: number;
}

/**
 * 生成「更少等待而仍有保证」的启动计划。
 *
 * 两步保证：
 *  1) 场景内部用「容量安全调度」重排：以各板转动时长在合法参数域上的独立最坏值为槽位占用，
 *     同一时刻最多 capacity 枚圆片在途，从结构上保证真实并发不超容量（最坏时长是可靠上界）。
 *  2) 场景之间用 LP 精确求每场 max_p lastSettle（可证边界），令下一场起点 = 该上界 + readWindow，
 *     保证任意合法参数下可读窗口成立。
 * 最后再交精确验证器复核；预算耗尽或仍违规则返回 null，绝不产出无保证计划。
 */
export function tightenPlan(
  document: ShowDocument,
  concurrencyCheck: (doc: ShowDocument, commands: Command[]) => { violated: boolean; budgetExhausted: boolean },
  grid = 0.02,
): TightenResult | null {
  const original = document.plan.commands;
  const sceneIds = document.scenes.map(s => s.id);
  const byScene = new Map<string, Command[]>();
  for (const c of original) {
    const list = byScene.get(c.sceneId) ?? [];
    list.push(c);
    byScene.set(c.sceneId, list);
  }
  const originalStart = new Map<string, number>();
  for (const id of sceneIds) {
    const list = byScene.get(id) ?? [];
    if (list.length) originalStart.set(id, Math.min(...list.map(c => c.commandAt)));
  }
  const originalEnd = original.length ? Math.max(...original.map(c => c.commandAt)) : 0;
  const cap = document.rules.capacity;

  // 每块板的最坏启动迟延与最坏转动时长（独立最坏值，构成可靠包络）。
  const worstLatency = new Map<number, number>();
  const worstRotation = new Map<number, number>();
  for (const board of document.robust.boards) {
    const lat = Math.max(0, independentWorst(board.latency, document.robust));
    const rot = Math.max(0, independentWorst(board.rotation, document.robust));
    for (const cell of board.cells) { worstLatency.set(cell, lat); worstRotation.set(cell, rot); }
  }
  const fallbackLatency = 0;
  const fallbackWorst = document.rules.duration / 1000;

  // ---- 第 1 步：每场内部容量安全调度，输出相对本场起点的偏移 ----
  // 关键：conservativeEnvelope 对每条命令独立取最坏迟延/时长，因此同槽位两条相邻命令的
  // 独立包络区间也必须严格不相交。维护每条槽位「上一命令的最坏结束绝对时刻」freeAt，
  // 令新命令的最坏启动 (cmdAt + lat_new) 不早于 freeAt —— 两条包络区间于是首尾相接而不重叠。
  const safeOffsetWithCell = new Map<string, { cell: number; offset: number }[]>();
  for (const id of sceneIds) {
    const list = byScene.get(id) ?? [];
    const ordered = [...list].sort((a, b) => a.commandAt - b.commandAt || a.cell - b.cell);
    const freeAt = Array(cap).fill(0) as number[];
    const pieces: { cell: number; offset: number }[] = [];
    for (const command of ordered) {
      const lat = worstLatency.get(command.cell) ?? fallbackLatency;
      const rot = worstRotation.get(command.cell) ?? fallbackWorst;
      const slot = freeAt.indexOf(Math.min(...freeAt));
      const commandAt = Math.max(0, freeAt[slot] - lat);
      pieces.push({ cell: command.cell, offset: commandAt });
      // 该槽位下一命令必须等这条命令的独立最坏区间结束之后。
      freeAt[slot] = commandAt + lat + rot;
    }
    safeOffsetWithCell.set(id, pieces);
  }

  // ---- 第 2 步：求每场在内部安全调度下的包络最坏结束时刻 ----
  // 用包络（而非 LP 真实极值）分隔场景，确保跨场景的最坏区间也不重叠，
  // 从而整份计划的包络峰值 ≤ cap，精确验证可由预检直接确认，无需昂贵搜索。
  const envelopeWorstEnd = new Map<string, number>();
  for (const id of sceneIds) {
    const pieces = safeOffsetWithCell.get(id) ?? [];
    let worstEnd = 0;
    for (const piece of pieces) {
      const lat = worstLatency.get(piece.cell) ?? fallbackLatency;
      const rot = worstRotation.get(piece.cell) ?? fallbackWorst;
      worstEnd = Math.max(worstEnd, piece.offset + lat + rot);
    }
    envelopeWorstEnd.set(id, worstEnd);
  }

  // 用安全内部偏移 + 包络场景间隔组装候选计划，并按需加裕量重试。
  for (let step = 0; step < 64; step++) {
    const margin = step * grid;
    const sceneStart = new Map<string, number>();
    let previousEnd = 0;
    sceneIds.forEach((id, k) => {
      if (k === 0) { sceneStart.set(id, 0); previousEnd = envelopeWorstEnd.get(id) ?? 0; return; }
      // 下一场起点须晚于上一场包络最坏结束 + 可读窗口，保证跨场景不重叠且可读。
      const next = ceilGrid(previousEnd + document.robust.readWindow + margin, grid);
      sceneStart.set(id, next);
      previousEnd = next + (envelopeWorstEnd.get(id) ?? 0);
    });

    const commands: Command[] = [];
    for (const id of sceneIds) {
      const start = sceneStart.get(id) ?? 0;
      for (const piece of safeOffsetWithCell.get(id) ?? []) {
        commands.push({ cell: piece.cell, sceneId: id, commandAt: start + piece.offset });
      }
    }

    const check = concurrencyCheck(document, commands);
    const newEnd = commands.length ? Math.max(...commands.map(c => c.commandAt)) : 0;
    if (check.budgetExhausted) return null;
    if (check.violated) continue;

    if (newEnd > originalEnd + 1e-9) return null;
    const savings = sceneIds.map(id => {
      const before = originalStart.get(id);
      const after = sceneStart.get(id) ?? 0;
      return { sceneId: id, seconds: before === undefined ? 0 : Math.max(0, before - after) };
    }).filter(s => s.seconds > 0);
    return { commands, savings, totalSaved: Math.max(0, originalEnd - newEnd) };
  }
  return null;
}

function ceilGrid(value: number, grid: number): number {
  return Math.ceil(value / grid - 1e-9) * grid;
}
