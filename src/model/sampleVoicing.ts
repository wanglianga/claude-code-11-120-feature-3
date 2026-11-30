/**
 * 题目给定的示例配声方案：
 * - 两声部，范围分别 48–55（低声部）与 60–67（高声部）；
 * - 起点固定 (48,60)，中间允许 (48,67) 或 (55,60)，终点固定 (55,60)；
 * - 两条完整链均合法：
 *   逐位置策略先取 (48,67)（起点到两候选移动同为 7，平局取低声部较低者），总移动 7+14=21；
 *   整句最小化取 (55,60)，总移动 7+0=7。
 */

import { BAR_TICKS } from './constants';
import { uid } from './project';
import type { VoicingPlan } from './types';

export function buildSampleVoicingPlan(): VoicingPlan {
  return {
    id: uid('voicing'),
    name: '示例配声 · 两声部三位置',
    voiceCount: 2,
    ranges: [
      { low: 48, high: 55 },
      { low: 60, high: 67 },
    ],
    positions: [
      {
        id: uid('vpos'),
        start: 0,
        duration: BAR_TICKS,
        candidates: [[48, 60]],
        locked: [null, null],
      },
      {
        id: uid('vpos'),
        start: BAR_TICKS,
        duration: BAR_TICKS,
        candidates: [
          [48, 67],
          [55, 60],
        ],
        locked: [null, null],
      },
      {
        id: uid('vpos'),
        start: 2 * BAR_TICKS,
        duration: BAR_TICKS,
        candidates: [[55, 60]],
        locked: [null, null],
      },
    ],
    revision: 0,
    generatedTrackIds: [],
  };
}
