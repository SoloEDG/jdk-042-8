import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Command, ShowDocument, VerificationStatus, Witness } from '../../../shared/types';
import { verifyPlan, buildAndVerifyTightened, sampleWitness } from '../lib/service';
import { emptyVerification } from '../../../shared/defaults';

export type PlanKey = 'original' | 'tightened';

export interface RobustState {
  original: VerificationStatus;
  tightened: VerificationStatus;
  witnesses: Witness[];
  running: boolean;
  hasTightened: boolean;
  tightenedCommands: Command[] | null;
}

/** 稳健验证的 React 状态封装：验证、收紧、见证都随演出文件保存，未完成即保持未确认。 */
export function useRobustVerification(document: ShowDocument) {
  const saved = document.plan.verification;
  const [state, setState] = useState<RobustState>({
    original: saved.original ?? emptyVerification(),
    tightened: saved.tightened ?? emptyVerification(),
    witnesses: document.plan.witnesses ?? [],
    running: false,
    hasTightened: Array.isArray(document.plan.tightened) && document.plan.tightened.length > 0,
    tightenedCommands: document.plan.tightened ?? null,
  });

  // 原始命令结构一旦变化（编辑场景/规则会重建计划），就丢弃过期的验证与收紧结果，保持未确认。
  const signatureRef = useRef('');
  useEffect(() => {
    const signature = JSON.stringify(document.plan.commands.map(c => `${c.cell}:${c.sceneId}:${c.commandAt.toFixed(4)}`));
    if (signatureRef.current !== '' && signature !== signatureRef.current) {
      setState(prev => ({
        ...prev,
        original: emptyVerification(),
        tightened: emptyVerification(),
        hasTightened: false,
        tightenedCommands: null,
        witnesses: [],
      }));
    }
    signatureRef.current = signature;
  }, [document.plan.commands]);

  const runVerification = useCallback((key: PlanKey) => {
    setState(prev => ({ ...prev, running: true }));
    // 让 UI 先进入运行态，再在下一帧执行计算量较大的 LP 验证。
    setTimeout(() => {
      const commands = key === 'original' ? document.plan.commands
        : (key === 'tightened' ? state.tightenedCommands : null);
      if (!commands || !commands.length) {
        setState(prev => ({ ...prev, running: false }));
        return;
      }
      const outcome = verifyPlan(document, commands, document.plan.witnesses);
      setState(prev => ({
        ...prev,
        running: false,
        witnesses: outcome.witnesses,
        [key]: outcome.status,
      }));
    }, 30);
  }, [document, state.tightenedCommands]);

  const buildTightened = useCallback(() => {
    setState(prev => ({ ...prev, running: true }));
    setTimeout(() => {
      const result = buildAndVerifyTightened(document);
      if (!result) {
        setState(prev => ({ ...prev, running: false }));
        return;
      }
      setState(prev => ({
        ...prev,
        running: false,
        hasTightened: true,
        tightenedCommands: result.commands,
        tightened: result.outcome.status,
        witnesses: result.outcome.witnesses,
      }));
    }, 30);
  }, [document]);

  const addSample = useCallback((point: number[]) => {
    setState(prev => {
      const witness = sampleWitness(document, point);
      return { ...prev, witnesses: [witness, ...prev.witnesses].slice(0, 30) };
    });
  }, [document]);

  const reset = useCallback(() => {
    setState({
      original: emptyVerification(),
      tightened: emptyVerification(),
      witnesses: [],
      running: false,
      hasTightened: Array.isArray(document.plan.tightened) && document.plan.tightened.length > 0,
      tightenedCommands: document.plan.tightened ?? null,
    });
  }, [document]);

  const patch = useMemo(() => ({
    verification: { original: state.original, tightened: state.tightened },
    witnesses: state.witnesses,
    tightened: state.tightenedCommands,
  }), [state.original, state.tightened, state.witnesses, state.tightenedCommands]);

  return { state, runVerification, buildTightened, addSample, reset, patch };
}
