/** SVG 谱面：代码生成音符图形、空档休止、连音线、播放头与当前音联动、配声预览覆盖层 */

import { useMemo } from 'react';
import { BAR_TICKS, TICKS_PER_BEAT, tickInBar } from '../model/constants';
import { headX, layoutProject, xAtTick } from '../model/layout';
import { noteGlyph, restGlyph, tieArc } from '../model/notation';
import { pitchInfo } from '../model/pitches';
import type { VoicingPreview } from '../model/voicing';
import type { Project, ScoreEvent } from '../model/types';

interface Props {
  project: Project;
  currentTick: number;
  activeSourceIds: string[];
  onSeek: (tick: number) => void;
  /** 配声预览（不写入原声部）：在独立泳道标出每个选择的来源与移动 */
  voicingPreview?: VoicingPreview | null;
}

const STAFF_H = 64;
const TRACK_GAP = 30;
const PAD_X = 28;
const TOP = 34;
const BAR_GAP = 14;
/** 配声预览泳道参数 */
const LANE_H = 30;
const LANE_GAP = 8;
const PREVIEW_HEADROOM = 26;

export function ScoreView({ project, currentTick, activeSourceIds, onSeek, voicingPreview }: Props) {
  const layout = useMemo(() => layoutProject(project), [project]);
  const barOffsets = useMemo(() => {
    const offs: number[] = [];
    let acc = PAD_X;
    for (let b = 0; b < project.barCount; b++) {
      offs.push(acc);
      acc += layout.bars[b].width + BAR_GAP;
    }
    return offs;
  }, [layout, project.barCount]);

  const plan = project.voicing;
  const previewActive = !!plan && !!voicingPreview;
  const previewExtra = previewActive ? PREVIEW_HEADROOM + plan!.voiceCount * (LANE_H + LANE_GAP) + 6 : 0;

  const totalWidth = PAD_X * 2 + layout.totalWidth + (project.barCount - 1) * BAR_GAP;
  const totalHeight = TOP * 2 + project.tracks.length * (STAFF_H + TRACK_GAP) + 24 + previewExtra;
  const head = headX(project, layout, currentTick);
  const headPx = barOffsets[head.bar] + head.x;
  const active = new Set(activeSourceIds);

  const eventX = (e: ScoreEvent): { bar: number; x: number } => {
    const bar = Math.floor(e.start / BAR_TICKS);
    return { bar, x: barOffsets[bar] + xAtTick(layout.bars[bar], tickInBar(e.start)) };
  };

  /** 预览泳道几何：起点 -> x，音高 -> 泳道内 y（按该声部范围居中） */
  const lanesTop = TOP + project.tracks.length * (STAFF_H + TRACK_GAP) + PREVIEW_HEADROOM;
  const previewX = (tick: number): number => {
    const bar = Math.min(Math.floor(tick / BAR_TICKS), project.barCount - 1);
    return barOffsets[bar] + xAtTick(layout.bars[bar], tickInBar(tick));
  };
  const previewY = (voice: number, midi: number): number => {
    const r = plan!.ranges[voice];
    const mid = r ? (r.low + r.high) / 2 : midi;
    const laneTop = lanesTop + voice * (LANE_H + LANE_GAP);
    return Math.max(laneTop + 4, Math.min(laneTop + LANE_H - 4, laneTop + LANE_H / 2 - (midi - mid) * 2));
  };

  return (
    <div className="score-scroll">
      <svg
        data-testid="score-svg"
        width={totalWidth}
        height={totalHeight}
        viewBox={`0 0 ${totalWidth} ${totalHeight}`}
        role="img"
        aria-label="乐谱谱面"
        onClick={(ev) => {
          // 点击小节区域定位到最近的 120 刻网格
          const rect = (ev.currentTarget as SVGSVGElement).getBoundingClientRect();
          const px = ((ev.clientX - rect.left) / rect.width) * totalWidth;
          for (let b = project.barCount - 1; b >= 0; b--) {
            if (px >= barOffsets[b]) {
              const local = px - barOffsets[b];
              const ratio = Math.min(1, Math.max(0, local / layout.bars[b].width));
              const tick = b * BAR_TICKS + Math.round((ratio * BAR_TICKS) / 120) * 120;
              onSeek(Math.min(tick, project.barCount * BAR_TICKS));
              return;
            }
          }
        }}
      >
        {project.tracks.map((track, ti) => {
          const topY = TOP + ti * (STAFF_H + TRACK_GAP);
          return (
            <g key={track.id} data-trackid={track.id}>
              <text x={4} y={topY + STAFF_H / 2} fill={track.color} fontWeight="bold" fontSize="12">
                {track.name}
              </text>
              {[0, 1, 2, 3, 4].map((l) => (
                <line
                  key={l}
                  x1={PAD_X}
                  y1={topY + 12 + l * 8}
                  x2={totalWidth - PAD_X}
                  y2={topY + 12 + l * 8}
                  stroke="#bbb"
                  strokeWidth={0.7}
                />
              ))}
              {barOffsets.map((bx, b) => (
                <g key={b}>
                  <line x1={bx} y1={topY + 12} x2={bx} y2={topY + 44} stroke="#666" strokeWidth={b === 0 ? 1.6 : 1} />
                  <text x={bx + 2} y={topY - 6} fill="#888" fontSize="9">
                    小节{b + 1}
                  </text>
                  {b === project.barCount - 1 && (
                    <line
                      x1={bx + layout.bars[b].width}
                      y1={topY + 12}
                      x2={bx + layout.bars[b].width}
                      y2={topY + 44}
                      stroke="#333"
                      strokeWidth={2}
                    />
                  )}
                </g>
              ))}
              {implicitRests(project, track.id, ti).map((r) => {
                const bar = Math.floor(r.start / BAR_TICKS);
                const x = barOffsets[bar] + xAtTick(layout.bars[bar], tickInBar(r.start));
                return (
                  <text key={`gap-${r.id}`} x={x - 4} y={topY + 34} fill="#c0c0c0" fontSize="13">
                    𝄽
                  </text>
                );
              })}
              {track.events.map((e) => {
                const { x } = eventX(e);
                if (e.kind === 'rest') {
                  const g = restGlyph(e, x);
                  return (
                    <g key={e.id} data-eventid={e.id} className="event-glyph">
                      <text x={g.x - 5} y={topY + g.cy + 5} fill="#777" fontSize="15">
                        {g.symbol}
                      </text>
                      <title>{`休止 ${e.duration} 刻 @${e.start}`}</title>
                    </g>
                  );
                }
                const g = noteGlyph(e, x, 48);
                const sourceId = e.originEventId ?? e.id;
                const isActive = active.has(sourceId);
                return (
                  <g key={e.id} data-eventid={e.id} data-sourceid={sourceId} className="event-glyph">
                    {isActive && (
                      <ellipse cx={g.headCx} cy={topY + g.headCy} rx={g.headRx + 4} ry={g.headRy + 4} fill="none" stroke="#f59e0b" strokeWidth={2} />
                    )}
                    <ellipse
                      cx={g.headCx}
                      cy={topY + g.headCy}
                      rx={g.headRx}
                      ry={g.headRy}
                      fill={g.filled ? track.color : 'white'}
                      stroke={track.color}
                      strokeWidth={1.3}
                    />
                    {g.hasStem && (
                      <line x1={g.stemX} y1={topY + g.stemFromY} x2={g.stemX} y2={topY + g.stemToY} stroke={track.color} strokeWidth={1.2} />
                    )}
                    {g.flags > 0 && (
                      <path
                        d={`M ${g.stemX} ${topY + g.stemToY} q 7 4 0 12`}
                        fill="none"
                        stroke={track.color}
                        strokeWidth={1.2}
                      />
                    )}
                    <text x={x - 6} y={topY + 4} fill="#374151" fontSize="8.5">
                      {e.pitches.map((m) => pitchInfo(m).sharpName).join('/')}
                    </text>
                    {(e.tieRole === 'head' || e.tieRole === 'middle') &&
                      (() => {
                        const next = track.events.find(
                          (o) => o.kind === 'note' && o.tieGroupId === e.tieGroupId && o.start > e.start,
                        );
                        if (!next || next.kind !== 'note') return null;
                        const nx = eventX(next).x;
                        return (
                          <path
                            d={tieArc(x + g.headRx, nx - g.headRx, topY + g.headCy)}
                            fill="none"
                            stroke={isActive ? '#f59e0b' : track.color}
                            strokeWidth={isActive ? 2 : 1.2}
                          />
                        );
                      })()}
                    <title>{`${e.pitches.map((m) => pitchInfo(m).sharpName).join('/')} 起${e.start}刻 时值${e.duration}${
                      e.tieRole && e.tieRole !== 'solo' ? ` 连音组${e.tieRole}` : ''
                    }`}</title>
                  </g>
                );
              })}
            </g>
          );
        })}
        {previewActive && (
          <g data-testid="voicing-preview">
            {(() => {
              const stale = voicingPreview!.revision !== plan!.revision;
              const color = stale ? '#9ca3af' : '#d97706';
              const statusText = stale
                ? ' · 已过期（候选已修订）'
                : voicingPreview!.complete
                  ? ' · 完整'
                  : ` · 预览中 ${voicingPreview!.steps.length}/${plan!.positions.length}`;
              return (
                <>
                  <text x={4} y={lanesTop - 12} fill={color} fontSize="11" fontWeight="bold">
                    {`配声预览（未写入声部）· ${voicingPreview!.strategy === 'global' ? '整句' : '逐位置'}${statusText}`}
                  </text>
                  {plan!.ranges.map((_, v) => {
                    const laneTop = lanesTop + v * (LANE_H + LANE_GAP);
                    return (
                      <g key={`lane-${v}`}>
                        <text x={4} y={laneTop + LANE_H / 2 + 3} fill={color} fontSize="9">
                          声部{v + 1}
                        </text>
                        <line x1={PAD_X} y1={laneTop + LANE_H / 2} x2={totalWidth - PAD_X} y2={laneTop + LANE_H / 2} stroke="#eee" strokeWidth={0.6} />
                      </g>
                    );
                  })}
                  {/* 声部移动连线与每声部半音移动标注 */}
                  {voicingPreview!.steps.slice(1).map((step, k) => {
                    const prev = voicingPreview!.steps[k];
                    const pos = plan!.positions[step.positionIndex];
                    const ppos = plan!.positions[prev.positionIndex];
                    if (!pos || !ppos) return null;
                    const x1 = previewX(ppos.start);
                    const x2 = previewX(pos.start);
                    return plan!.ranges.map((_, v) => {
                      const y1 = previewY(v, prev.pitches[v]);
                      const y2 = previewY(v, step.pitches[v]);
                      const delta = step.pitches[v] - prev.pitches[v];
                      return (
                        <g key={`move-${k}-${v}`}>
                          <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={color} strokeWidth={1} strokeDasharray="3 2" />
                          <text x={(x1 + x2) / 2 - 6} y={(y1 + y2) / 2 - 2} fill={color} fontSize="8">
                            <title>{`声部${v + 1} 移动 ${delta > 0 ? '+' : ''}${delta} 半音`}</title>
                            {delta > 0 ? `+${delta}` : delta}
                          </text>
                        </g>
                      );
                    });
                  })}
                  {/* 每个选择的音符、来源（候选序号）与总移动 */}
                  {voicingPreview!.steps.map((step, i) => {
                    const pos = plan!.positions[step.positionIndex];
                    if (!pos) return null;
                    const x = previewX(pos.start);
                    return (
                      <g key={`step-${i}`}>
                        <text x={x - 8} y={lanesTop - 2} fill={color} fontSize="9" fontWeight="bold">
                          <title>{`位置${i + 1} 来源：候选#${step.candidateIndex + 1}；移动 +${step.moveCost}（累计 ${step.cumulativeCost}）`}</title>
                          {`#${step.candidateIndex + 1}${i > 0 ? ` +${step.moveCost}` : ''}`}
                        </text>
                        {step.pitches.map((midi, v) => (
                          <ellipse key={v} cx={x} cy={previewY(v, midi)} rx={5} ry={3.4} fill={color} opacity={0.9}>
                            <title>{`声部${v + 1} ${pitchInfo(midi).sharpName}(${midi}) · 位置${i + 1} 候选#${step.candidateIndex + 1}`}</title>
                          </ellipse>
                        ))}
                      </g>
                    );
                  })}
                </>
              );
            })()}
          </g>
        )}
        <line data-testid="playhead" x1={headPx} y1={12} x2={headPx} y2={totalHeight - 10} stroke="#ef4444" strokeWidth={1.4} pointerEvents="none" />
      </svg>
    </div>
  );
}

/** 计算空档（未被显式事件覆盖的小节内区段），用于显示隐式休止 */
function implicitRests(project: Project, trackId: string, _ti: number): ScoreEvent[] {
  const track = project.tracks.find((t) => t.id === trackId);
  if (!track) return [];
  const out: ScoreEvent[] = [];
  for (let bar = 0; bar < project.barCount; bar++) {
    const start = bar * BAR_TICKS;
    const end = start + BAR_TICKS;
    const covered = track.events
      .filter((e) => e.start < end && e.start + e.duration > start)
      .map((e) => [Math.max(e.start, start), Math.min(e.start + e.duration, end)] as const)
      .sort((a, b) => a[0] - b[0]);
    let cursor = start;
    for (const [s, en] of covered) {
      if (s > cursor) out.push({ kind: 'rest', id: `gap-${trackId}-${cursor}`, start: cursor, duration: s - cursor });
      cursor = Math.max(cursor, en);
    }
    if (cursor < end) out.push({ kind: 'rest', id: `gap-${trackId}-${cursor}`, start: cursor, duration: end - cursor });
  }
  return out.filter((r) => r.duration >= TICKS_PER_BEAT / 4);
}
