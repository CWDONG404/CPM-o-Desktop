import { INPUT_SAMPLE_RATE, PCM16_BYTES_PER_SAMPLE } from '@cpmo/protocol';
import { pcm16RmsDb } from '../o5-adapter/pcm';

/** Lightweight ingress VAD, independent of recording/ASR and proactive speech settings. */
export class UserSpeechGate {
  private heardSpeech = false;
  private silenceMs = 0;

  /** Require observed silence, not elapsed wall time: a stalled microphone is not an utterance boundary. */
  canSwitch(requiredSilenceMs: number): boolean {
    return !this.heardSpeech || this.silenceMs >= requiredSilenceMs;
  }

  /** Inspect 20ms windows so a quiet chunk average cannot conceal speech near its end. */
  observe(pcm: Uint8Array, thresholdDb: number): boolean {
    if (pcm.length % PCM16_BYTES_PER_SAMPLE !== 0) {
      this.heardSpeech = true;
      this.silenceMs = 0;
      return false;
    }
    const windowBytes = INPUT_SAMPLE_RATE * PCM16_BYTES_PER_SAMPLE / 50;
    let voiced = false;
    for (let offset = 0; offset < pcm.length; offset += windowBytes) {
      const window = pcm.subarray(offset, offset + windowBytes);
      if (pcm16RmsDb(window) >= thresholdDb) {
        this.heardSpeech = true;
        this.silenceMs = 0;
        voiced = true;
      } else {
        this.silenceMs = Math.min(60_000, this.silenceMs + window.length / PCM16_BYTES_PER_SAMPLE / INPUT_SAMPLE_RATE * 1000);
      }
    }
    return voiced;
  }
}
