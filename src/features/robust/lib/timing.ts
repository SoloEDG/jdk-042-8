import { CELL_COUNT, type Affine, type BoardModel, type Command, type FlipEvent, type RobustSpec, type ShowDocument } from '../../../shared/types';
import { orderCells } from '../../rules';

export type TimedEvent = FlipEvent;

/** 取一个圆片所属控制板的响应模型。 */
export function boardOfCell(spec: RobustSpec, cell: number): BoardModel | null {
  return spec.boards.find(board => board.cells.includes(cell)) ?? null;
}

export function evalAffine(expr: Affine, point: number[]): number {
  return expr.base + expr.coef.reduce((sum, coef, k) => sum + coef * (point[k] ?? 0), 0);
}

/** 找不到板时的回退模型（零迟延、使用规则中的标称翻转时长）。 */
function fallbackBoard(durationSeconds: number): BoardModel {
  return { id: '__fallback__', name: '未建模', cells: [], latency: { base: 0, coef: [] }, rotation: { base: durationSeconds, coef: [] } };
}

export interface InstantiatedPlan {
  events: TimedEvent[];
  /** 每个场景：命令起点、真实最早启动、真实最晚就位、可读窗口结束（下一场命令起点或结尾）。 */
  cues: { sceneId: string; commandStart: number; firstStart: number; lastSettle: number; windowEnd: number }[];
  duration: number;
}

/**
 * 用一组具体参数把固定启动计划实例化为真实运动区间。
 * 启动迟延与转动时长都来自板模型的仿射表达式；声音与画面在同一组参数下生成，不混用理想时刻。
 */
export function instantiate(document: ShowDocument, commands: Command[], point: number[]): InstantiatedPlan {
  const fallback = fallbackBoard(document.rules.duration / 1000);
  const events: TimedEvent[] = [];
  let cells = Array(CELL_COUNT).fill(0) as number[];
  const sceneCells = new Map(document.scenes.map(scene => [scene.id, scene.cells]));

  for (const command of commands) {
    const board = boardOfCell(document.robust, command.cell) ?? fallback;
    const latency = evalAffine(board.latency, point);
    const rotation = Math.max(0, evalAffine(board.rotation, point));
    const start = command.commandAt + latency;
    const end = start + rotation;
    const target = sceneCells.get(command.sceneId)?.[command.cell] ?? cells[command.cell];
    events.push({ cell: command.cell, from: cells[command.cell], to: target, start, end, sceneId: command.sceneId });
    cells[command.cell] = target;
  }

  const byScene = new Map<string, TimedEvent[]>();
  for (const event of events) {
    const list = byScene.get(event.sceneId) ?? [];
    list.push(event);
    byScene.set(event.sceneId, list);
  }
  const commandStartByScene = new Map<string, number>();
  for (const command of commands) {
    if (!commandStartByScene.has(command.sceneId)) commandStartByScene.set(command.sceneId, command.commandAt);
  }

  const sceneIds = document.scenes.map(s => s.id);
  const firstCommand = sceneIds.map(id => commandStartByScene.get(id) ?? 0);
  const cues = sceneIds.map((id, i) => {
    const list = byScene.get(id) ?? [];
    const commandStart = firstCommand[i];
    const firstStart = list.length ? Math.min(...list.map(e => e.start)) : commandStart;
    const lastSettle = list.length ? Math.max(...list.map(e => e.end)) : commandStart;
    const windowEnd = i + 1 < sceneIds.length ? firstCommand[i + 1] : lastSettle + document.scenes[i].hold;
    return { sceneId: id, commandStart, firstStart, lastSettle, windowEnd };
  });
  const last = cues[cues.length - 1];
  const duration = last ? last.lastSettle + document.scenes[document.scenes.length - 1].hold : 0;
  return { events, cues, duration };
}

/**
 * 从当前翻转规则生成一份固定启动计划（理想命令时刻）。
 * 复用既有编舞的容量/错开调度；真实运动由参数实例化得到，命令时刻本身不含不确定度。
 */
export function buildCommands(document: ShowDocument): Command[] {
  const commands: Command[] = [];
  let cells = Array(CELL_COUNT).fill(0) as number[];
  let cursor = 0;
  const { capacity, duration, stagger, order } = document.rules;
  for (const scene of document.scenes) {
    const changed = orderCells(scene.cells.flatMap((value, i) => value !== cells[i] ? [i] : []), order);
    const slots = Array(capacity).fill(cursor) as number[];
    let nextStart = cursor;
    let maxSlotEnd = cursor;
    for (const cell of changed) {
      const slot = slots.indexOf(Math.min(...slots));
      const commandAt = Math.max(nextStart, slots[slot]);
      commands.push({ cell, sceneId: scene.id, commandAt });
      const slotEnd = commandAt + duration / 1000;
      slots[slot] = slotEnd;
      nextStart = commandAt + stagger / 1000;
      maxSlotEnd = Math.max(maxSlotEnd, slotEnd);
    }
    // 下一场必须在本场全部命令槽位释放之后再开始，保证跨场景不交错、命令时刻单调。
    cursor = changed.length ? maxSlotEnd + scene.hold : cursor + scene.hold;
    cells = [...scene.cells];
  }
  return commands;
}

/** 单条仿射表达式在盒式域上的独立最坏值（忽略参数关联，逐坐标取最坏）。 */
export function independentWorst(expr: Affine, spec: RobustSpec): number {
  return expr.base + expr.coef.reduce((sum, c, k) => {
    const p = spec.parameters[k];
    if (!p) return sum;
    return sum + Math.max(c * p.lb, c * p.ub);
  }, 0);
}

/**
 * 保守包络：对每条事件独立取迟延上界、转动时长上界，拼成「逐片最坏」虚拟区间。
 * 这些最坏值通常无法在同一组参数下同时发生（参数被关联与共享约束绑定），
 * 因此包络只用于对照，绝不作为无解判定的依据。
 */
export function conservativeEnvelope(document: ShowDocument, commands: Command[]) {
  const fallback = fallbackBoard(document.rules.duration / 1000);
  return commands.map(command => {
    const board = boardOfCell(document.robust, command.cell) ?? fallback;
    const latencyWorst = independentWorst(board.latency, document.robust);
    const rotationWorst = Math.max(0, independentWorst(board.rotation, document.robust));
    return {
      cell: command.cell,
      sceneId: command.sceneId,
      worstStart: command.commandAt + latencyWorst,
      worstEnd: command.commandAt + latencyWorst + rotationWorst,
    };
  });
}

/** 时间量化精度（秒）：把浮点误差内重合的端点视为同一时刻，避免平移后误计重叠。 */
export const TIME_EPS = 1e-6;
function quantize(t: number): number {
  return Math.round(t / TIME_EPS) * TIME_EPS;
}

/** 保守包络下的峰值并发：对最坏虚拟区间做扫描线（同时刻先结束后开始）。 */
export function envelopePeak(envelope: { worstStart: number; worstEnd: number }[]): number {
  const boundaries = envelope.flatMap(e => [{ t: quantize(e.worstStart), d: 1 }, { t: quantize(e.worstEnd), d: -1 }])
    .sort((a, b) => a.t - b.t || a.d - b.d);
  let active = 0, peak = 0;
  for (const x of boundaries) { active += x.d; peak = Math.max(peak, active); }
  return peak;
}
