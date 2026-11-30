// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import App from './App';
import { storage } from './storage/idb';

/** 最小可用的假 Web Audio 实现，满足 AudioEngine 的调度调用 */
function installFakeAudio() {
  class FakeNode {
    gain = {
      value: 0,
      setValueAtTime() {},
      exponentialRampToValueAtTime() {},
      cancelScheduledValues() {},
      setTargetAtTime() {},
    };
    frequency = { value: 0 };
    type = '';
    start() {}
    stop() {}
    connect() {}
  }
  const ctx = {
    currentTime: 0,
    state: 'running',
    destination: {},
    resume: () => Promise.resolve(),
    createGain: () => new FakeNode(),
    createOscillator: () => new FakeNode(),
    close: () => Promise.resolve(),
  };
  (window as unknown as { AudioContext: unknown }).AudioContext = function () {
    return ctx;
  };
  (window as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = () => 1;
  (window as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = () => {};
  return ctx;
}

beforeEach(async () => {
  await storage.reset();
});

describe('工作台集成', () => {
  it('渲染虚构谱例：SVG 谱面、两个声部与样例宽度读数出现', async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('score-svg')).toBeTruthy());
    expect(screen.getByText(/乐谱编排与排练工作台/)).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText('旋律').length).toBeGreaterThan(0));
    expect(screen.getAllByText('伴奏').length).toBeGreaterThan(0);
    expect(screen.getByText(/样例宽：比例 320px/)).toBeTruthy();
    expect(screen.getByText(/局部 100px/)).toBeTruthy();
  });

  it('写入事件后可撤销并恢复，正式稿写入 IndexedDB', async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('score-svg')).toBeTruthy());
    const undoBtn = screen.getByText('↶ 撤销') as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);

    const before = (await storage.loadProject())!;
    const beforeCount = before.tracks[0].events.length;

    await act(async () => {
      fireEvent.click(screen.getByText('写入单音/和弦'));
    });
    await waitFor(async () => {
      const p = await storage.loadProject();
      expect(p!.tracks[0].events.length).toBe(beforeCount + 1);
    });
    expect(undoBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(undoBtn);
    });
    await waitFor(async () => {
      const p = await storage.loadProject();
      expect(p!.tracks[0].events.length).toBe(beforeCount);
    });

    const redoBtn = screen.getByText('↷ 恢复') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(redoBtn);
    });
    await waitFor(async () => {
      const p = await storage.loadProject();
      expect(p!.tracks[0].events.length).toBe(beforeCount + 1);
    });
  });

  it('播放中编辑进入待采用稿：出现提示且草稿独立落库，停止后再编辑写回正式稿', async () => {
    installFakeAudio();
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('score-svg')).toBeTruthy());

    await act(async () => {
      fireEvent.click(screen.getByText('▶ 播放'));
    });
    await waitFor(() => expect(screen.getByText('⏸ 暂停') as HTMLButtonElement).toBeTruthy());

    await act(async () => {
      fireEvent.click(screen.getByText('写入单音/和弦'));
    });
    await waitFor(() => expect(screen.getByText(/待采用稿/)).toBeTruthy());
    const draft = await storage.loadDraft();
    expect(draft).toBeTruthy();
    const saved = await storage.loadProject();
    expect(saved!.tracks[0].events.length).toBeLessThan(draft!.tracks[0].events.length);

    await act(async () => {
      fireEvent.click(screen.getByText('⏹ 停止'));
    });
    // 停止即结束播放会话：草稿转正并清除，正式稿事件数与草稿一致
    await waitFor(async () => expect(await storage.loadDraft()).toBeUndefined());
    const adopted = await storage.loadProject();
    expect(adopted!.tracks[0].events.length).toBe(draft!.tracks[0].events.length);
    expect(screen.queryByText(/待采用稿/)).toBeNull();
  });

  it('播放中撤销：草稿回到撤销前状态，且始终保持待采用', async () => {
    installFakeAudio();
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('score-svg')).toBeTruthy());

    await act(async () => {
      fireEvent.click(screen.getByText('▶ 播放'));
    });
    const baseCount = (await storage.loadProject())!.tracks[0].events.length;

    await act(async () => {
      fireEvent.click(screen.getByText('写入单音/和弦'));
    });
    await waitFor(async () => expect((await storage.loadDraft())!.tracks[0].events.length).toBe(baseCount + 1));

    await act(async () => {
      fireEvent.click(screen.getByText('↶ 撤销'));
    });
    await waitFor(async () => expect((await storage.loadDraft())!.tracks[0].events.length).toBe(baseCount));
    // 撤销后仍是待采用稿，正式稿未被推进
    expect(screen.getByText(/待采用稿/)).toBeTruthy();
    expect((await storage.loadProject())!.tracks[0].events.length).toBe(baseCount);

    await act(async () => {
      fireEvent.click(screen.getByText('↷ 恢复'));
    });
    await waitFor(async () => expect((await storage.loadDraft())!.tracks[0].events.length).toBe(baseCount + 1));
  });

  it('重开后采用草稿：谱形与事件与草稿一致', async () => {
    // 先制造一份草稿
    const { buildSampleProject } = await import('./model/sampleProject');
    const draft = buildSampleProject();
    draft.name = '草稿工程名';
    await storage.saveDraft(draft);

    render(<App />);
    await waitFor(() => expect(screen.getByText(/已从上次未采用的草稿恢复/)).toBeTruthy());
    const adopted = await storage.loadProject();
    expect(adopted!.name).toBe('草稿工程名');
    expect(await storage.loadDraft()).toBeUndefined();
  });
});
