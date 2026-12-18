import type { LiveAudioFrame, LiveVideoFrame } from '@mega-yfue/eufy-sdk';

/** How long frames are held back. This has to be longer than the gaps a camera on Wi-Fi leaves between frames. */
export const PLAYOUT_DELAY_MS = 400;

/** How much arrival history to keep. Dropping older arrivals lets the timing follow a camera clock that drifts. */
const ARRIVAL_WINDOW_MS = 10_000;

/** If the source clock jumps by more than this, it was restarted. */
const CLOCK_STEP_MS = 10_000;

/** A queue for either video or audio. Frames leave in order, spaced by their source times. */
class Lane {
  private readonly arrivals: { at: number; offset: number }[] = [];
  private readonly queue: { due: number; write: () => void }[] = [];
  private timer?: NodeJS.Timeout;
  private lastMs?: number;

  constructor(private readonly delayMs: number) {}

  /** Queues a frame and calls `write` when it is due: `delayMs` after the earliest it could have arrived. */
  push(sourceMs: number, write: () => void): void {
    const at = performance.now();
    if (this.lastMs !== undefined && Math.abs(sourceMs - this.lastMs) > CLOCK_STEP_MS) {
      this.arrivals.length = 0;
    }
    this.lastMs = sourceMs;
    this.arrivals.push({ at, offset: at - sourceMs });
    while (at - this.arrivals[0]!.at > ARRIVAL_WINDOW_MS) {
      this.arrivals.shift();
    }
    const offset = this.arrivals.reduce((least, arrival) => Math.min(least, arrival.offset), Infinity);
    this.queue.push({ due: offset + sourceMs + this.delayMs, write });
    this.run();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.queue.length = 0;
  }

  private run(): void {
    if (this.timer) {
      return;
    }
    while (this.queue.length) {
      const wait = this.queue[0]!.due - performance.now();
      if (wait > 1) {
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.run();
        }, wait);
        return;
      }
      this.queue.shift()!.write();
    }
  }
}

/**
 * Smooths out the uneven timing of a live camera's frames before they reach FFmpeg.
 *
 * A camera on Wi-Fi sends frames in bursts, and FFmpeg times each frame by when it arrives. When two frames arrive
 * together, one gets dropped. When there is a gap, a frame gets repeated. Late audio also goes out late. To avoid
 * that, every frame is held back by {@link PLAYOUT_DELAY_MS} and released at the camera's own pace. A frame that is
 * later than the delay is released immediately. Video and audio wait the same time, so they stay in sync.
 */
export class LivePlayout {
  private readonly video: Lane;
  private readonly audio: Lane;
  private videoClock?: { stamp: number; ms: number; perMs?: number };
  private audioMs = 0;

  constructor(delayMs: number) {
    this.video = new Lane(delayMs);
    this.audio = new Lane(delayMs);
  }

  pushVideo(frame: Pick<LiveVideoFrame, 'sourceTimestamp'>, write: () => void): void {
    this.video.push(this.videoMs(frame.sourceTimestamp), write);
  }

  /** ADTS audio is timed by counting its samples. Other formats don't say how long a frame is, so they use arrival time. */
  pushAudio(frame: Pick<LiveAudioFrame, 'codec' | 'data'>, write: () => void): void {
    const duration = adtsDurationMs(frame.data);
    const sourceMs = frame.codec === 'aac-lc' && duration !== undefined ? this.audioMs : performance.now();
    this.audioMs += duration ?? 0;
    this.audio.push(sourceMs, write);
  }

  /** Drops any frames still waiting. */
  stop(): void {
    this.video.stop();
    this.audio.stop();
  }

  /**
   * A frame's source time in ms. The SDK doesn't say what unit the timestamp is in, so this guesses from the first
   * step between two frames: 1000 or more means the 90 kHz RTP clock, anything smaller means ms.
   */
  private videoMs(stamp: number | undefined): number {
    if (stamp === undefined) {
      return performance.now();
    }
    const clock = (this.videoClock ??= { stamp, ms: 0 });
    const step = (stamp - clock.stamp) | 0;
    if (step !== 0) {
      clock.perMs ??= Math.abs(step) >= 1_000 ? 90 : 1;
      clock.ms += step / clock.perMs;
      clock.stamp = stamp;
    }
    return clock.ms;
  }
}

const ADTS_SAMPLE_RATES = [96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000];

/** How long one ADTS frame lasts in ms, or `undefined` if `data` doesn't start with an ADTS header. */
function adtsDurationMs(data: Buffer): number | undefined {
  if (data.length < 7 || data[0] !== 0xff || (data[1]! & 0xf0) !== 0xf0) {
    return undefined;
  }
  const rate = ADTS_SAMPLE_RATES[(data[2]! >> 2) & 0x0f];
  return rate && (1_024_000 * ((data[6]! & 0x03) + 1)) / rate;
}
