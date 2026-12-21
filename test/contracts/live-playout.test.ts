import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LivePlayout } from '../../src/media/playout.js';

const ADTS_16K = Buffer.from('fff16040010000', 'hex');

describe('live playout', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
  afterEach(() => void vi.useRealTimers());

  /** Pushes a frame at each arrival time and returns the index and time of each one released. */
  async function play(
    arrivals: readonly number[],
    push: (playout: LivePlayout, index: number, write: () => void) => void,
    during?: (playout: LivePlayout, index: number) => void,
  ) {
    const playout = new LivePlayout(400);
    const start = performance.now();
    const left: [number, number][] = [];
    for (const [index, at] of arrivals.entries()) {
      await vi.advanceTimersByTimeAsync(at - (performance.now() - start));
      during?.(playout, index);
      push(playout, index, () => left.push([index, Math.round(performance.now() - start)]));
    }
    await vi.advanceTimersByTimeAsync(3_000);
    return left;
  }

  const gaps = (left: readonly [number, number][]) => left.slice(1).map(([, time], index) => time - left[index]![1]);
  const video = (playout: LivePlayout, ms: number, write: () => void, keyframe = false) =>
    playout.pushVideo({ sourceTimestamp: 1_766_000_000_000 + ms, keyframe }, write);

  it('spaces bursty video by its source time in ms', async () => {
    const left = await play([0, 67, 330, 332, 334, 336, 402], (playout, index, write) =>
      video(playout, index * 67, write, index === 0),
    );
    expect(left).toHaveLength(7);
    for (const gap of gaps(left)) expect(Math.abs(gap - 67)).toBeLessThanOrEqual(2);
  });

  it('spaces bursty ADTS audio by its sample count', async () => {
    const left = await play([0, 64, 250, 252, 256, 320], (playout, _index, write) =>
      playout.pushAudio({ codec: 'aac-lc', data: ADTS_16K }, write),
    );
    for (const gap of gaps(left)) expect(Math.abs(gap - 64)).toBeLessThanOrEqual(2);
  });

  it('releases late frames immediately and in order', async () => {
    const left = await play([0, 67, 1_000, 1_001, 1_002], (playout, index, write) =>
      video(playout, index * 67, write, index === 0),
    );
    expect(left.slice(2)).toEqual([
      [2, 1_000],
      [3, 1_001],
      [4, 1_002],
    ]);
  });

  it('treats a source clock jump of 300 ms or more as a restart, not a gap to wait out', async () => {
    const left = await play([0, 67, 134], (playout, index, write) =>
      video(playout, [0, 67, 5_000][index]!, write, true),
    );
    expect(left.map(([, time]) => time)).toEqual([400, 467, 534]);
  });

  it('holds at most 2 s of video and then drops to the next keyframe', async () => {
    const playout = new LivePlayout(400);
    const written: number[] = [];
    const start = performance.now();
    playout.pause();
    for (const [ms, keyframe] of [
      [0, true],
      [1_000, false],
      [2_100, false],
      [2_167, false],
      [2_200, true],
      [2_267, false],
    ] as const) {
      await vi.advanceTimersByTimeAsync(ms - (performance.now() - start));
      video(playout, ms, () => written.push(ms), keyframe);
    }
    playout.resume();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(written).toEqual([2_200, 2_267]);
  });

  it('releases nothing while paused, then everything due once resumed', async () => {
    const playout = new LivePlayout(400);
    const write = vi.fn();
    playout.pause();
    video(playout, 0, write, true);
    playout.pushAudio({ codec: 'aac-lc', data: ADTS_16K }, write);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(write).not.toHaveBeenCalled();
    playout.resume();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('writes every frame as it is pushed when the delay is 0, even while paused', () => {
    const playout = new LivePlayout(0);
    const write = vi.fn();
    playout.pause();
    video(playout, 0, write, false);
    playout.pushAudio({ codec: 'aac-lc', data: ADTS_16K }, write);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('writes nothing after it is stopped', async () => {
    const playout = new LivePlayout(400);
    const write = vi.fn();
    video(playout, 0, write, true);
    playout.pushAudio({ codec: 'aac-lc', data: ADTS_16K }, write);
    playout.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(write).not.toHaveBeenCalled();
  });
});
