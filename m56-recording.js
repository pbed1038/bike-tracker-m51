"use strict";

const BikeRecording = (() => {
  const CHECKPOINT_MS = 30000;

  class Recording {
    constructor(store, identity, snapshot, notify, clock = () => performance.now()) {
      this.store = store;
      this.identity = identity;
      this.snapshot = snapshot;
      this.notify = notify;
      this.clock = clock;
      this.samples = [];
      this.sequence = 0;
      this.nextAt = clock() + CHECKPOINT_MS;
      this.inFlight = null;
      this.queued = false;
      this.ended = false;
      this.saved = false;
      this.error = null;
      this.stats = { checkpoints: 0, checkpointTotalMs: 0, checkpointMaxMs: 0, finalSaveMs: null, failures: 0 };
    }

    append(sample) {
      if (!this.ended) this.samples.push(sample);
    }

    tick() {
      if (!this.ended && this.clock() >= this.nextAt) this.flush();
    }

    end() {
      if (!this.ended) {
        this.ended = true;
        this.final = this.snapshot(true);
      }
      return this.flush();
    }

    flush() {
      if (!this.store || this.saved) return Promise.resolve(this.saved);
      this.nextAt = this.clock() + CHECKPOINT_MS;
      if (this.inFlight) {
        this.queued = true;
        return this.inFlight;
      }
      const batch = this.samples.slice();
      const final = this.ended;
      const snapshot = final ? this.final : this.snapshot(false);
      const start = this.clock();
      this.error = null;
      this.inFlight = this.store.persist(this.identity, this.sequence, batch, snapshot.record,
        snapshot.diagnostics, snapshot.target, final).then(() => {
        const elapsed = this.clock() - start;
        if (final) {
          this.saved = true;
          this.stats.finalSaveMs = elapsed;
        } else {
          this.stats.checkpoints += 1;
          this.stats.checkpointTotalMs += elapsed;
          this.stats.checkpointMaxMs = Math.max(this.stats.checkpointMaxMs, elapsed);
        }
        if (batch.length) this.sequence += 1;
        this.samples.splice(0, batch.length);
        return true;
      }).catch((error) => {
        this.stats.failures += 1;
        this.error = error;
        return false;
      }).then((success) => {
        this.inFlight = null;
        const queued = this.queued;
        this.queued = false;
        this.notify();
        if (queued && !final) return this.flush();
        return success;
      });
      this.notify();
      return this.inFlight;
    }

    async exportData() {
      // Read the committed prefix and take the pending tail after any queued write settles.
      while (this.inFlight) await this.inFlight;
      const tail = this.samples.slice();
      const sequence = this.sequence;
      const snapshot = this.ended ? this.final : this.snapshot(false);
      try {
        const detail = this.store && sequence ? await this.store.detail(this.identity.id) : { chunks: [] };
        if (detail.chunks.filter((chunk) => chunk.sequence < sequence).length !== sequence) {
          throw new Error("Committed workout telemetry is incomplete.");
        }
        const samples = [];
        for (const chunk of detail.chunks) {
          if (chunk.sequence < sequence) for (const sample of chunk.samples) samples.push(sample);
        }
        for (const sample of tail) samples.push(sample);
        return { workout: snapshot.record, samples, diagnostics: snapshot.diagnostics,
          storage: { ...this.stats, pendingSamples: tail.length, missingCommittedTelemetry: false } };
      } catch (error) {
        return { workout: snapshot.record, samples: tail, diagnostics: snapshot.diagnostics,
          storage: { ...this.stats, pendingSamples: tail.length, missingCommittedTelemetry: true, error: error.message } };
      }
    }
  }

  return { Recording, CHECKPOINT_MS };
})();
if (typeof module !== "undefined" && module.exports) module.exports = BikeRecording;
