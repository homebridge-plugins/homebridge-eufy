import type { LiveAudioFrame, LiveVideoFrame } from '@mega-yfue/eufy-sdk';

/** How long frames are held back when smoothing is on. This has to be longer than the gaps a camera on Wi-Fi leaves. */
export const PLAYOUT_DELAY_MS = 400;

/** How much arrival history to keep. Dropping older arrivals lets the timing follow a camera clock that drifts. */
const ARRIVAL_WINDOW_MS = 10_000;

/** A source clock that jumps forward by this much or more, or goes back, has restarted, as the app's player treats it. */
const CLOCK_RESET_MS = 300;

/** The longest a lane holds frames for. Past it, video drops to the next keyframe and audio drops its oldest frame. */
const MAX_HELD_MS = 2_000;

interface Held {
  readonly due: number;
  readonly write: () => void;
}

/** A queue for either video or audio. Frames leave in order, spaced by their source times. */
class Lane {
  private readonly arrivals: { at: number; offset: number }[] = [];
  private readonly queue: Held[] = [];
  private timer?: NodeJS.Timeout;
  private lastMs?: number;
  private paused = false;
  private waitingForKeyframe = false;

  constructor(private readonly delayMs: number) {}

  /**
   * Queues a frame and calls `write` when it is due: `delayMs` after the earliest it could have arrived. `keyframe` is
   * given for video only, which drops to its next keyframe when the lane is full.
   */
  push(sourceMs: number, write: () => void, keyframe?: boolean): void {
    if (this.delayMs === 0) {
      write();
      return;
    }
    const at = performance.now();
    if (this.lastMs !== undefined && (sourceMs < this.lastMs || sourceMs - this.lastMs >= CLOCK_RESET_MS)) {
      this.arrivals.length = 0;
    }
    this.lastMs = sourceMs;
    if (keyframe !== undefined) {
      if (this.waitingForKeyframe && !keyframe) {
        return;
      }
      this.waitingForKeyframe = false;
    }
    this.arrivals.push({ at, offset: at - sourceMs });
    while (at - this.arrivals[0]!.at > ARRIVAL_WINDOW_MS) {
      this.arrivals.shift();
    }
    const offset = this.arrivals.reduce((least, arrival) => Math.min(least, arrival.offset), Infinity);
    const due = offset + sourceMs + this.delayMs;
    if (this.queue.length > 0 && due - this.queue[0]!.due > MAX_HELD_MS) {
      if (keyframe === undefined) {
        this.queue.shift();
      } else {
        this.queue.length = 0;
        if (!keyframe) {
          this.waitingForKeyframe = true;
          return;
        }
      }
    }
    this.queue.push({ due, write });
    this.run();
  }

  /** Stops releasing frames until {@link resume}. */
  pause(): void {
    this.paused = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  resume(): void {
    this.paused = false;
    this.run();
  }

  stop(): void {
    this.pause();
    this.queue.length = 0;
  }

  private run(): void {
    if (this.timer || this.paused) {
      return;
    }
    while (this.queue.length && !this.paused) {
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
 * Holds live video and audio frames for a fixed delay and releases each one spaced by its source time. Video is timed by
 * the source timestamp in ms, and ADTS audio by the samples it carries. A frame later than the delay is released at
 * once. A lane holds at most {@link MAX_HELD_MS} of frames and releases nothing while paused. With a delay of 0, every
 * frame is written as it is pushed.
 */
export class LivePlayout {
  private readonly video: Lane;
  private readonly audio: Lane;
  private audioMs = 0;

  constructor(delayMs: number) {
    this.video = new Lane(delayMs);
    this.audio = new Lane(delayMs);
  }

  pushVideo(frame: Pick<LiveVideoFrame, 'sourceTimestamp' | 'keyframe'>, write: () => void): void {
    this.video.push(frame.sourceTimestamp ?? performance.now(), write, frame.keyframe);
  }

  /** ADTS audio is timed by counting its samples. Other formats don't say how long a frame is, so they use arrival time. */
  pushAudio(frame: Pick<LiveAudioFrame, 'codec' | 'data'>, write: () => void): void {
    const duration = adtsDurationMs(frame.data);
    const sourceMs = frame.codec === 'aac-lc' && duration !== undefined ? this.audioMs : performance.now();
    this.audioMs += duration ?? 0;
    this.audio.push(sourceMs, write);
  }

  pause(): void {
    this.video.pause();
    this.audio.pause();
  }

  resume(): void {
    this.video.resume();
    this.audio.resume();
  }

  /** Drops any frames still waiting. */
  stop(): void {
    this.video.stop();
    this.audio.stop();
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
