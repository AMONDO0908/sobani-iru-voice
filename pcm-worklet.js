class CryWindow extends AudioWorkletProcessor {
  constructor() {
    super();
    // YAMNet classifies 975 ms windows. Keep half the audio for the next window.
    this.samples = new Float32Array(Math.round(sampleRate * 0.975));
    this.overlap = Math.floor(this.samples.length / 2);
    this.position = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (const sample of channel) {
      this.samples[this.position++] = sample;
      if (this.position === this.samples.length) {
        const window = this.samples.slice();
        this.port.postMessage(window, [window.buffer]);
        this.samples.copyWithin(0, this.samples.length - this.overlap);
        this.position = this.overlap;
      }
    }
    return true;
  }
}

registerProcessor('cry-window', CryWindow);
