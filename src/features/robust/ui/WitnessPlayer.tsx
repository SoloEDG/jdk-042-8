import { useEffect, useMemo, useRef, useState } from 'react';
import type { ShowDocument, Witness, PerformancePlan, SoundSettings } from '../../../shared/types';
import { instantiate } from '../lib/timing';
import { samplePlan, formatTime } from '../../choreography';
import { drawBoard, BOARD_HEIGHT, BOARD_WIDTH } from '../../patterns';
import { scheduleSound } from '../../sound';
import { recordPerformance } from '../../recording/lib/encode';
import { downloadBlob, safeName } from '../../recording/lib/download';

interface Props {
  document: ShowDocument;
  witness: Witness | null;
  onClose: () => void;
}

/** 把实例化的真实运动区间转成既有 samplePlan/声音引擎可消费的 PerformancePlan。 */
function toPerformancePlan(document: ShowDocument, witness: Witness): PerformancePlan {
  const inst = instantiate(document, document.plan.commands, witness.point);
  return {
    events: inst.events,
    cues: inst.cues.map(c => ({
      sceneId: c.sceneId, start: c.commandStart, settled: c.lastSettle, end: c.windowEnd, flips: 0,
    })),
    duration: inst.duration,
    peak: 0,
  };
}

export function WitnessPlayer({ document, witness, onClose }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const audioRef = useRef<AudioContext | null>(null);
  const stopSoundRef = useRef<(() => void) | null>(null);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [recording, setRecording] = useState(false);
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const anchor = useRef({ stamp: 0, time: 0 });

  const plan = useMemo(() => (witness ? toPerformancePlan(document, witness) : null), [document, witness]);
  const sound: SoundSettings = document.sound;

  useEffect(() => {
    if (!witness || !plan) return;
    setTime(0);
    return () => { stopSoundRef.current?.(); void audioRef.current?.close(); audioRef.current = null; };
  }, [witness, plan]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    if (!playing || !plan) return;
    let frame = 0;
    const tick = () => {
      const next = Math.min(plan.duration, anchor.current.time + (performance.now() - anchor.current.stamp) / 1000);
      setTime(next);
      if (next >= plan.duration) { setPlaying(false); stopSoundRef.current?.(); }
      else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, plan]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !plan) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    drawBoard(ctx, samplePlan(plan, time), canvas.width, canvas.height);
  }, [time, plan]);

  async function play() {
    if (!plan || !witness) return;
    stopSoundRef.current?.();
    if (sound.enabled && sound.volume > 0) {
      const audio = audioRef.current ?? new AudioContext();
      audioRef.current = audio;
      await audio.resume();
      stopSoundRef.current = scheduleSound(audio, audio.destination, plan, sound, time >= plan.duration ? 0 : time);
    }
    const start = time >= plan.duration ? 0 : time;
    anchor.current = { stamp: performance.now(), time: start };
    setTime(start);
    setPlaying(true);
  }

  // 录制该见证：recordPerformance 内部用同一个 plan 驱动画面与机械声，保证声画同参数、不混用理想时刻。
  async function record() {
    if (!plan || !witness || recording) return;
    const abort = new AbortController();
    abortRef.current = abort;
    setRecording(true); setProgress(0); setMessage('正在按见证参数逐片录制，请保持页面可见。');
    try {
      const blob = await recordPerformance(plan, sound, setProgress, abort.signal);
      downloadBlob(blob, `${safeName(document.title)}-见证-${witness.kind}.webm`);
      setMessage('见证录像已下载。');
    } catch (error) {
      setMessage(error instanceof DOMException && error.name === 'AbortError' ? '录制已取消。' : error instanceof Error ? error.message : '录制失败。');
    } finally {
      abortRef.current = null; setRecording(false);
    }
  }

  if (!witness || !plan) return null;
  return (
    <div className="witness-player" role="dialog" aria-modal="true">
      <div className="witness-player-head">
        <div>
          <b>{witness.title}</b>
          <p className="hint">{witness.detail}</p>
        </div>
        <button aria-label="关闭见证回放" onClick={() => { stopSoundRef.current?.(); setPlaying(false); onClose(); }}>×</button>
      </div>
      <canvas ref={canvasRef} width={BOARD_WIDTH} height={BOARD_HEIGHT} className="board" />
      <div className="witness-params mono">
        {document.robust.parameters.map((p, i) => (
          <span key={p.id}>{p.name}=<b>{witness.point[i].toFixed(3)}</b></span>
        ))}
      </div>
      <p className="hint">画面与机械声均由这同一组参数实例化，未混用理想命令时刻。</p>
      <div className="transport">
        <button className="play-button" disabled={recording} onClick={playing ? () => { stopSoundRef.current?.(); setPlaying(false); } : play}>
          {playing ? 'Ⅱ 暂停' : '▶ 按此参数播放'}
        </button>
        <button className="record-button" disabled={recording} onClick={record}>● 录制此见证</button>
        {recording && <button onClick={() => abortRef.current?.abort()}>取消</button>}
        <span className="mono">{formatTime(time)} / {formatTime(plan.duration)}</span>
      </div>
      {recording && <progress value={progress} max={1} />}
      {message && <p className="hint" role="status">{message}</p>}
    </div>
  );
}
