import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WavPcmSeek, MAX_WAV_DECODE_SEEK_MS } from '../src/playback/processing/WavPcmSeek.ts'

const packet = (samples, sampleRate = 48000, channels = 2) => ({ samples, sampleRate, channels })
test('discard exactly 500ms across multiple decoded frames', () => {
  const trimmer = new WavPcmSeek(500)
  assert.equal(trimmer.trim(packet(Buffer.alloc(64000))).length, 0)
  const next = Buffer.alloc(64000, 7)
  assert.deepEqual(trimmer.trim(packet(next)), next.subarray(32000))
  const later = Buffer.alloc(4000, 8)
  assert.equal(trimmer.trim(packet(later)), later)
  trimmer.finish()
})
test('fractional milliseconds remain aligned to frames', () => {
  const trimmer = new WavPcmSeek(0.05)
  const input = Buffer.alloc(16)
  assert.equal(trimmer.trim(packet(input)).length, 8)
  trimmer.finish()
})
test('zero is transparent and does not change other decoders', () => {
  const trimmer = new WavPcmSeek()
  const samples = Buffer.alloc(7)
  assert.equal(trimmer.trim(packet(samples, 44100, 1)), samples)
  trimmer.finish()
})
test('reject unsafe offsets, unexpected PCM and truncated audio', () => {
  for (const pos of [-1, NaN, Infinity, MAX_WAV_DECODE_SEEK_MS + 1]) {
    assert.throws(() => new WavPcmSeek(pos), RangeError)
  }
  const trimmer = new WavPcmSeek(500)
  assert.throws(() => trimmer.trim(packet(Buffer.alloc(4), 44100)), /PCM format/)
  assert.throws(() => trimmer.trim(packet(Buffer.alloc(3))), /PCM format/)
  assert.throws(() => trimmer.finish(), /ended before/)
})
