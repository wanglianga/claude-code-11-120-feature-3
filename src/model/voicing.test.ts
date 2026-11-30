/** 自动配声核心测试：双策略、平局规则、阻塞、访问计数、确认与试听 */

import { describe, expect, it } from 'vitest';
import { BAR_TICKS } from './constants';
import { ProjectHistory } from './history';
import { addTrack, createProject } from './project';
import { buildSampleVoicingPlan } from './sampleVoicing';
import type { VoicingPlan } from './types';
import {
  addVoicingCandidate,
  addVoicingPosition,
  admissibleAt,
  buildAuditionProject,
  confirmVoicing,
  createGlobalStepper,
  createLocalStepper,
  moveCost,
  removeVoicingPosition,
  renameVoicing,
  runStepper,
  setVoicing,
  setVoicingLock,
  setVoicingRanges,
  solveBlocks,
  solveGlobal,
  solveLocal,
  type SolveRecord,
  type VoicingPreview,
} from './voicing';

function previewOf(record: SolveRecord): VoicingPreview {
  return { revision: record.revision, strategy: record.strategy, complete: true, steps: record.steps };
}

function planWith(candidates: number[][][], voiceCount = 1): VoicingPlan {
  return {
    id: 'plan_test',
    name: '测试方案',
    voiceCount,
    ranges: Array.from({ length: voiceCount }, () => ({ low: 48, high: 72 })),
    positions: candidates.map((cs, i) => ({
      id: `pos_${i}`,
      start: i * BAR_TICKS,
      duration: BAR_TICKS,
      candidates: cs,
      locked: Array.from({ length: voiceCount }, () => null),
    })),
    revision: 0,
    generatedTrackIds: [],
  };
}

describe('移动代价与候选校验', () => {
  it('相邻配声代价 = 各声部半音移动绝对值之和', () => {
    expect(moveCost([48, 60], [55, 60])).toBe(7);
    expect(moveCost([48, 60], [48, 67])).toBe(7);
    expect(moveCost([48, 67], [55, 60])).toBe(14);
    expect(moveCost([55, 60], [55, 60])).toBe(0);
  });

  it('候选按低到高绑定声部：乱序输入排序后判定，范围外与锁定不符给出具体原因', () => {
    const plan = planWith([[[60, 48], [70, 80], [50, 55]]], 2);
    const adm = admissibleAt(plan, 0);
    // [60,48] 排序为 [48,60] 可行；[70,80] 两声部均超范围；[50,55] 可行
    expect(adm.map((a) => a.pitches)).toEqual([
      [48, 60],
      [50, 55],
    ]);
    plan.positions[0].locked = [50, null];
    const adm2 = admissibleAt(plan, 0);
    expect(adm2.map((a) => a.pitches)).toEqual([[50, 55]]);
  });
});

describe('题目示例：局部 21 / 整句 7', () => {
  it('逐位置策略：平局先低声部较低者取 (48,67)，总移动 21，不声称全局最优', () => {
    const plan = buildSampleVoicingPlan();
    const out = solveLocal(plan);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.record.steps.map((s) => s.pitches)).toEqual([
      [48, 60],
      [48, 67],
      [55, 60],
    ]);
    expect(out.record.steps.map((s) => s.moveCost)).toEqual([0, 7, 14]);
    expect(out.record.totalCost).toBe(21);
    expect(out.record.note).toContain('不声称全局最优');
    // 来源：中间位置取候选 #0
    expect(out.record.steps[1].candidateIndex).toBe(0);
  });

  it('整句最小化：取 (55,60)，总移动 7', () => {
    const plan = buildSampleVoicingPlan();
    const out = solveGlobal(plan);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.record.steps.map((s) => s.pitches)).toEqual([
      [48, 60],
      [55, 60],
      [55, 60],
    ]);
    expect(out.record.steps.map((s) => s.moveCost)).toEqual([0, 7, 0]);
    expect(out.record.totalCost).toBe(7);
    expect(out.record.steps[1].candidateIndex).toBe(1);
  });

  it('记录实际候选访问次数（整句 5 次，逐位置 7 次）', () => {
    const plan = buildSampleVoicingPlan();
    const g = solveGlobal(plan);
    const l = solveLocal(plan);
    expect(g.ok && g.record.visits).toBe(5);
    expect(l.ok && l.record.visits).toBe(7);
  });
});

describe('平局规则', () => {
  it('整句：前驱代价并列时按候选序裁剪（取候选序靠前者）', () => {
    // 位置0候选 [50]/[52]，位置1候选 [51]：两条链代价同为 1，应取候选#0 的 50
    const plan = planWith([[[50], [52]], [[51]]]);
    const out = solveGlobal(plan);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.record.totalCost).toBe(1);
    expect(out.record.steps[0].pitches).toEqual([50]);
    expect(out.record.steps[0].candidateIndex).toBe(0);
  });

  it('整句：末位并列同样按候选序裁剪', () => {
    const plan = planWith([[[50]], [[51], [49]]]);
    const out = solveGlobal(plan);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.record.totalCost).toBe(1);
    expect(out.record.steps[1].pitches).toEqual([51]);
  });

  it('逐位置：代价平局先低声部较低者（与候选序无关）', () => {
    const plan = planWith([[[50]], [[51], [49]]]);
    const out = solveLocal(plan);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    // 两候选代价同为 1，逐位置取音高较低的 49（候选#1），整句则按候选序取 51
    expect(out.record.steps[1].pitches).toEqual([49]);
    expect(out.record.steps[1].candidateIndex).toBe(1);
  });
});

describe('具体阻塞（不用不合法近似替代）', () => {
  it('位置没有任何候选：候选不足', () => {
    const plan = planWith([[[50]], []]);
    const blocks = solveBlocks(plan);
    expect(blocks.some((b) => b.positionIndex === 1 && b.message.includes('候选不足'))).toBe(true);
    const out = solveGlobal(plan);
    expect(out.ok).toBe(false);
  });

  it('锁定中间音后无候选满足：报告锁定值与候选实际值', () => {
    const plan = buildSampleVoicingPlan();
    plan.positions[1].locked = [50, null];
    const blocks = solveBlocks(plan);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].positionIndex).toBe(1);
    expect(blocks[0].message).toContain('无可行候选');
    expect(blocks[0].message).toContain('锁定为 50');
  });

  it('锁定音超出声部范围：结构性阻塞', () => {
    const plan = buildSampleVoicingPlan();
    plan.positions[1].locked = [70, null];
    const blocks = solveBlocks(plan);
    expect(blocks.some((b) => b.message.includes('超出该声部范围'))).toBe(true);
  });

  it('候选音高数不等于声部数：漏声/多声不可近似替代', () => {
    const plan = planWith([[[48, 60, 64]]], 2);
    const blocks = solveBlocks(plan);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].message).toContain('音高数 3 ≠ 声部数 2');
  });

  it('候选音高超范围：全部候选不可行时阻塞', () => {
    const plan = planWith([[[90]]], 1);
    const blocks = solveBlocks(plan);
    expect(blocks.some((b) => b.message.includes('超出范围'))).toBe(true);
  });

  it('位置时间交叠：同一时刻一个声部只能有一个配声', () => {
    const plan = planWith([[[50]], [[51]]]);
    plan.positions[1].start = 240; // 与位置0 [0,1920) 交叠
    const blocks = solveBlocks(plan);
    expect(blocks.some((b) => b.message.includes('交叠'))).toBe(true);
  });

  it('锁定中间音可解时，双策略都尊重锁定', () => {
    const plan = buildSampleVoicingPlan();
    plan.positions[1].locked = [null, 60]; // 高声部锁定 60 → 中间只能取 (55,60)
    const l = solveLocal(plan);
    const g = solveGlobal(plan);
    expect(l.ok && l.record.steps[1].pitches).toEqual([55, 60]);
    expect(g.ok && g.record.steps[1].pitches).toEqual([55, 60]);
    expect(l.ok && l.record.totalCost).toBe(7);
  });
});

describe('步进器与异步驱动', () => {
  it('逐位置步进器暴露已确定前缀（可较早预览）', () => {
    const plan = buildSampleVoicingPlan();
    const s = createLocalStepper(plan, 0);
    expect(s.partialSteps).toHaveLength(0);
    s.step();
    expect(s.partialSteps).toHaveLength(1);
    expect(s.partialSteps[0].pitches).toEqual([48, 60]);
    s.step();
    expect(s.partialSteps).toHaveLength(2);
    expect(s.done).toBe(false);
    s.step();
    expect(s.done).toBe(true);
  });

  it('runStepper 正常完成；shouldAbort 中断时不产出结果', async () => {
    const plan = buildSampleVoicingPlan();
    const s1 = createGlobalStepper(plan, 0);
    expect(await runStepper(s1)).toBe('done');
    expect(s1.done).toBe(true);

    const s2 = createGlobalStepper(plan, 0);
    let checks = 0;
    const result = await runStepper(s2, {
      shouldAbort: () => {
        checks += 1;
        return checks > 2;
      },
    });
    expect(result).toBe('aborted');
    expect(s2.done).toBe(false);
  });

  it('整句步进器完成前没有可确认的结果（需等待）', () => {
    const plan = buildSampleVoicingPlan();
    const s = createGlobalStepper(plan, 0);
    s.step();
    expect(s.done).toBe(false);
    while (!s.done) s.step();
    const out = s.outcome(0);
    expect(out.ok).toBe(true);
  });
});

describe('方案编辑算子与修订号', () => {
  it('影响链求解的编辑使修订号 +1，重命名不影响', () => {
    const p0 = setVoicing(createProject(), buildSampleVoicingPlan()).project!;
    expect(p0.voicing!.revision).toBe(0);
    const p1 = addVoicingCandidate(p0, p0.voicing!.positions[1].id, [52, 64]).project!;
    expect(p1.voicing!.revision).toBe(1);
    const p2 = renameVoicing(p1, '改名').project!;
    expect(p2.voicing!.revision).toBe(1);
    const p3 = setVoicingLock(p2, p2.voicing!.positions[0].id, 0, 48).project!;
    expect(p3.voicing!.revision).toBe(2);
    const p4 = removeVoicingPosition(p3, p3.voicing!.positions[2].id).project!;
    expect(p4.voicing!.revision).toBe(3);
    expect(p4.voicing!.positions).toHaveLength(2);
  });

  it('位置起点/时值必须量化到 120 刻，且不得与既有位置交叠', () => {
    const p0 = setVoicing(createProject(), buildSampleVoicingPlan()).project!;
    expect(addVoicingPosition(p0, 100, 480).ok).toBe(false);
    expect(addVoicingPosition(p0, 0, 480).ok).toBe(false); // 与位置0交叠
    const ok = addVoicingPosition(p0, 3 * BAR_TICKS, 480);
    expect(ok.ok).toBe(true);
    expect(ok.project!.voicing!.positions).toHaveLength(4);
  });

  it('候选只校验半音编号合法性；声部数/范围问题留待求解报告', () => {
    const p0 = setVoicing(createProject(), buildSampleVoicingPlan()).project!;
    const posId = p0.voicing!.positions[0].id;
    expect(addVoicingCandidate(p0, posId, [200]).ok).toBe(false);
    const ok = addVoicingCandidate(p0, posId, [60, 48]);
    expect(ok.ok).toBe(true);
    // 乱序输入按低到高排序绑定声部
    expect(ok.project!.voicing!.positions[0].candidates[1]).toEqual([48, 60]);
  });

  it('设置声部数与范围：非法输入拒绝，合法时重整锁定数组', () => {
    const p0 = setVoicing(createProject(), buildSampleVoicingPlan()).project!;
    expect(setVoicingRanges(p0, 0, []).ok).toBe(false);
    expect(setVoicingRanges(p0, 2, [{ low: 60, high: 48 }]).ok).toBe(false);
    expect(setVoicingRanges(p0, 2, [{ low: 48, high: 55 }]).ok).toBe(false); // 数量不符
    const ok = setVoicingRanges(p0, 3, [
      { low: 48, high: 55 },
      { low: 55, high: 62 },
      { low: 60, high: 67 },
    ]);
    expect(ok.ok).toBe(true);
    expect(ok.project!.voicing!.voiceCount).toBe(3);
    expect(ok.project!.voicing!.positions[0].locked).toEqual([null, null, null]);
  });
});

describe('确认生成 / 替换声部组', () => {
  function projectWithSamplePlan() {
    return setVoicing(createProject(), buildSampleVoicingPlan()).project!;
  }

  it('确认生成：每声部一条轨道，音高/时值沿用位置，同刻多声部对齐', () => {
    const p0 = projectWithSamplePlan();
    const out = solveGlobal(p0.voicing!);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const r = confirmVoicing(p0, previewOf(out.record));
    expect(r.ok).toBe(true);
    const p1 = r.project!;
    expect(p1.tracks).toHaveLength(2);
    const [low, high] = p1.tracks;
    expect(low.name).toContain('声部1');
    expect(low.events.map((e) => (e.kind === 'note' ? e.pitches[0] : null))).toEqual([48, 55, 55]);
    expect(high.events.map((e) => (e.kind === 'note' ? e.pitches[0] : null))).toEqual([60, 60, 60]);
    // 时值沿用位置（各 1920 刻），同刻多声部起点一致
    expect(low.events.map((e) => e.start)).toEqual([0, BAR_TICKS, 2 * BAR_TICKS]);
    expect(low.events.map((e) => e.duration)).toEqual([BAR_TICKS, BAR_TICKS, BAR_TICKS]);
    expect(high.events.map((e) => e.start)).toEqual(low.events.map((e) => e.start));
    expect(p1.voicing!.generatedTrackIds).toHaveLength(2);
  });

  it('再次确认整体替换本次声部组，不重复堆积', () => {
    const p0 = projectWithSamplePlan();
    const out = solveGlobal(p0.voicing!);
    if (!out.ok) throw new Error('unreachable');
    const p1 = confirmVoicing(p0, previewOf(out.record)).project!;
    const ids1 = p1.voicing!.generatedTrackIds;
    // 修订号未变（确认不影响候选），同一预览可再次确认
    const p2 = confirmVoicing(p1, previewOf(out.record)).project!;
    expect(p2.tracks).toHaveLength(2);
    const ids2 = p2.voicing!.generatedTrackIds;
    expect(ids2).toHaveLength(2);
    expect(ids2.some((id) => ids1.includes(id))).toBe(false);
  });

  it('修订号不一致或链不完整时拒绝确认', () => {
    const p0 = projectWithSamplePlan();
    const out = solveGlobal(p0.voicing!);
    if (!out.ok) throw new Error('unreachable');
    // 求解后再改候选 → 修订号 +1 → 旧预览不可确认
    const p1 = addVoicingCandidate(p0, p0.voicing!.positions[1].id, [50, 62]).project!;
    const stale = confirmVoicing(p1, previewOf(out.record));
    expect(stale.ok).toBe(false);
    expect(stale.reason).toContain('已修订');
    const incomplete = confirmVoicing(p0, { revision: 0, strategy: 'global', complete: false, steps: out.record.steps.slice(0, 2) });
    expect(incomplete.ok).toBe(false);
    expect(incomplete.reason).toContain('不完整');
  });

  it('跨小节位置时值自动拆为连音组，同组同高、时段连续', () => {
    const plan = planWith([[[48, 60]]], 2);
    plan.positions[0].duration = BAR_TICKS + 960; // 1.5 小节，跨小节
    const p0 = setVoicing(createProject(), plan).project!;
    const out = solveGlobal(plan);
    if (!out.ok) throw new Error('unreachable');
    const p1 = confirmVoicing(p0, previewOf(out.record)).project!;
    const low = p1.tracks[0];
    expect(low.events).toHaveLength(2);
    const [a, b] = low.events;
    expect(a.kind === 'note' && b.kind === 'note').toBe(true);
    if (a.kind !== 'note' || b.kind !== 'note') return;
    expect(a.tieGroupId).toBe(b.tieGroupId);
    expect(a.pitches).toEqual(b.pitches);
    expect(a.start + a.duration).toBe(b.start);
  });

  it('确认走工程历史：采用结果可撤销，原谱不受影响', () => {
    let p0 = createProject();
    p0 = addTrack(p0, '原谱声部', '#2563eb').project!;
    p0 = setVoicing(p0, buildSampleVoicingPlan()).project!;
    const h = new ProjectHistory(p0);
    const out = solveGlobal(p0.voicing!);
    if (!out.ok) throw new Error('unreachable');
    const p1 = confirmVoicing(h.value, previewOf(out.record)).project!;
    h.commit(p1);
    expect(h.value.tracks).toHaveLength(3); // 原谱声部 + 2 条配声声部
    expect(h.value.tracks[0].name).toBe('原谱声部');
    h.undo();
    expect(h.value.tracks).toHaveLength(1);
    h.redo();
    expect(h.value.tracks).toHaveLength(3);
  });
});

describe('试听工程', () => {
  it('逐声部与合奏：沿用原工程速度，只含预览链的音', () => {
    let p0 = createProject();
    p0 = setVoicing(p0, buildSampleVoicingPlan()).project!;
    const out = solveLocal(p0.voicing!);
    if (!out.ok) throw new Error('unreachable');
    const ensemble = buildAuditionProject(p0, p0.voicing!, out.record.steps, null);
    expect(ensemble.tracks).toHaveLength(2);
    expect(ensemble.tempos).toEqual(p0.tempos);
    expect(ensemble.tracks[0].events.map((e) => (e.kind === 'note' ? e.pitches[0] : null))).toEqual([48, 48, 55]);
    const voice2 = buildAuditionProject(p0, p0.voicing!, out.record.steps, 1);
    expect(voice2.tracks).toHaveLength(1);
    expect(voice2.tracks[0].events.map((e) => (e.kind === 'note' ? e.pitches[0] : null))).toEqual([60, 67, 60]);
  });
});
