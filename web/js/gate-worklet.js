// Runs on the audio thread (an AudioWorklet), so it keeps working when the tab is in the
// background, where timers are slowed down. It applies the boost and the voice gate to the
// microphone, one block of 128 samples at a time, and reports the level about 20 times a second.
//
//   boost       multiplies the voice; loud peaks are rounded off softly instead of cracking
//   gate        lets sound through only while someone is talking:
//               "auto"    follows the room's noise level; sensitivity says how far above it to open.
//                         It listens for one second when switched on (sound passes meanwhile) and
//                         takes the quietest moment as the room's noise
//               "manual"  opens above a fixed level (in dB below the loudest possible sound)
//   hold        keeps the gate open a moment after speech, so the ends of words are not cut
//   look-ahead  the sound is delayed by 5 ms, so the gate is already open when a word begins

const LOOKAHEAD = 256; // samples, 5.3 ms at 48 kHz
const REPORT_EVERY = 2048; // samples, about 43 ms

class GateProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.cfg = { mode: "off", sensitivity: 60, thresholdDb: -45, boostDb: 0, holdMs: 250 };
    this.boost = 1;
    this.line = new Float32Array(LOOKAHEAD); // delay line for the look-ahead
    this.pos = 0;
    this.gain = 0; // the gate's current gain, 0 to 1
    this.open = false;
    this.hold = 0; // blocks left before the gate closes
    this.noise = 0.002; // estimated room noise, as a level (rms)
    this.thrOpen = 0;
    this.sinceReport = 0;
    this.clipped = 0;
    this.levelSmooth = 0;
    this.warm = 0; // blocks left of the one-second noise measurement of the auto gate
    this.quiet = Infinity; // the quietest level heard during that measurement
    this.sm = 0; // level smoothed over about 50 ms
    this.aAttack = 1 - Math.exp(-1 / (0.004 * sampleRate));
    this.aRelease = 1 - Math.exp(-1 / (0.06 * sampleRate));
    // The first settings arrive with the node, so they apply from the first sample.
    this.configure(options?.processorOptions?.config);
    this.port.onmessage = (e) => { if (e.data?.type === "config") this.configure(e.data.config); };
  }

  configure(config) {
    if (!config) return;
    const before = this.cfg.mode;
    Object.assign(this.cfg, config);
    this.boost = 10 ** (this.cfg.boostDb / 20);
    if (this.cfg.mode === "auto" && before !== "auto") { // measure the room again
      this.warm = Math.ceil(sampleRate / 128);
      this.quiet = Infinity;
      this.sm = 0;
    }
  }

  /** The level above which the gate opens. */
  threshold() {
    const { mode, sensitivity, thresholdDb } = this.cfg;
    if (mode === "manual") return 10 ** (thresholdDb / 20);
    const factor = 1.5 + ((100 - sensitivity) / 100) * 5; // 1.5 times the noise at 100, 6.5 times at 0
    return Math.max(0.006, this.noise * factor);
  }

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    const output = outputs[0];
    if (!output?.length) return true;
    const out = output[0];
    if (!input) { // nothing connected: stay silent
      out.fill(0);
      return true;
    }
    const n = input.length;
    const gating = this.cfg.mode !== "off";

    // Level of this block, after the boost.
    let sum = 0;
    for (let i = 0; i < n; i++) { const v = input[i] * this.boost; sum += v * v; }
    const rms = Math.sqrt(sum / n);
    this.levelSmooth = Math.max(rms, this.levelSmooth * 0.9);

    if (this.warm > 0) { // measuring the room: let everything through
      this.sm += (rms - this.sm) * 0.05;
      if (this.warm < 330) this.quiet = Math.min(this.quiet, this.sm); // skip the first moments, while sm builds up
      if (--this.warm === 0) this.noise = Math.max(0.0005, Number.isFinite(this.quiet) ? this.quiet : this.noise);
    } else if (this.cfg.mode === "auto") {
      // Falls fast when it gets quieter. Rises slowly, and only for sound that looks like more noise,
      // not for speech.
      if (rms < this.noise) this.noise += (rms - this.noise) * 0.2;
      else if (rms < this.noise * 2.5) this.noise += (rms - this.noise) * 0.003;
      this.noise = Math.max(0.0005, this.noise);
    }

    if (gating && this.warm === 0) {
      this.thrOpen = this.threshold();
      const holdBlocks = Math.ceil((this.cfg.holdMs / 1000) * sampleRate / n);
      if (rms >= this.thrOpen) {
        this.open = true;
        this.hold = holdBlocks;
      } else if (this.open) {
        if (rms >= this.thrOpen * 0.6) this.hold = holdBlocks; // still talking, just quieter
        else if (--this.hold <= 0) this.open = false;
      }
    } else {
      this.open = true;
      if (!gating) this.thrOpen = 0;
    }

    const target = this.open ? 1 : 0;
    for (let i = 0; i < n; i++) {
      this.gain += (target - this.gain) * (target > this.gain ? this.aAttack : this.aRelease);
      const delayed = this.line[this.pos]; // what came in LOOKAHEAD samples ago
      this.line[this.pos] = input[i];
      this.pos = (this.pos + 1) % LOOKAHEAD;
      let y = delayed * this.boost * (gating ? this.gain : 1);
      const a = Math.abs(y);
      if (a > 0.8) { // round off loud peaks softly
        if (a > 0.98) this.clipped++;
        y = Math.sign(y) * (0.8 + 0.2 * Math.tanh((a - 0.8) / 0.2));
      }
      out[i] = y;
    }
    for (let c = 1; c < output.length; c++) output[c].set(out);

    this.sinceReport += n;
    if (this.sinceReport >= REPORT_EVERY) {
      this.port.postMessage({ level: this.levelSmooth, open: this.open, threshold: this.thrOpen, noise: this.noise, clipped: this.clipped });
      this.sinceReport = 0;
      this.clipped = 0;
    }
    return true;
  }
}

registerProcessor("bvc-gate", GateProcessor);
