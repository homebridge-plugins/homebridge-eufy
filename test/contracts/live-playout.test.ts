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
  const video = (playout: LivePlayout, ms: number, write: () => void) =>
    playout.pushVideo({ sourceTimestamp: 1_766_000_000_000 + ms }, write);

  it('spaces bursty video by its source time in ms', async () => {
    const left = await play([0, 67, 330, 332, 334, 336, 402], (playout, index, write) =>
      video(playout, index * 67, write),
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

  it.each(['aac-lc', 'aac-eld', 'g711a'] as const)(
    'spaces bursty %s audio by its source time, across a lost frame',
    async (codec) => {
      const times = [0, 64, 192, 256, 320];
      const left = await play([0, 64, 250, 257, 320], (playout, index, write) =>
        playout.pushAudio({ codec, data: ADTS_16K, sourceTimestamp: 1_766_000_000_000 + times[index]! }, write),
      );
      expect(gaps(left)).toHaveLength(4);
      for (const [index, gap] of gaps(left).entries()) {
        expect(Math.abs(gap - (times[index + 1]! - times[index]!))).toBeLessThanOrEqual(2);
      }
    },
  );

  it('releases late frames immediately and in order', async () => {
    const left = await play([0, 67, 1_000, 1_001, 1_002], (playout, index, write) => video(playout, index * 67, write));
    expect(left.slice(2)).toEqual([
      [2, 1_000],
      [3, 1_001],
      [4, 1_002],
    ]);
  });

  it('treats a source clock jump of 300 ms or more as a restart, not a gap to wait out', async () => {
    const left = await play([0, 67, 134], (playout, index, write) => video(playout, [0, 67, 5_000][index]!, write));
    expect(left.map(([, time]) => time)).toEqual([400, 467, 534]);
  });

  it('keeps every frame while paused, so the video configuration sent with the first one is not lost', async () => {
    const playout = new LivePlayout(400);
    const written: number[] = [];
    playout.pause();
    for (let index = 0; index < 60; index += 1) {
      video(playout, index * 67, () => written.push(index));
      await vi.advanceTimersByTimeAsync(67);
    }
    playout.resume();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(written).toEqual(Array.from({ length: 60 }, (_, index) => index));
  });

  it('holds audio too when the video released by a resume pauses it again', async () => {
    const playout = new LivePlayout(400);
    const audio = vi.fn();
    playout.pause();
    video(playout, 0, () => playout.pause());
    playout.pushAudio({ codec: 'aac-lc', data: ADTS_16K }, audio);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(playout.resume()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(audio).not.toHaveBeenCalled();
    expect(playout.resume()).toBe(true);
    expect(audio).toHaveBeenCalledOnce();
  });

  it('follows a source clock that runs slow once the earlier arrivals are 10 s old', async () => {
    const arrivals = Array.from({ length: 400 }, (_, index) => index * 68);
    const left = await play(arrivals, (playout, index, write) => video(playout, index * 67, write));
    expect(left.at(-1)![1] - arrivals.at(-1)!).toBeGreaterThan(200);
  });

  it('releases nothing while paused, then everything due once resumed', async () => {
    const playout = new LivePlayout(400);
    const write = vi.fn();
    playout.pause();
    video(playout, 0, write);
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
    video(playout, 0, write);
    playout.pushAudio({ codec: 'aac-lc', data: ADTS_16K }, write);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('writes nothing after it is stopped', async () => {
    const playout = new LivePlayout(400);
    const write = vi.fn();
    video(playout, 0, write);
    playout.pushAudio({ codec: 'aac-lc', data: ADTS_16K }, write);
    playout.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(write).not.toHaveBeenCalled();
  });
});
