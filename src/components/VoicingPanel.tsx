/**
 * 自动配声工作区：
 * - 候选目录按音乐时间排列，每个位置直接给出可用音高组、声部范围与锁定音；
 * - 双策略求解：逐位置（可较早预览）/ 整句最小化（需等待）；
 * - 预览不覆盖原声部，确认一次生成或替换本次声部组，取消保留原稿；
 * - 记录实际候选访问、等待与移动代价；求解期间修改候选会中断本次求解。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { AudioEngine } from '../audio/AudioEngine';
import { BAR_TICKS } from '../model/constants';
import { nameToMidi, pitchInfo } from '../model/pitches';
import { uid } from '../model/project';
import { buildSampleVoicingPlan } from '../model/sampleVoicing';
import type { Project, VoicingPlan, VoicingPosition } from '../model/types';
import {
  addVoicingCandidate,
  addVoicingPosition,
  buildAuditionProject,
  candidateStatuses,
  confirmVoicing,
  createGlobalStepper,
  createLocalStepper,
  removeVoicingCandidate,
  removeVoicingPosition,
  renameVoicing,
  runStepper,
  setVoicing,
  setVoicingLock,
  setVoicingPositionTime,
  setVoicingRanges,
  solveBlocks,
  type LocalStepper,
  type SolveRecord,
  type VoicingPreview,
} from '../model/voicing';

interface Props {
  project: Project;
  onApply: (fn: (p: Project) => Project | null) => void;
  onToast: (msg: string) => void;
  preview: VoicingPreview | null;
  onPreviewChange: (p: VoicingPreview | null) => void;
}

/**
 * 求解节拍延迟（毫秒/位置）：分块让出主线程，
 * 让“整句需等待、逐位置可较早预览”的差异可感知，并留出求解中编辑候选的窗口；
 * 记录中的等待耗时为实际墙钟时间。
 */
const GLOBAL_STEP_DELAY_MS = 150;
const LOCAL_STEP_DELAY_MS = 100;

interface SolveLogEntry {
  id: number;
  time: string;
  strategy: '整句' | '逐位置';
  revision: number;
  status: '完成' | '阻塞' | '已中断';
  detail: string;
}

export function VoicingPanel({ project, onApply, onToast, preview, onPreviewChange }: Props) {
  const plan = project.voicing;
  const [solving, setSolving] = useState<'global' | 'local' | null>(null);
  const [records, setRecords] = useState<{ global?: SolveRecord; local?: SolveRecord }>({});
  const [lastRecord, setLastRecord] = useState<SolveRecord | null>(null);
  const [log, setLog] = useState<SolveLogEntry[]>([]);
  const [auditioning, setAuditioning] = useState(false);
  const [newStart, setNewStart] = useState('0');
  const [newDuration, setNewDuration] = useState('480');
  const planRef = useRef<VoicingPlan | null>(plan);
  planRef.current = plan;
  const solveTokenRef = useRef(0);
  const logIdRef = useRef(0);
  const auditionRef = useRef<AudioEngine | null>(null);

  const blocks = useMemo(() => (plan ? solveBlocks(plan) : []), [plan]);

  // 方案被替换/清除时：中断进行中的求解，清空记录与预览
  const planId = plan?.id ?? null;
  useEffect(() => {
    solveTokenRef.current += 1;
    setSolving(null);
    setRecords({});
    setLastRecord(null);
    setLog([]);
    onPreviewChange(null);
    // onPreviewChange 为稳定的 setState
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planId]);

  useEffect(() => () => auditionRef.current?.dispose(), []);

  const pushLog = (e: Omit<SolveLogEntry, 'id' | 'time'>) => {
    logIdRef.current += 1;
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    setLog((ls) => [{ id: logIdRef.current, time, ...e }, ...ls].slice(0, 12));
  };

  const applyOp = (fn: (p: Project) => { ok: boolean; reason?: string; project?: Project }) => {
    onApply((p) => {
      const r = fn(p);
      if (!r.ok) {
        onToast(r.reason ?? '操作失败');
        return null;
      }
      return r.project!;
    });
  };

  const runSolve = async (strategy: 'global' | 'local') => {
    const cur = planRef.current;
    if (!cur || solving) return;
    const label = strategy === 'global' ? '整句' : '逐位置';
    if (blocks.length > 0) {
      pushLog({ strategy: label, revision: cur.revision, status: '阻塞', detail: blocks[0].message });
      onToast(`求解被阻塞：${blocks[0].message}`);
      return;
    }
    const token = ++solveTokenRef.current;
    const planIdAtStart = cur.id;
    const revision = cur.revision;
    const startedAt = Date.now();
    setSolving(strategy);
    const stepper = strategy === 'global' ? createGlobalStepper(cur, startedAt) : createLocalStepper(cur, startedAt);
    // 逐位置策略：从空链开始逐步预览；整句策略：完成前不出预览（需等待）
    if (strategy === 'local') onPreviewChange({ revision, strategy, complete: false, steps: [] });
    const result = await runStepper(stepper, {
      delayMs: strategy === 'global' ? GLOBAL_STEP_DELAY_MS : LOCAL_STEP_DELAY_MS,
      shouldAbort: () => {
        const now = planRef.current;
        return solveTokenRef.current !== token || !now || now.id !== planIdAtStart || now.revision !== revision;
      },
      onStep: () => {
        if (strategy === 'local') {
          const partial = (stepper as LocalStepper).partialSteps;
          onPreviewChange({ revision, strategy, complete: false, steps: partial.map((s) => ({ ...s, pitches: [...s.pitches] })) });
        }
      },
    });
    if (result === 'aborted') {
      pushLog({ strategy: label, revision, status: '已中断', detail: '求解期间候选目录被修订或发起了新求解，结果已丢弃（不以过期链确认）' });
      if (solveTokenRef.current === token) setSolving(null);
      return;
    }
    const out = stepper.outcome(Date.now());
    if (!out.ok) {
      pushLog({ strategy: label, revision, status: '阻塞', detail: out.blocks[0]?.message ?? '未知阻塞' });
      setSolving(null);
      return;
    }
    setRecords((r) => ({ ...r, [strategy]: out.record }));
    setLastRecord(out.record);
    onPreviewChange({ revision, strategy, complete: true, steps: out.record.steps });
    pushLog({
      strategy: label,
      revision,
      status: '完成',
      detail: `总移动 ${out.record.totalCost} · 候选访问 ${out.record.visits} 次 · 等待 ${out.record.durationMs}ms`,
    });
    setSolving(null);
  };

  const stale = !!plan && !!preview && preview.revision !== plan.revision;
  const canConfirm = !!plan && !!preview && preview.complete && !stale && !solving;

  const handleConfirm = () => {
    if (!plan || !preview) return;
    if (!canConfirm) {
      onToast(stale ? '候选目录已修订，预览结果过期，请重新求解' : '配声链不完整，不能确认');
      return;
    }
    onApply((p) => {
      const r = confirmVoicing(p, preview);
      if (!r.ok) {
        onToast(r.reason ?? '确认失败');
        return null;
      }
      return r.project!;
    });
    onPreviewChange(null);
    onToast('已生成/替换本次声部组（一笔可撤销；原谱未动）');
  };

  const audition = (voice: number | null) => {
    if (!plan || !preview || preview.steps.length === 0) return;
    const ap = buildAuditionProject(project, plan, preview.steps, voice);
    if (!auditionRef.current) {
      auditionRef.current = new AudioEngine({ onEnded: () => setAuditioning(false) });
    }
    auditionRef.current.play(ap);
    setAuditioning(true);
  };

  const stopAudition = () => {
    auditionRef.current?.stop();
    setAuditioning(false);
  };

  const loadSample = () => {
    applyOp((p) => setVoicing(p, buildSampleVoicingPlan()));
    onToast('已载入示例配声方案：逐位置 21 / 整句 7');
  };

  const createEmpty = () => {
    applyOp((p) =>
      setVoicing(p, {
        id: uid('voicing'),
        name: '新配声方案',
        voiceCount: 2,
        ranges: [
          { low: 48, high: 55 },
          { low: 60, high: 67 },
        ],
        positions: [],
        revision: 0,
        generatedTrackIds: [],
      }),
    );
  };

  if (!plan) {
    return (
      <div className="panel voicing-panel">
        <h3>自动配声工作区</h3>
        <div className="muted small">
          尚无配声方案。候选目录按音乐时间排列，每个位置直接给出可用音高组、声部数、各声部范围与可锁定音；音高只来自候选，不从和弦名猜音。
        </div>
        <div className="row gap">
          <button type="button" onClick={loadSample}>
            载入示例方案（局部21/整句7）
          </button>
          <button type="button" onClick={createEmpty}>
            新建空方案
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="panel voicing-panel">
      <h3>自动配声工作区</h3>

      <section>
        <div className="row">
          <label style={{ flex: 1 }}>
            方案名
            <input
              key={`${plan.id}:${plan.name}`}
              defaultValue={plan.name}
              onBlur={(e) => {
                const name = e.target.value.trim();
                if (name && name !== plan.name) applyOp((p) => renameVoicing(p, name));
              }}
            />
          </label>
        </div>
        <RangesEditor
          key={`${plan.id}:${plan.voiceCount}:${plan.ranges.map((r) => `${r.low}-${r.high}`).join(',')}`}
          plan={plan}
          onApply={(count, ranges) => applyOp((p) => setVoicingRanges(p, count, ranges))}
        />
        <div className="muted small">
          修订 {plan.revision} · {plan.positions.length} 个位置 · 已生成声部 {plan.generatedTrackIds.length} 条
        </div>
        <div className="row">
          <button type="button" onClick={loadSample}>
            载入示例方案
          </button>
          <button
            type="button"
            onClick={() => {
              applyOp((p) => setVoicing(p, null));
              onToast('已清除配声方案（已生成的声部保留为普通声部）');
            }}
          >
            清除方案
          </button>
        </div>
      </section>

      <section>
        <h3>候选目录（按音乐时间排列）</h3>
        {plan.positions.length === 0 && <div className="muted small">暂无位置。先添加位置，再为每个位置添加候选音高组。</div>}
        {plan.positions.map((pos, i) => (
          <div key={pos.id} className="vpos" data-posid={pos.id}>
            <div className="vpos-head">
              <strong>位置{i + 1}</strong>
              <span className="muted">
                起点 {pos.start} 刻（小节 {Math.floor(pos.start / BAR_TICKS) + 1}）· 时值 {pos.duration} 刻
              </span>
              <button type="button" onClick={() => applyOp((p) => removeVoicingPosition(p, pos.id))}>
                删除
              </button>
            </div>
            <TimeEditor
              key={`${pos.id}:${pos.start}:${pos.duration}`}
              pos={pos}
              onApply={(s, d) => applyOp((p) => setVoicingPositionTime(p, pos.id, s, d))}
            />
            <div className="vcand-list">
              {pos.candidates.length === 0 && <div className="muted small">（无候选：候选不足，无法成链）</div>}
              {candidateStatuses(plan, i).map((st) => (
                <div key={st.index} className={`vcand${st.admissible ? '' : ' invalid'}`}>
                  <span className="vcand-pitches">
                    #{st.index + 1} [{st.pitches.map((m) => `${pitchInfo(m).sharpName}(${m})`).join(' ')}]
                  </span>
                  {!st.admissible && <span className="vreason">⚠ {st.reasons.join('；')}</span>}
                  <button type="button" title="删除候选" onClick={() => applyOp((p) => removeVoicingCandidate(p, pos.id, st.index))}>
                    ×
                  </button>
                </div>
              ))}
            </div>
            <CandidateAdder onAdd={(pitches) => applyOp((p) => addVoicingCandidate(p, pos.id, pitches))} />
            <div className="vlocks">
              {plan.ranges.map((r, v) => (
                <label key={v}>
                  声部{v + 1}锁定
                  <select
                    data-testid={`lock-${i}-${v}`}
                    value={pos.locked[v] ?? ''}
                    onChange={(e) =>
                      applyOp((p) => setVoicingLock(p, pos.id, v, e.target.value === '' ? null : parseInt(e.target.value, 10)))
                    }
                  >
                    <option value="">不锁定</option>
                    {rangeOptions(r.low, r.high).map((m) => (
                      <option key={m} value={m}>
                        {pitchInfo(m).sharpName}({m})
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          </div>
        ))}
        <div className="row">
          <label>
            起点(刻)
            <input value={newStart} onChange={(e) => setNewStart(e.target.value)} />
          </label>
          <label>
            时值(刻)
            <input value={newDuration} onChange={(e) => setNewDuration(e.target.value)} />
          </label>
          <button
            type="button"
            onClick={() => applyOp((p) => addVoicingPosition(p, parseInt(newStart || '0', 10), parseInt(newDuration || '0', 10)))}
          >
            添加位置
          </button>
        </div>
      </section>

      <section>
        <h3>求解（相邻代价 = 各声部半音移动绝对值之和）</h3>
        <div className="row">
          <button type="button" disabled={!!solving || blocks.length > 0} onClick={() => void runSolve('local')}>
            逐位置求解（可较早预览）
          </button>
          <button type="button" disabled={!!solving || blocks.length > 0} onClick={() => void runSolve('global')}>
            整句最小化求解（需等待）
          </button>
        </div>
        {solving && (
          <div className="muted small" data-testid="solving-indicator">
            求解中（{solving === 'global' ? '整句' : '逐位置'}）… 求解期间修改候选会中断本次求解
          </div>
        )}
        {blocks.length > 0 && (
          <div className="vblocks" data-testid="voicing-blocks">
            <strong>阻塞（不以不合法近似替代）：</strong>
            <ul>
              {blocks.map((b, i) => (
                <li key={i}>{b.message}</li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <section>
        <h3>预览与确认</h3>
        {!preview && <div className="muted small">无预览。求解后在此试听与确认；预览不会写入原声部。</div>}
        {preview && (
          <>
            <div className={`vpreview-status${stale ? ' stale' : ''}`} data-testid="preview-status">
              {stale
                ? `已过期：候选目录已修订（预览基于修订 ${preview.revision}，当前 ${plan.revision}），请重新求解`
                : preview.complete
                  ? `预览完成（${preview.strategy === 'global' ? '整句' : '逐位置'} · 修订 ${preview.revision}）`
                  : `预览中 ${preview.steps.length}/${plan.positions.length}（逐位置策略可较早预览）`}
            </div>
            <div className="row">
              <button type="button" disabled={preview.steps.length === 0} onClick={() => audition(null)}>
                试听合奏
              </button>
              {plan.ranges.map((_, v) => (
                <button type="button" key={v} disabled={preview.steps.length === 0} onClick={() => audition(v)}>
                  声部{v + 1}
                </button>
              ))}
              {auditioning && (
                <button type="button" onClick={stopAudition}>
                  停止试听
                </button>
              )}
            </div>
            <div className="row">
              <button type="button" disabled={!canConfirm} onClick={handleConfirm}>
                确认生成/替换声部组
              </button>
              <button
                type="button"
                onClick={() => {
                  onPreviewChange(null);
                  onToast('已取消预览，保留原稿');
                }}
              >
                取消预览
              </button>
            </div>
            <div className="muted small">预览不覆盖原声部；确认一次生成或替换本次声部组（可撤销）；取消保留原稿。</div>
          </>
        )}
      </section>

      <section>
        <h3>求解记录</h3>
        {records.global && records.local && records.global.revision === records.local.revision && (
          <div className="vcompare" data-testid="strategy-compare">
            修订 {records.global.revision} 对比：逐位置总移动 {records.local.totalCost} · 整句总移动 {records.global.totalCost} · 差{' '}
            {records.local.totalCost - records.global.totalCost}（逐位置策略不声称全局最优）
          </div>
        )}
        {lastRecord && (
          <>
            <div className="muted small" data-testid="last-record">
              最近完成：{lastRecord.strategy === 'global' ? '整句' : '逐位置'} · 修订 {lastRecord.revision} · 总移动 {lastRecord.totalCost} ·
              候选访问 {lastRecord.visits} 次 · 等待 {lastRecord.durationMs}ms
            </div>
            <table className="vtable">
              <thead>
                <tr>
                  <th>位置</th>
                  <th>选择</th>
                  <th>来源</th>
                  <th>移动</th>
                  <th>累计</th>
                </tr>
              </thead>
              <tbody>
                {lastRecord.steps.map((s) => (
                  <tr key={s.positionIndex}>
                    <td>{s.positionIndex + 1}</td>
                    <td>{s.pitches.map((m) => `${pitchInfo(m).sharpName}(${m})`).join(' ')}</td>
                    <td>候选#{s.candidateIndex + 1}</td>
                    <td>+{s.moveCost}</td>
                    <td>{s.cumulativeCost}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="muted small">{lastRecord.note}</div>
          </>
        )}
        {log.length > 0 && (
          <ul className="vlog" data-testid="solve-log">
            {log.map((e) => (
              <li key={e.id}>
                [{e.time}] {e.strategy} · 修订{e.revision} · {e.status}：{e.detail}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function rangeOptions(low: number, high: number): number[] {
  const out: number[] = [];
  for (let m = low; m <= high; m++) out.push(m);
  return out;
}

/** 位置时间编辑（受控草稿，外部变更经 key 重挂载同步） */
function TimeEditor({ pos, onApply }: { pos: VoicingPosition; onApply: (start: number, duration: number) => void }) {
  const [start, setStart] = useState(String(pos.start));
  const [dur, setDur] = useState(String(pos.duration));
  return (
    <div className="row">
      <label>
        起点(刻)
        <input value={start} onChange={(e) => setStart(e.target.value)} />
      </label>
      <label>
        时值(刻)
        <input value={dur} onChange={(e) => setDur(e.target.value)} />
      </label>
      <button type="button" onClick={() => onApply(parseInt(start || '0', 10), parseInt(dur || '0', 10))}>
        改时间
      </button>
    </div>
  );
}

/** 候选录入：支持半音编号（48,60）或音名（C3,G3），逗号/空格分隔 */
function CandidateAdder({ onAdd }: { onAdd: (pitches: number[]) => void }) {
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const submit = () => {
    const tokens = text.split(/[,\s]+/).filter(Boolean);
    const pitches: number[] = [];
    for (const t of tokens) {
      const midi = /^\d+$/.test(t) ? parseInt(t, 10) : nameToMidi(t);
      if (midi === null) {
        setErr(`无法识别「${t}」（支持半音编号或音名如 C#4）`);
        return;
      }
      pitches.push(midi);
    }
    if (pitches.length === 0) {
      setErr('请输入至少一个音高');
      return;
    }
    onAdd(pitches);
    setText('');
    setErr('');
  };
  return (
    <div className="vcand-adder">
      <div className="row">
        <input
          value={text}
          placeholder="候选音高组，如 48,60 或 C3,G3"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit();
          }}
        />
        <button type="button" onClick={submit}>
          添加候选
        </button>
      </div>
      {err && <div className="vreason small">{err}</div>}
    </div>
  );
}

/** 声部数与各声部范围编辑（草稿式，点“应用”才提交） */
function RangesEditor({ plan, onApply }: { plan: VoicingPlan; onApply: (count: number, ranges: { low: number; high: number }[]) => void }) {
  const [rows, setRows] = useState(plan.ranges.map((r) => ({ ...r })));
  const setCount = (c: number) => {
    const n = Math.max(1, Math.min(6, c));
    setRows((rs) => {
      const next = [...rs];
      while (next.length < n) next.push({ low: 48, high: 55 });
      return next.slice(0, n);
    });
  };
  return (
    <div className="vranges">
      <div className="row">
        <label>
          声部数
          <input type="number" min={1} max={6} value={rows.length} onChange={(e) => setCount(parseInt(e.target.value || '1', 10))} />
        </label>
        <button type="button" onClick={() => onApply(rows.length, rows)}>
          应用声部范围
        </button>
      </div>
      {rows.map((r, v) => (
        <div className="row" key={v}>
          <span className="muted">声部{v + 1}范围</span>
          <input
            type="number"
            value={r.low}
            onChange={(e) => setRows((rs) => rs.map((x, i) => (i === v ? { ...x, low: parseInt(e.target.value || '0', 10) } : x)))}
          />
          <span>–</span>
          <input
            type="number"
            value={r.high}
            onChange={(e) => setRows((rs) => rs.map((x, i) => (i === v ? { ...x, high: parseInt(e.target.value || '0', 10) } : x)))}
          />
        </div>
      ))}
    </div>
  );
}
