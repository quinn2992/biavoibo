// Plays the translated audio track with two timing modes.
//
// Live mode: incoming audio drains immediately (pass-through).
// On-release mode: while push-to-talk is held ("hold"), incoming audio
// accumulates in a queue; on "drain" (button released) playback starts
// from the beginning of the buffer and keeps appending live audio, so
// the tail of the translation that arrives after release plays gaplessly.
class BufferedPlayer extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.chunks = []; // queued Float32Array chunks
    this.offset = 0; // read offset into chunks[0]
    this.draining = true;
    // Silence compression: the interpreter model inserts long pauses in its
    // output while it listens for more input. Cap any run of near-silence at
    // maxGapMs so translated sentences flow together on playback.
    const maxGapMs = options?.processorOptions?.maxGapMs ?? 300;
    this.maxSilentSamples = Math.round((maxGapMs / 1000) * sampleRate);
    this.silentRun = 0;
    // Replay: a copy of the current turn's audio (reset by "mark"/"hold" at
    // the start of each turn), re-queued on "replay". Capped at 60 s.
    this.recent = [];
    this.recentSamples = 0;
    this.maxRecentSamples = 60 * sampleRate;
    this.port.onmessage = ({ data }) => {
      if (data.cmd === "hold") {
        this.chunks = [];
        this.offset = 0;
        this.silentRun = 0;
        this.draining = false;
        this.recent = [];
        this.recentSamples = 0;
      } else if (data.cmd === "drain") {
        this.draining = true;
      } else if (data.cmd === "mark") {
        this.recent = [];
        this.recentSamples = 0;
      } else if (data.cmd === "replay") {
        for (const c of this.recent) this.chunks.push(c);
        this.draining = true;
      }
    };
  }

  enqueue(input) {
    let peak = 0;
    for (let i = 0; i < input.length; i++) {
      const a = Math.abs(input[i]);
      if (a > peak) peak = a;
    }
    if (peak < 0.01) {
      if (this.silentRun >= this.maxSilentSamples) return; // drop excess silence
      this.silentRun += input.length;
    } else {
      this.silentRun = 0;
      // tell the page once that real sound reached the player (audio.js
      // falls back to direct playback when it never does: Firefox, 12/8)
      if (!this.heard) {
        this.heard = true;
        this.port.postMessage({ evt: "heard" });
      }
    }
    const chunk = Float32Array.from(input);
    this.chunks.push(chunk);
    if (this.recentSamples < this.maxRecentSamples) {
      this.recent.push(chunk);
      this.recentSamples += chunk.length;
    }
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0];
    if (input && input.length) this.enqueue(input);

    const output = outputs[0] && outputs[0][0];
    if (!output) return true;
    output.fill(0);
    if (!this.draining) return true;

    let written = 0;
    while (written < output.length && this.chunks.length) {
      const head = this.chunks[0];
      const n = Math.min(output.length - written, head.length - this.offset);
      output.set(head.subarray(this.offset, this.offset + n), written);
      written += n;
      this.offset += n;
      if (this.offset >= head.length) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("buffered-player", BufferedPlayer);
