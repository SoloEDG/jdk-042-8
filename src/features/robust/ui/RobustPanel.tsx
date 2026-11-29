import type { ShowDocument, VerificationStatus } from '../../../shared/types';
import { conservativeEnvelope, envelopePeak } from '../lib/timing';
import type { RobustState, PlanKey } from '../model/useRobustVerification';

interface Props {
  document: ShowDocument;
  state: RobustState;
  onVerify: (key: PlanKey) => void;
  onTighten: () => void;
  onSampleNominal: () => void;
  onSelectWitness: (id: string) => void;
  activeWitnessId?: string;
}

const VERDICT_LABEL: Record<VerificationStatus['verdict'], { text: string; cls: string }> = {
  guaranteed: { text: '已保证 · 全域安全', cls: 'ok' },
  violated: { text: '存在违规见证', cls: 'bad' },
  unconfirmed: { text: '未确认', cls: 'warn' },
  invalid_domain: { text: '参数域非法', cls: 'bad' },
};

function StatusRow({ label, value }: { label: string; value: VerificationStatus['concurrency'] }) {
  const map = { safe: ['安全', 'ok'], violated: ['违规', 'bad'], unconfirmed: ['未确认', 'warn'] } as const;
  const [text, cls] = map[value];
  return <span className={`robust-chip ${cls}`}>{label} <b>{text}</b></span>;
}

export function RobustPanel({ document, state, onVerify, onTighten, onSampleNominal, onSelectWitness, activeWitnessId }: Props) {
  const env = conservativeEnvelope(document, document.plan.commands);
  const envPeak = envelopePeak(env);
  const original = state.original;
  const verdict = VERDICT_LABEL[original.verdict];

  return (
    <section className="panel robust-panel">
      <div className="panel-title"><h2>稳健演出规划</h2><span className="mono">ROBUST / LP</span></div>

      <div className="robust-params">
        <h3>供应商响应参数（{document.robust.parameters.length}/6）</h3>
        <div className="param-grid">
          {document.robust.parameters.map((p, i) => (
            <div key={p.id} className="param-row">
              <span title={p.name}>{p.name}</span>
              <b className="mono">{p.lb.toFixed(2)} ≤ p{i} ≤ {p.ub.toFixed(2)}</b>
              <small className="mono">标称 {p.nominal.toFixed(2)}</small>
            </div>
          ))}
        </div>
        <div className="link-list">
          {document.robust.links.map((link, i) => (
            <p key={i} className="hint mono" title={link.note}>{link.note ?? link.a.map((a, k) => `${a}·p${k}`).join(' + ')} ≤ {link.b}</p>
          ))}
        </div>
      </div>

      <div className="robust-envelope">
        <div><span>保守包络峰值（逐片最坏拼盘）</span><b className="mono">{envPeak}</b></div>
        <div><span>容量上限</span><b className="mono">{document.rules.capacity}</b></div>
        <p className="hint">包络把每片的独立最坏值拼在一起，这些最坏值受参数关联约束通常无法同时发生；它只作对照，不参与无解判定。</p>
      </div>

      <div className={`robust-verdict ${verdict.cls}`}>
        <b>{verdict.text}</b>
        <div className="robust-chips">
          <StatusRow label="真实并发" value={original.concurrency} />
          <StatusRow label="可读窗口" value={original.legibility} />
        </div>
        {original.checkedAt && <p className="hint">{original.note}</p>}
      </div>

      <div className="robust-actions">
        <button className="wide primary-outline" disabled={state.running} onClick={() => onVerify('original')}>
          {state.running ? '验证中…' : '验证原始固定计划'}
        </button>
        <button className="wide" disabled={state.running} onClick={onTighten}>生成更少等待计划并验证</button>
        <button className="wide" disabled={state.running} onClick={onSampleNominal}>用标称参数采样（不构成安全证明）</button>
      </div>

      {state.hasTightened && (
        <div className="robust-tightened">
          <h3>收紧计划</h3>
          <span className={`robust-chip ${VERDICT_LABEL[state.tightened.verdict].cls}`}>{VERDICT_LABEL[state.tightened.verdict].text}</span>
          <button className="wide" disabled={state.running} onClick={() => onVerify('tightened')}>重新验证收紧计划</button>
        </div>
      )}

      <div className="robust-witnesses">
        <h3>参数见证（{state.witnesses.length}）</h3>
        {state.witnesses.length === 0 && <p className="hint">验证发现违规或主动采样后，可在此逐片回放；声音与画面使用同一组参数。</p>}
        {state.witnesses.map(w => (
          <button key={w.id} className={`witness-row ${activeWitnessId === w.id ? 'selected' : ''} ${w.kind}`} onClick={() => onSelectWitness(w.id)}>
            <span className="witness-kind">{w.kind === 'violation' ? '违规' : w.kind === 'boundary' ? '边界' : '采样'}</span>
            <span className="witness-title">{w.title}</span>
            <small className="mono">[{w.point.map(v => v.toFixed(2)).join(', ')}]</small>
          </button>
        ))}
      </div>
    </section>
  );
}
