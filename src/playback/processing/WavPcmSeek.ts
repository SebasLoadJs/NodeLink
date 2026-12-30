/**
 * Bounded decoded seek for WAV sources whose container cannot be byte-sliced
 * without losing the RIFF header. Skip complete 48 kHz stereo s16le frames.
 */
export const MAX_WAV_DECODE_SEEK_MS = 30_000

export class WavPcmSeek {
  private remainingFrames: number

  constructor(positionMs = 0) {
    if (!Number.isFinite(positionMs) || positionMs < 0 || positionMs > MAX_WAV_DECODE_SEEK_MS) {
      throw new RangeError('WAV decoded seek exceeds the 30 second bound')
    }
    this.remainingFrames = Math.floor(positionMs * 48)
  }

  trim(result: { samples: Buffer; sampleRate: number; channels: number }): Buffer {
    if (this.remainingFrames === 0) return result.samples
    if (result.sampleRate !== 48000 || result.channels !== 2 || result.samples.length % 4 !== 0) {
      throw new Error('Unexpected PCM format during WAV seek')
    }
    const skipped = Math.min(this.remainingFrames, result.samples.length / 4)
    this.remainingFrames -= skipped
    return result.samples.subarray(skipped * 4)
  }

  finish(): void {
    if (this.remainingFrames > 0) {
      throw new Error('WAV ended before requested seek position')
    }
  }
}
