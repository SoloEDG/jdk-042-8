import type { Command, ShowDocument, VerificationStatus, Witness } from '../../../shared/types';
import { conservativeEnvelope, envelopePeak, instantiate } from './timing';
import { buildDomain, domainFeasible, makeWitness, nominalPoint, peakAtPoint, verifyConcurrency, verifyLegibility } from './verify';
import { tightenPlan } from './tighten';

export interface VerificationOutcome {
  status: VerificationStatus;
  witnesses: Witness[];
}

/**
 * 对一份固定启动计划做完整稳健验证。
 * 结论分三档：
 *  - guaranteed：并发与可读性都在整个合法参数域上被精确证明安全；
 *  - violated：找到一组合法参数确实触发违规，见证可逐片回放；
 *  - unconfirmed：计算预算耗尽等原因未能完成证明，绝不冒充安全。
 * 保守包络只作为对照展示，不参与最终判定。
 */
export function verifyPlan(document: ShowDocument, commands: Command[], existing: Witness[]): VerificationOutcome {
  const domain = buildDomain(document.robust);
  const witnesses = existing.filter(w => w.kind === 'sample' || w.kind === 'boundary').map(w => ({ ...w }));

  if (!domainFeasible(domain)) {
    return {
      status: {
        verdict: 'invalid_domain',
        concurrency: 'unconfirmed',
        legibility: 'unconfirmed',
        envelope: { concurrencySafe: false, legibilitySafe: false },
        checkedAt: Date.now(),
        note: '合法参数域为空（上下界与关联约束矛盾），无法验证。',
      },
      witnesses,
    };
  }

  // ---- 保守包络对照（逐片最坏值拼盘，可能永远无法同时发生）----
  const envelope = conservativeEnvelope(document, commands);
  const envPeak = envelopePeak(envelope);
  const envelopeConcurrencySafe = envPeak <= document.rules.capacity;

  // ---- 精确并发验证 ----
  const concurrency = verifyConcurrency(document, commands);
  // ---- 精确可读窗口验证（纯 LP）----
  const legibility = verifyLegibility(document, commands);

  let concurrencyState: VerificationStatus['concurrency'] = 'unconfirmed';
  let legibilityState: VerificationStatus['legibility'] = 'unconfirmed';
  let violationWitness: Witness | undefined;
  const notes: string[] = [];

  if (concurrency.budgetExhausted) {
    notes.push(`并发分支定界在 ${concurrency.lpCalls} 次 LP 后超出预算，保持未确认。`);
  } else if (concurrency.violated && concurrency.witnessPoint) {
    concurrencyState = 'violated';
    const peak = peakAtPoint(document, commands, concurrency.witnessPoint);
    violationWitness = makeWitness(
      'violation',
      '真实并发超限见证',
      concurrency.witnessPoint,
      `该组参数下 ${peak} 枚圆片同时在途，超过容量 ${document.rules.capacity}。`,
      'concurrency',
    );
    witnesses.unshift(violationWitness);
    notes.push('存在合法参数使真实并发超限，已附可回放见证。');
  } else {
    concurrencyState = 'safe';
    notes.push(`已在整个合法参数域上证明并发不超过容量（${concurrency.lpCalls} 次 LP）。`);
  }

  if (legibility.budgetExhausted) {
    notes.push('可读窗口验证未能完成，保持未确认。');
  } else if (legibility.violated && legibility.witnessPoint) {
    legibilityState = 'violated';
    const point = legibility.witnessPoint;
    const inst = instantiate(document, commands, point);
    const cue = inst.cues.find(c => c.sceneId === legibility.sceneId);
    const gap = cue ? cue.windowEnd - cue.lastSettle : 0;
    violationWitness = makeWitness(
      'violation',
      '可读窗口不足见证',
      point,
      `场景「${legibility.sceneId}」在该组参数下稳定可读仅 ${gap.toFixed(3)}s，低于要求 ${document.robust.readWindow}s。`,
      'legibility',
    );
    witnesses.unshift(violationWitness);
    notes.push('存在合法参数使图案可读窗口不足，已附可回放见证。');
  } else {
    legibilityState = 'safe';
    notes.push(`已证明每个场景在全部合法参数下可读窗口 ≥ ${document.robust.readWindow}s。`);
  }

  if (!envelopeConcurrencySafe && concurrencyState === 'safe') {
    notes.push(`注意：保守包络峰值 ${envPeak} 超过容量，但这些逐片最坏值无法同时发生；可证边界确认实际安全。`);
  }

  const verdict: VerificationStatus['verdict'] =
    concurrencyState === 'violated' || legibilityState === 'violated'
      ? 'violated'
      : concurrencyState === 'safe' && legibilityState === 'safe'
        ? 'guaranteed'
        : 'unconfirmed';

  return {
    status: {
      verdict,
      concurrency: concurrencyState,
      legibility: legibilityState,
      witnessId: violationWitness?.id,
      envelope: { concurrencySafe: envelopeConcurrencySafe, legibilitySafe: envelopeLegibilitySafe(document, commands) },
      checkedAt: Date.now(),
      note: notes.join(' '),
    },
    witnesses,
  };
}

/** 包络层面的可读性对照：用逐片最坏就位时间与下一场最早命令比较。 */
function envelopeLegibilitySafe(document: ShowDocument, commands: Command[]): boolean {
  const envelope = conservativeEnvelope(document, commands);
  const sceneIds = document.scenes.map(s => s.id);
  const byScene = new Map<string, { worstEnd: number; minCommand: number }>();
  for (const id of sceneIds) byScene.set(id, { worstEnd: -Infinity, minCommand: Infinity });
  commands.forEach((c, i) => {
    const entry = byScene.get(c.sceneId)!;
    entry.worstEnd = Math.max(entry.worstEnd, envelope[i].worstEnd);
    entry.minCommand = Math.min(entry.minCommand, c.commandAt);
  });
  return sceneIds.every((id, k) => {
    const entry = byScene.get(id)!;
    if (k + 1 >= sceneIds.length) return true;
    const nextEntry = byScene.get(sceneIds[k + 1])!;
    return nextEntry.minCommand - entry.worstEnd + 1e-9 >= document.robust.readWindow;
  });
}

export interface FullVerification {
  original: VerificationOutcome;
  tightened: VerificationOutcome | null;
}

/** 一键验证：原始计划 + 尝试生成并验证收紧计划。 */
export function verifyDocument(document: ShowDocument): FullVerification {
  const original = verifyPlan(document, document.plan.commands, document.plan.witnesses);
  let tightened: VerificationOutcome | null = null;
  if (document.plan.tightened) {
    tightened = verifyPlan(document, document.plan.tightened, original.witnesses);
  }
  return { original, tightened };
}

/** 生成更少等待计划并立即验证；无法保证安全时返回 null（不产出无保证计划）。 */
export function buildAndVerifyTightened(document: ShowDocument): { commands: Command[]; outcome: VerificationOutcome } | null {
  const result = tightenPlan(document, (doc, commands) => {
    const c = verifyConcurrency(doc, commands);
    return { violated: c.violated, budgetExhausted: c.budgetExhausted };
  });
  if (!result) return null;
  const outcome = verifyPlan(document, result.commands, document.plan.witnesses);
  if (outcome.status.verdict !== 'guaranteed') return null;
  return { commands: result.commands, outcome };
}

/** 采样一个参数点并生成 sample 见证（仅用于对照，明确标注不是安全证明）。 */
export function sampleWitness(document: ShowDocument, point: number[]): Witness {
  const peak = peakAtPoint(document, document.plan.commands, point);
  return makeWitness(
    'sample',
    '采样参数回放',
    point,
    `单次采样：该点峰值并发 ${peak}（采样通过不代表全域安全）。`,
  );
}

export { nominalPoint, instantiate };
