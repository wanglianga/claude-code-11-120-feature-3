/**
 * 自动配声核心：候选校验、具体阻塞、移动代价、双策略求解与确认生成。
 *
 * 原则：
 * - 音高只来自各位置直接给出的候选音高组，不从和弦名猜音，也不评价和声优劣；
 * - 每组按低到高绑定声部（声部 0 为最低声部），不交叉、不漏声；
 * - 相邻配声代价 = 各声部半音移动绝对值之和；
 * - 候选不足或锁定后无完整可行链时给出具体阻塞，不用不合法近似替代；
 * - 记录实际候选访问次数、等待耗时与移动代价；逐位置策略不声称全局最优。
 */

import { barOfTick, isPositiveDuration, isQuantized } from './constants';
import { cloneProject, makeNote, splitAtBars, uid, type OpResult } from './project';
import type { NoteEvent, Project, ScoreEvent, VoicingPlan } from './types';

// ---------------------------------------------------------------------------
// 结果类型

/** 求解阻塞：给出具体位置与原因，不用近似替代 */
export interface SolveBlock {
  /** 涉及的位置序号（0 起）；与具体位置无关则为 null */
  positionIndex: number | null;
  message: string;
}

/** 单个候选的可行性判定（含被拒绝的具体原因） */
export interface CandidateStatus {
  /** 在位置候选列表中的原始序号（谱面“来源”标注引用它） */
  index: number;
  /** 低到高排序后的音高组 */
  pitches: number[];
  admissible: boolean;
  reasons: string[];
}

/** 链上一步：某位置选定的候选与移动代价 */
export interface SolveStep {
  positionIndex: number;
  /** 来源：位置候选列表中的原始序号 */
  candidateIndex: number;
  pitches: number[];
  /** 相对上一位置的移动代价（首位置为 0） */
  moveCost: number;
  cumulativeCost: number;
}

/** 一次求解运行的完整记录：策略、修订号、访问次数、等待耗时与移动代价 */
export interface SolveRecord {
  strategy: 'global' | 'local';
  /** 求解所基于的候选修订号 */
  revision: number;
  /** 实际候选访问次数（口径见各策略实现注释） */
  visits: number;
  startedAt: number;
  /** 用户实际等待的墙钟耗时（含分块让出主线程的节拍延迟） */
  durationMs: number;
  totalCost: number;
  steps: SolveStep[];
  note: string;
}

export type SolveOutcome = { ok: true; record: SolveRecord } | { ok: false; blocks: SolveBlock[] };

/** 预览状态：不写入工程，只描述一条（可能未完成的）链 */
export interface VoicingPreview {
  revision: number;
  strategy: 'global' | 'local';
  complete: boolean;
  steps: SolveStep[];
}

const GLOBAL_NOTE = '整句最小化：全链总移动最小，并列按候选序裁剪；需等待完整求解，尾部编辑可能波及前部';
const LOCAL_NOTE = '逐位置优先：每步取眼前最小移动（平局先低声部较低者），可较早预览；不声称全局最优';

// ---------------------------------------------------------------------------
// 代价与候选校验

/** 相邻配声代价：各声部半音移动绝对值之和（两组等长） */
export function moveCost(a: number[], b: number[]): number {
  let s = 0;
  for (let v = 0; v < a.length; v++) s += Math.abs(a[v] - b[v]);
  return s;
}

function isLegalMidi(m: number): boolean {
  return Number.isInteger(m) && m >= 0 && m <= 127;
}

/** 逐候选判定可行性：声部数、各声部范围、锁定音逐条给出原因 */
export function candidateStatuses(plan: VoicingPlan, posIndex: number): CandidateStatus[] {
  const pos = plan.positions[posIndex];
  return pos.candidates.map((raw, index) => {
    const pitches = [...raw].sort((x, y) => x - y);
    const reasons: string[] = [];
    for (const m of raw) {
      if (!isLegalMidi(m)) reasons.push(`音高 ${m} 不是合法半音编号（0–127 整数）`);
    }
    if (raw.length !== plan.voiceCount) {
      reasons.push(`音高数 ${raw.length} ≠ 声部数 ${plan.voiceCount}（漏声/多声，不可用近似替代）`);
    }
    const n = Math.min(raw.length, plan.voiceCount);
    for (let v = 0; v < n; v++) {
      const r = plan.ranges[v];
      if (r && (pitches[v] < r.low || pitches[v] > r.high)) {
        reasons.push(`声部${v + 1} 音高 ${pitches[v]} 超出范围 [${r.low}, ${r.high}]`);
      }
    }
    for (let v = 0; v < plan.voiceCount; v++) {
      const lock = pos.locked[v];
      if (lock === null || lock === undefined) continue;
      if (v >= raw.length) reasons.push(`声部${v + 1} 锁定为 ${lock}，但候选缺少该声部`);
      else if (pitches[v] !== lock) reasons.push(`声部${v + 1} 锁定为 ${lock}，候选该声部为 ${pitches[v]}`);
    }
    return { index, pitches, admissible: reasons.length === 0, reasons };
  });
}

/** 位置 i 的可行候选（保持候选列表原顺序） */
export function admissibleAt(plan: VoicingPlan, posIndex: number): { index: number; pitches: number[] }[] {
  return candidateStatuses(plan, posIndex)
    .filter((s) => s.admissible)
    .map((s) => ({ index: s.index, pitches: s.pitches }));
}

/** 结构性校验：声部数/范围/位置量化/交叠/锁定数组 */
export function planBlocks(plan: VoicingPlan): SolveBlock[] {
  const blocks: SolveBlock[] = [];
  if (!Number.isInteger(plan.voiceCount) || plan.voiceCount < 1) {
    blocks.push({ positionIndex: null, message: `声部数 ${plan.voiceCount} 非法（至少 1）` });
  }
  if (plan.ranges.length !== plan.voiceCount) {
    blocks.push({ positionIndex: null, message: `声部范围数量 ${plan.ranges.length} 与声部数 ${plan.voiceCount} 不一致` });
  }
  plan.ranges.forEach((r, v) => {
    if (!isLegalMidi(r.low) || !isLegalMidi(r.high) || r.low > r.high) {
      blocks.push({ positionIndex: null, message: `声部${v + 1} 范围 [${r.low}, ${r.high}] 非法（需 0≤低≤高≤127 的整数）` });
    }
  });
  if (plan.positions.length === 0) {
    blocks.push({ positionIndex: null, message: '候选目录为空：请先添加位置' });
  }
  plan.positions.forEach((pos, i) => {
    if (!isQuantized(pos.start) || !isPositiveDuration(pos.duration)) {
      blocks.push({
        positionIndex: i,
        message: `位置${i + 1} 起点/时值必须是 120 刻的倍数且时值为正（当前 起点 ${pos.start}、时值 ${pos.duration}）`,
      });
    }
    if (i > 0) {
      const prev = plan.positions[i - 1];
      if (prev.start + prev.duration > pos.start) {
        blocks.push({
          positionIndex: i,
          message: `位置${i} 与位置${i + 1} 时间交叠（${prev.start}+${prev.duration} > ${pos.start}），同一时刻一个声部只能有一个配声`,
        });
      }
    }
    if (pos.locked.length !== plan.voiceCount) {
      blocks.push({ positionIndex: i, message: `位置${i + 1} 锁定数组长度 ${pos.locked.length} ≠ 声部数 ${plan.voiceCount}` });
    }
    pos.locked.forEach((lk, v) => {
      if (lk === null || lk === undefined) return;
      const r = plan.ranges[v];
      if (!isLegalMidi(lk)) {
        blocks.push({ positionIndex: i, message: `位置${i + 1} 声部${v + 1} 锁定音 ${lk} 不是合法半音编号` });
      } else if (r && (lk < r.low || lk > r.high)) {
        blocks.push({ positionIndex: i, message: `位置${i + 1} 声部${v + 1} 锁定音 ${lk} 超出该声部范围 [${r.low}, ${r.high}]` });
      }
    });
  });
  return blocks;
}

/** 求解级阻塞：结构问题 + 每个位置的可行候选检查（候选不足/锁定后无可行候选） */
export function solveBlocks(plan: VoicingPlan): SolveBlock[] {
  const structural = planBlocks(plan);
  if (structural.length > 0) return structural;
  const blocks: SolveBlock[] = [];
  plan.positions.forEach((_, i) => {
    const statuses = candidateStatuses(plan, i);
    if (statuses.length === 0) {
      blocks.push({ positionIndex: i, message: `位置${i + 1} 没有任何候选音高组（候选不足），无法成链` });
      return;
    }
    if (statuses.every((s) => !s.admissible)) {
      const reasons = [...new Set(statuses.flatMap((s) => s.reasons))].slice(0, 3).join('；');
      blocks.push({ positionIndex: i, message: `位置${i + 1} 在声部范围/锁定约束下无可行候选：${reasons}` });
    }
  });
  return blocks;
}

// ---------------------------------------------------------------------------
// 步进式求解器（纯函数核心 + 分块执行，供 UI 异步驱动）

export interface BaseStepper {
  readonly done: boolean;
  readonly visits: number;
  readonly blocked: boolean;
  step(): void;
  outcome(finishedAt: number): SolveOutcome;
}

export interface GlobalStepper extends BaseStepper {}

export interface LocalStepper extends BaseStepper {
  /** 已确定的链前缀（逐位置策略可较早预览） */
  readonly partialSteps: SolveStep[];
}

/**
 * 整句最小化（Viterbi 式动态规划）。
 * 访问计数口径：首行每个可行候选 1 次；之后每个 (前位候选 × 本位候选) 转移评估各 1 次。
 * 并列裁剪：前驱扫描与末行取最小都用严格小于，平局保留候选序靠前者。
 */
export function createGlobalStepper(plan: VoicingPlan, startedAt: number): GlobalStepper {
  const blocks = solveBlocks(plan);
  const blocked = blocks.length > 0;
  const adm = blocked ? [] : plan.positions.map((_, i) => admissibleAt(plan, i));
  const n = plan.positions.length;
  let visits = 0;
  let cursor = 0;
  let dpPrev: number[] = [];
  const parents: number[][] = [];

  function step(): void {
    if (blocked || cursor >= n) return;
    if (cursor === 0) {
      dpPrev = adm[0].map(() => 0);
      visits += adm[0].length;
      parents[0] = adm[0].map(() => -1);
    } else {
      const row: number[] = [];
      const prow: number[] = [];
      for (let j = 0; j < adm[cursor].length; j++) {
        let best = Infinity;
        let bestK = -1;
        for (let k = 0; k < adm[cursor - 1].length; k++) {
          visits += 1;
          const c = dpPrev[k] + moveCost(adm[cursor - 1][k].pitches, adm[cursor][j].pitches);
          if (c < best) {
            best = c;
            bestK = k;
          }
        }
        row.push(best);
        prow.push(bestK);
      }
      dpPrev = row;
      parents[cursor] = prow;
    }
    cursor += 1;
  }

  return {
    get done() {
      return blocked || cursor >= n;
    },
    get visits() {
      return visits;
    },
    get blocked() {
      return blocked;
    },
    step,
    outcome(finishedAt: number): SolveOutcome {
      if (blocked) return { ok: false, blocks };
      let bestJ = 0;
      for (let j = 1; j < dpPrev.length; j++) if (dpPrev[j] < dpPrev[bestJ]) bestJ = j;
      const js: number[] = new Array(n);
      js[n - 1] = bestJ;
      for (let i = n - 1; i > 0; i--) js[i - 1] = parents[i][js[i]];
      const steps: SolveStep[] = [];
      let cum = 0;
      for (let i = 0; i < n; i++) {
        const pitches = adm[i][js[i]].pitches;
        const mc = i === 0 ? 0 : moveCost(steps[i - 1].pitches, pitches);
        cum += mc;
        steps.push({ positionIndex: i, candidateIndex: adm[i][js[i]].index, pitches: [...pitches], moveCost: mc, cumulativeCost: cum });
      }
      return {
        ok: true,
        record: {
          strategy: 'global',
          revision: plan.revision,
          visits,
          startedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          totalCost: cum,
          steps,
          note: GLOBAL_NOTE,
        },
      };
    },
  };
}

/** 逐位置平局比较：先比代价，再比低声部（音高组字典序），最后比候选序 */
function localBetter(a: { pitches: number[]; row: number; cost: number }, b: { pitches: number[]; row: number; cost: number }): boolean {
  if (a.cost !== b.cost) return a.cost < b.cost;
  const len = Math.min(a.pitches.length, b.pitches.length);
  for (let v = 0; v < len; v++) {
    if (a.pitches[v] !== b.pitches[v]) return a.pitches[v] < b.pitches[v];
  }
  return a.row < b.row;
}

/**
 * 逐位置优先（贪心 + 可达性检查）。
 * 创建时先回扫可达性：reach[i][j] = 从位置 i 的第 j 个可行候选出发仍能到达末位；
 * 前向每步只在可达候选中取眼前最小移动，平局先低声部较低者，必要时自然换到次优可达候选。
 * 访问计数口径：可达性回扫的成对评估 + 前向每位置实际评估的可达候选数。
 */
export function createLocalStepper(plan: VoicingPlan, startedAt: number): LocalStepper {
  const blocks = solveBlocks(plan);
  const blocked = blocks.length > 0;
  const adm = blocked ? [] : plan.positions.map((_, i) => admissibleAt(plan, i));
  const n = plan.positions.length;
  let visits = 0;

  const reach: boolean[][] = [];
  if (!blocked && n > 0) {
    reach[n - 1] = adm[n - 1].map(() => true);
    for (let i = n - 2; i >= 0; i--) {
      reach[i] = adm[i].map(() => {
        for (let k = 0; k < adm[i + 1].length; k++) {
          visits += 1;
          if (reach[i + 1][k]) return true;
        }
        return false;
      });
    }
  }

  const steps: SolveStep[] = [];
  let fail: SolveBlock | null = null;

  function step(): void {
    if (blocked || fail || steps.length >= n) return;
    const i = steps.length;
    const prev = i > 0 ? steps[i - 1].pitches : null;
    let best: { pitches: number[]; row: number; cost: number } | null = null;
    for (let j = 0; j < adm[i].length; j++) {
      if (!reach[i][j]) continue;
      visits += 1;
      const c = adm[i][j];
      const cost = prev === null ? 0 : moveCost(prev, c.pitches);
      const cand = { pitches: c.pitches, row: j, cost };
      if (best === null || localBetter(cand, best)) best = cand;
    }
    if (best === null) {
      fail = { positionIndex: i, message: `位置${i + 1} 没有可到达末位的候选，逐位置求解中断（不用不合法近似替代）` };
      return;
    }
    const cum = (i > 0 ? steps[i - 1].cumulativeCost : 0) + best.cost;
    steps.push({
      positionIndex: i,
      candidateIndex: adm[i][best.row].index,
      pitches: [...best.pitches],
      moveCost: best.cost,
      cumulativeCost: cum,
    });
  }

  return {
    get done() {
      return blocked || fail !== null || steps.length >= n;
    },
    get visits() {
      return visits;
    },
    get blocked() {
      return blocked;
    },
    get partialSteps() {
      return steps;
    },
    step,
    outcome(finishedAt: number): SolveOutcome {
      if (blocked) return { ok: false, blocks };
      if (fail) return { ok: false, blocks: [fail] };
      const cum = steps.length > 0 ? steps[steps.length - 1].cumulativeCost : 0;
      return {
        ok: true,
        record: {
          strategy: 'local',
          revision: plan.revision,
          visits,
          startedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          totalCost: cum,
          steps: steps.map((s) => ({ ...s, pitches: [...s.pitches] })),
          note: LOCAL_NOTE,
        },
      };
    },
  };
}

/** 同步求解（测试/一次性场景用）；等待耗时记为 0 */
export function solveGlobal(plan: VoicingPlan): SolveOutcome {
  const s = createGlobalStepper(plan, 0);
  while (!s.done) s.step();
  return s.outcome(0);
}

export function solveLocal(plan: VoicingPlan): SolveOutcome {
  const s = createLocalStepper(plan, 0);
  while (!s.done) s.step();
  return s.outcome(0);
}

/**
 * 分块异步驱动：每步之间让出主线程（可选节拍延迟），
 * shouldAbort 返回 true（如求解期间候选被修订）则中断，不产出过期结果。
 */
export async function runStepper(
  stepper: BaseStepper,
  opts: { delayMs?: number; shouldAbort?: () => boolean; onStep?: () => void } = {},
): Promise<'done' | 'aborted'> {
  const delayMs = opts.delayMs ?? 0;
  while (!stepper.done) {
    if (opts.shouldAbort?.()) return 'aborted';
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    if (opts.shouldAbort?.()) return 'aborted';
    stepper.step();
    opts.onStep?.();
  }
  return 'done';
}

// ---------------------------------------------------------------------------
// 方案编辑算子（走工程历史，可撤销；影响链求解的编辑会使修订号 +1）

function mutatePlan(p: Project, fn: (plan: VoicingPlan) => string | null): OpResult {
  if (!p.voicing) return { ok: false, reason: '当前没有配声方案' };
  const np = cloneProject(p);
  const plan = np.voicing!;
  const err = fn(plan);
  if (err) return { ok: false, reason: err };
  plan.revision += 1;
  plan.positions.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  // 位置超出当前小节范围时扩展小节数，保证谱面与预览能定位
  for (const pos of plan.positions) {
    np.barCount = Math.max(np.barCount, barOfTick(pos.start + pos.duration - 1) + 1);
  }
  return { ok: true, project: np };
}

/** 整体设置/清除方案（新建、载入示例）；方案自带修订号，不额外递增 */
export function setVoicing(p: Project, plan: VoicingPlan | null): OpResult {
  const np = cloneProject(p);
  np.voicing = plan;
  return { ok: true, project: np };
}

/** 重命名方案：不影响链求解，不递增修订号 */
export function renameVoicing(p: Project, name: string): OpResult {
  if (!p.voicing) return { ok: false, reason: '当前没有配声方案' };
  const np = cloneProject(p);
  np.voicing!.name = name;
  return { ok: true, project: np };
}

/** 设置声部数与各声部范围；锁定数组随声部数重整 */
export function setVoicingRanges(p: Project, voiceCount: number, ranges: { low: number; high: number }[]): OpResult {
  return mutatePlan(p, (plan) => {
    if (!Number.isInteger(voiceCount) || voiceCount < 1 || voiceCount > 6) return '声部数必须是 1–6 的整数';
    if (ranges.length !== voiceCount) return '范围数量必须与声部数一致';
    for (const r of ranges) {
      if (!isLegalMidi(r.low) || !isLegalMidi(r.high) || r.low > r.high) return `范围 [${r.low}, ${r.high}] 非法（需 0≤低≤高≤127 的整数）`;
    }
    plan.voiceCount = voiceCount;
    plan.ranges = ranges.map((r) => ({ low: r.low, high: r.high }));
    for (const pos of plan.positions) {
      const locked: (number | null)[] = [];
      for (let v = 0; v < voiceCount; v++) locked.push(pos.locked[v] ?? null);
      pos.locked = locked;
    }
    return null;
  });
}

function checkPositionTime(plan: VoicingPlan, start: number, duration: number, ignoreId?: string): string | null {
  if (!isQuantized(start) || !isPositiveDuration(duration)) return '起点必须是 120 刻的非负整数倍，时值必须是 120 刻的正整数倍';
  for (const pos of plan.positions) {
    if (pos.id === ignoreId) continue;
    if (start < pos.start + pos.duration && pos.start < start + duration) {
      return `与位置（起点 ${pos.start} 刻）时间交叠，同一时刻一个声部只能有一个配声`;
    }
  }
  return null;
}

export function addVoicingPosition(p: Project, start: number, duration: number): OpResult {
  return mutatePlan(p, (plan) => {
    const err = checkPositionTime(plan, start, duration);
    if (err) return err;
    plan.positions.push({
      id: uid('vpos'),
      start,
      duration,
      candidates: [],
      locked: Array.from({ length: plan.voiceCount }, () => null),
    });
    return null;
  });
}

export function removeVoicingPosition(p: Project, posId: string): OpResult {
  return mutatePlan(p, (plan) => {
    if (!plan.positions.some((x) => x.id === posId)) return '位置不存在';
    plan.positions = plan.positions.filter((x) => x.id !== posId);
    return null;
  });
}

export function setVoicingPositionTime(p: Project, posId: string, start: number, duration: number): OpResult {
  return mutatePlan(p, (plan) => {
    const pos = plan.positions.find((x) => x.id === posId);
    if (!pos) return '位置不存在';
    const err = checkPositionTime(plan, start, duration, posId);
    if (err) return err;
    pos.start = start;
    pos.duration = duration;
    return null;
  });
}

/** 添加候选音高组：只校验半音编号合法性并排序；声部数/范围/锁定问题留待求解时具体报告 */
export function addVoicingCandidate(p: Project, posId: string, pitches: number[]): OpResult {
  return mutatePlan(p, (plan) => {
    const pos = plan.positions.find((x) => x.id === posId);
    if (!pos) return '位置不存在';
    if (pitches.length === 0) return '候选至少包含一个音高';
    for (const m of pitches) if (!isLegalMidi(m)) return `音高 ${m} 不是合法半音编号（0–127 整数）`;
    pos.candidates.push([...pitches].sort((a, b) => a - b));
    return null;
  });
}

export function removeVoicingCandidate(p: Project, posId: string, index: number): OpResult {
  return mutatePlan(p, (plan) => {
    const pos = plan.positions.find((x) => x.id === posId);
    if (!pos) return '位置不存在';
    if (index < 0 || index >= pos.candidates.length) return '候选序号越界';
    pos.candidates.splice(index, 1);
    return null;
  });
}

/** 锁定/解锁某位置某声部的音高（null = 解锁） */
export function setVoicingLock(p: Project, posId: string, voice: number, pitch: number | null): OpResult {
  return mutatePlan(p, (plan) => {
    const pos = plan.positions.find((x) => x.id === posId);
    if (!pos) return '位置不存在';
    if (voice < 0 || voice >= plan.voiceCount) return '声部号越界';
    if (pitch !== null && !isLegalMidi(pitch)) return `锁定音 ${pitch} 不是合法半音编号`;
    pos.locked[voice] = pitch;
    return null;
  });
}

// ---------------------------------------------------------------------------
// 确认生成 / 试听

/** 生成声部轨道配色 */
export const VOICING_TRACK_COLORS = ['#0ea5e9', '#f97316', '#22c55e', '#a855f7', '#eab308', '#ef4444'];

function samePitches(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * 确认一次生成或替换本次声部组：
 * - 只有当前候选修订的完整合法链可确认（修订号不一致或链不完整即拒绝）；
 * - 逐步核对预览选择在当前候选目录下仍然可行；
 * - 上一次生成的声部组整体移除，新声部组按位置时值写入（越小节自动拆连音组）；
 * - 不触碰其他声部（原谱保留），整次操作是一笔可撤销的历史记录。
 */
export function confirmVoicing(p: Project, preview: VoicingPreview): OpResult {
  const plan = p.voicing;
  if (!plan) return { ok: false, reason: '当前没有配声方案' };
  if (plan.positions.length === 0) return { ok: false, reason: '候选目录为空' };
  if (!preview.complete || preview.steps.length !== plan.positions.length) {
    return { ok: false, reason: `配声链不完整（${preview.steps.length}/${plan.positions.length}），不能确认` };
  }
  if (preview.revision !== plan.revision) {
    return { ok: false, reason: `候选目录已修订（当前修订 ${plan.revision}，预览基于修订 ${preview.revision}），请重新求解` };
  }
  for (const step of preview.steps) {
    const adm = admissibleAt(plan, step.positionIndex);
    if (!adm.some((c) => samePitches(c.pitches, step.pitches))) {
      return { ok: false, reason: `位置${step.positionIndex + 1} 的选择在当前候选修订下已不合法，请重新求解` };
    }
  }
  const np = cloneProject(p);
  const oldIds = new Set(plan.generatedTrackIds);
  np.tracks = np.tracks.filter((t) => !oldIds.has(t.id));
  const newIds: string[] = [];
  let maxEnd = 0;
  for (const pos of plan.positions) maxEnd = Math.max(maxEnd, pos.start + pos.duration);
  for (let v = 0; v < plan.voiceCount; v++) {
    const events: ScoreEvent[] = [];
    for (const step of preview.steps) {
      const pos = plan.positions[step.positionIndex];
      const note: NoteEvent = makeNote(pos.start, pos.duration, [step.pitches[v]]);
      events.push(...splitAtBars(note));
    }
    events.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    const trackId = uid('track');
    newIds.push(trackId);
    np.tracks.push({
      id: trackId,
      name: `${plan.name}·声部${v + 1}`,
      color: VOICING_TRACK_COLORS[v % VOICING_TRACK_COLORS.length],
      events,
    });
  }
  np.barCount = Math.max(np.barCount, barOfTick(maxEnd - 1) + 1);
  np.voicing = { ...np.voicing!, generatedTrackIds: newIds };
  return { ok: true, project: np };
}

/**
 * 构造试听工程：把预览链的指定声部（null = 合奏全部声部）生成为临时工程，
 * 速度与布局沿用当前工程，声音时间与正式谱面一致。
 */
export function buildAuditionProject(project: Project, plan: VoicingPlan, steps: VoicingPreview['steps'], voiceIndex: number | null): Project {
  const p = cloneProject(project);
  p.name = `试听 · ${plan.name}${voiceIndex === null ? '（合奏）' : `（声部${voiceIndex + 1}）`}`;
  p.tracks = [];
  p.voicing = null;
  const voices = voiceIndex === null ? plan.ranges.map((_, v) => v) : [voiceIndex];
  let maxEnd = 0;
  for (const v of voices) {
    const events: ScoreEvent[] = [];
    for (const step of steps) {
      const pos = plan.positions[step.positionIndex];
      maxEnd = Math.max(maxEnd, pos.start + pos.duration);
      events.push(...splitAtBars(makeNote(pos.start, pos.duration, [step.pitches[v]])));
    }
    events.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    p.tracks.push({
      id: uid('track'),
      name: voiceIndex === null ? `合奏·声部${v + 1}` : `声部${v + 1}`,
      color: VOICING_TRACK_COLORS[v % VOICING_TRACK_COLORS.length],
      events,
    });
  }
  if (maxEnd > 0) p.barCount = Math.max(p.barCount, barOfTick(maxEnd - 1) + 1);
  return p;
}
