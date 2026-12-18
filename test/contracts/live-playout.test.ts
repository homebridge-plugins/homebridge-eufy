import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LivePlayout } from '../../src/media/playout.js';

const ADTS_16K = Buffer.from('fff16040010000', 'hex');

describe('live playout', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
  afterEach(() => void vi.useRealTimers());

  /** Pushes a frame at each arrival time and returns when each one was released. */
  async function play(
    arrivals: readonly number[],
    push: (playout: LivePlayout, index: number, write: () => void) => void,
  ) {
    const playout = new LivePlayout(400);
    const start = performance.now();
    const left: number[] = [];
    for (const [index, at] of arrivals.entries()) {
      await vi.advanceTimersByTimeAsync(at - (performance.now() - start));
      push(playout, index, () => left.push(Math.round(performance.now() - start)));
    }
    await vi.advanceTimersByTimeAsync(2_000);
    return left;
  }

  const gaps = (times: readonly number[]) => times.slice(1).map((time, index) => time - times[index]!);

  it.each([
    ['the 90 kHz RTP clock', 6_000],
    ['ms', 67],
  ])('spaces bursty video by its source clock in %s', async (_unit, step) => {
    const left = await play([0, 67, 330, 332, 334, 336, 402], (playout, index, write) =>
      playout.pushVideo({ sourceTimestamp: (0xffff_ff00 + index * step) >>> 0 }, write),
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
      playout.pushVideo({ sourceTimestamp: index * 6_000 }, write),
    );
    expect(left.slice(2)).toEqual([1_000, 1_001, 1_002]);
  });

  it('writes nothing after it is stopped', async () => {
    const playout = new LivePlayout(400);
    const write = vi.fn();
    playout.pushVideo({ sourceTimestamp: 0 }, write);
    playout.pushAudio({ codec: 'aac-lc', data: ADTS_16K }, write);
    playout.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(write).not.toHaveBeenCalled();
  });
});
