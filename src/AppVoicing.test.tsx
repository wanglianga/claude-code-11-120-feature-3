// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import App from './App';
import { storage } from './storage/idb';

/** 切到自动配声标签页 */
async function openVoicingTab() {
  render(<App />);
  await waitFor(() => expect(screen.getByTestId('score-svg')).toBeTruthy());
  await act(async () => {
    fireEvent.click(screen.getByText('自动配声'));
  });
  await waitFor(() => expect(screen.getByText('自动配声工作区')).toBeTruthy());
}

beforeEach(async () => {
  await storage.reset();
});

describe('自动配声工作区', () => {
  it('示例方案随谱例载入：三个位置、候选与锁定控件可见', async () => {
    await openVoicingTab();
    expect(screen.getByDisplayValue(/示例配声 · 两声部三位置/)).toBeTruthy();
    expect(screen.getByText('位置1')).toBeTruthy();
    expect(screen.getByText('位置2')).toBeTruthy();
    expect(screen.getByText('位置3')).toBeTruthy();
    // 中间位置的两个候选（含 C4(60) 的候选组出现在多个位置）
    expect(screen.getAllByText(/C4\(60\)/).length).toBeGreaterThan(0);
    expect(screen.getByTestId('lock-1-0')).toBeTruthy();
    expect(screen.getByTestId('lock-1-1')).toBeTruthy();
  });

  it('整句求解：等待后总移动 7，谱面出现预览泳道，确认生成声部组且可撤销', async () => {
    await openVoicingTab();
    await act(async () => {
      fireEvent.click(screen.getByText('整句最小化求解（需等待）'));
    });
    // 求解中有等待指示
    expect(screen.getByTestId('solving-indicator')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('last-record').textContent).toContain('总移动 7'), { timeout: 4000 });
    expect(screen.getByTestId('last-record').textContent).toContain('候选访问 5 次');
    // 谱面预览泳道标注来源与移动
    const overlay = screen.getByTestId('voicing-preview');
    expect(overlay.textContent).toContain('配声预览');
    expect(overlay.textContent).toContain('#2 +7');
    // 确认前：工程仍只有 2 条原声部（预览不覆盖原声部）
    expect((await storage.loadProject())!.tracks).toHaveLength(2);
    // 确认生成声部组
    await act(async () => {
      fireEvent.click(screen.getByText('确认生成/替换声部组'));
    });
    await waitFor(async () => expect((await storage.loadProject())!.tracks).toHaveLength(4));
    const saved = (await storage.loadProject())!;
    const genNames = saved.tracks.slice(2).map((t) => t.name);
    expect(genNames.every((n) => n.includes('声部'))).toBe(true);
    // 低声部链 (48,55,55)，高声部链 (60,60,60)，同刻多声部起点一致
    const low = saved.tracks[2];
    const high = saved.tracks[3];
    expect(low.events.map((e) => (e.kind === 'note' ? e.pitches[0] : null))).toEqual([48, 55, 55]);
    expect(high.events.map((e) => (e.kind === 'note' ? e.pitches[0] : null))).toEqual([60, 60, 60]);
    expect(high.events.map((e) => e.start)).toEqual(low.events.map((e) => e.start));
    // 撤销：声部组整体移除
    await act(async () => {
      fireEvent.click(screen.getByText('↶ 撤销'));
    });
    await waitFor(async () => expect((await storage.loadProject())!.tracks).toHaveLength(2));
    // 恢复：声部组回来
    await act(async () => {
      fireEvent.click(screen.getByText('↷ 恢复'));
    });
    await waitFor(async () => expect((await storage.loadProject())!.tracks).toHaveLength(4));
  });

  it('逐位置求解：较早出现部分预览，完成总移动 21，与整句同修订对比', async () => {
    await openVoicingTab();
    // 先整句（总 7），再逐位置（总 21），同一修订上形成对比
    await act(async () => {
      fireEvent.click(screen.getByText('整句最小化求解（需等待）'));
    });
    await waitFor(() => expect(screen.getByTestId('last-record').textContent).toContain('总移动 7'), { timeout: 4000 });
    await act(async () => {
      fireEvent.click(screen.getByText('逐位置求解（可较早预览）'));
    });
    // 逐位置策略在完成前即可出现部分预览
    await waitFor(
      () => {
        const status = screen.getByTestId('preview-status');
        expect(status.textContent).toMatch(/预览中 [12]\/3|预览完成/);
      },
      { timeout: 2000 },
    );
    await waitFor(() => expect(screen.getByTestId('last-record').textContent).toContain('总移动 21'), { timeout: 4000 });
    expect(screen.getByTestId('last-record').textContent).toContain('候选访问 7 次');
    const compare = screen.getByTestId('strategy-compare');
    expect(compare.textContent).toContain('逐位置总移动 21');
    expect(compare.textContent).toContain('整句总移动 7');
    expect(compare.textContent).toContain('不声称全局最优');
  });

  it('求解期间修改候选：本次求解中断并记录，不产出过期结果', async () => {
    await openVoicingTab();
    await act(async () => {
      fireEvent.click(screen.getByText('整句最小化求解（需等待）'));
    });
    expect(screen.getByTestId('solving-indicator')).toBeTruthy();
    // 求解进行中锁定中间位置声部 → 修订号变化 → 求解应中断
    await act(async () => {
      fireEvent.change(screen.getByTestId('lock-1-0'), { target: { value: '48' } });
    });
    await waitFor(() => expect(screen.getByTestId('solve-log').textContent).toContain('已中断'), { timeout: 4000 });
    expect(screen.getByTestId('solve-log').textContent).toContain('不以过期链确认');
    // 中断后没有可确认的结果
    expect(screen.queryByTestId('last-record')).toBeNull();
  });

  it('求解后再改候选：预览过期，确认被禁止', async () => {
    await openVoicingTab();
    await act(async () => {
      fireEvent.click(screen.getByText('整句最小化求解（需等待）'));
    });
    await waitFor(() => expect(screen.getByTestId('last-record')).toBeTruthy(), { timeout: 4000 });
    const confirmBtn = screen.getByText('确认生成/替换声部组') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    // 尾位更换：删除终点位置的候选并添加新候选 → 旧链不可达，预览过期
    const deleteButtons = screen
      .getAllByTitle('删除候选')
      .filter((b) => b.closest('.vpos')?.textContent?.includes('位置3'));
    expect(deleteButtons.length).toBe(1);
    await act(async () => {
      fireEvent.click(deleteButtons[0]);
    });
    await waitFor(() => expect(screen.getByTestId('preview-status').textContent).toContain('已过期'));
    expect((screen.getByText('确认生成/替换声部组') as HTMLButtonElement).disabled).toBe(true);
    // 过期预览不会写入工程
    expect((await storage.loadProject())!.tracks).toHaveLength(2);
    // 同时尾位已无候选：显示具体阻塞
    expect(screen.getByTestId('voicing-blocks').textContent).toContain('候选不足');
  });

  it('锁定中间音：高声部锁定 60 后逐位置求解也只能取 (55,60)，总移动 7', async () => {
    await openVoicingTab();
    await act(async () => {
      fireEvent.change(screen.getByTestId('lock-1-1'), { target: { value: '60' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('逐位置求解（可较早预览）'));
    });
    await waitFor(() => expect(screen.getByTestId('last-record').textContent).toContain('总移动 7'), { timeout: 4000 });
    // 中间位置来源为候选#2（即 (55,60)）
    const overlay = screen.getByTestId('voicing-preview');
    expect(overlay.textContent).toContain('#2 +7');
  });

  it('锁定后无可行候选：显示具体阻塞且求解按钮禁用', async () => {
    await openVoicingTab();
    // 中间位置低声部锁定为 50：两个候选 (48,67)/(55,60) 都不满足
    await act(async () => {
      fireEvent.change(screen.getByTestId('lock-1-0'), { target: { value: '50' } });
    });
    await waitFor(() => {
      const blocks = screen.getByTestId('voicing-blocks');
      expect(blocks.textContent).toContain('无可行候选');
      expect(blocks.textContent).toContain('锁定为 50');
    });
    expect((screen.getByText('整句最小化求解（需等待）') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText('逐位置求解（可较早预览）') as HTMLButtonElement).disabled).toBe(true);
    // 解锁后阻塞消失
    await act(async () => {
      fireEvent.change(screen.getByTestId('lock-1-0'), { target: { value: '' } });
    });
    await waitFor(() => expect(screen.queryByTestId('voicing-blocks')).toBeNull());
  });

  it('取消预览保留原稿', async () => {
    await openVoicingTab();
    await act(async () => {
      fireEvent.click(screen.getByText('逐位置求解（可较早预览）'));
    });
    await waitFor(() => expect(screen.getByTestId('last-record')).toBeTruthy(), { timeout: 4000 });
    await act(async () => {
      fireEvent.click(screen.getByText('取消预览'));
    });
    await waitFor(() => expect(screen.queryByTestId('voicing-preview')).toBeNull());
    expect((await storage.loadProject())!.tracks).toHaveLength(2);
  });
});
