"use strict";

const BikeWorkout = (() => {
  const STATE = Object.freeze({ READY: "Ready", STARTING: "Starting", RUNNING: "Running",
    PAUSED: "Paused", RESUMING: "Resuming", ENDING: "Ending", ENDED: "Ended" });
  const GROSS_EFFICIENCY = 0.24;
  const METRICS = ["power", "cadence", "speed", "bpm"];

  function duration(ms) {
    const total = Math.floor(ms / 1000);
    const hours = Math.floor(total / 3600);
    const minutes = String(Math.floor(total / 60) % 60).padStart(2, "0");
    const seconds = String(total % 60).padStart(2, "0");
    return (hours ? String(hours).padStart(2, "0") + ":" : "") + minutes + ":" + seconds;
  }

  class Metric {
    constructor() {
      this.area = 0;
      this.validMs = 0;
      this.max = null;
      this.held = null;
    }

    flush(now) {
      if (!this.held) return;
      const end = Math.min(now, this.held.expires);
      const ms = Math.max(0, end - this.held.since);
      this.area += this.held.value * ms;
      this.validMs += ms;
      this.held.since = end;
    }

    accept(value, now, expires) {
      this.flush(now);
      this.held = Number.isFinite(value) && expires > now ? { value, since: now, expires } : null;
      if (this.held) this.max = this.max === null ? value : Math.max(this.max, value);
    }

    snapshot(now, elapsed) {
      const ms = this.held ? Math.max(0, Math.min(now, this.held.expires) - this.held.since) : 0;
      const validMs = this.validMs + ms;
      const area = this.area + (this.held ? ms * this.held.value : 0);
      return { average: validMs ? area / validMs : null, max: this.max,
        area, validMs, excludedMs: Math.max(0, elapsed - validMs) };
    }
  }

  class Workout {
    constructor(app, bluetooth) {
      this.app = app;
      this.protocol = bluetooth;
      app.workoutEngine = this;
      this.state = STATE.READY;
      this.initialTarget = 80;
      this.lastTarget = null;
      this.message = "";
      this.startTick = null;
      this.endTick = null;
      this.runningSince = null;
      this.activeMs = 0;
      this.resumeAttempts = 0;
      this.resumeAttemptMs = 0;
      this.startedAt = null;
      this.endedAt = null;
      this.metrics = {};
      this.links = { Trainer: this.linkStats(), "HR monitor": this.linkStats() };
      for (const field of METRICS) this.metrics[field] = new Metric();
    }

    linkStats() {
      return { lastAt: null, maxGapMs: null, interruptions: 0 };
    }

    notification(kind, now) {
      if (this.state !== STATE.RUNNING) return;
      const link = this.links[kind];
      if (link.lastAt !== null) {
        const gap = now - link.lastAt;
        link.maxGapMs = link.maxGapMs === null ? gap : Math.max(link.maxGapMs, gap);
      }
      link.lastAt = now;
    }

    change(state, message) {
      const from = this.state;
      this.state = state;
      this.message = message;
      this.app.transition("Workout", from, state, message);
      if (this.onState) this.onState(state);
    }

    readyToRun() {
      const app = this.app;
      return (this.state === STATE.READY || this.state === STATE.PAUSED) &&
        app.trainer.state === "Connected" && !app.pending &&
        [this.protocol.CONTROL.READ_ONLY, this.protocol.CONTROL.ACQUIRED,
          this.protocol.CONTROL.TARGET, this.protocol.CONTROL.RUNNING].includes(app.control);
    }

    async run() {
      if (!this.readyToRun()) return false;
      const app = this.app;
      const previous = this.state;
      const watts = previous === STATE.READY ? this.initialTarget : this.lastTarget;
      const attempt = app.trainer.attempt;
      const attemptAt = app.clock();
      if (previous === STATE.PAUSED) this.resumeAttempts += 1;
      this.change(previous === STATE.READY ? STATE.STARTING : STATE.RESUMING,
        previous === STATE.READY ? "Starting workout" : "Continuing workout");
      const checkConnection = () => {
        if (app.trainer.state !== "Connected" || app.trainer.attempt !== attempt) {
          throw new Error("Trainer connection changed. Reconnect and try again.");
        }
      };
      const requireSuccess = async (command) => {
        checkConnection();
        const result = await command();
        if (result.outcome !== "success") throw new Error(result.message);
        checkConnection();
      };
      try {
        if (app.canRequest()) await requireSuccess(() => app.requestControl());
        if (app.target !== watts) await requireSuccess(() => app.setTarget(watts));
        // Software Pause does not stop the trainer. A new connection still needs Start/Resume.
        if (app.control !== this.protocol.CONTROL.RUNNING) await requireSuccess(() => app.start());
        checkConnection();
        if (app.control !== this.protocol.CONTROL.RUNNING) throw new Error("Trainer control is unavailable.");
        const now = app.clock();
        if (this.startTick === null) {
          this.startTick = now;
          this.startedAt = app.utc();
        }
        this.runningSince = now;
        this.lastTarget = app.target;
        this.change(STATE.RUNNING, "Workout running");
        return true;
      } catch (error) {
        this.change(previous, error.message);
        return false;
      } finally {
        if (previous === STATE.PAUSED) this.resumeAttemptMs += app.clock() - attemptAt;
      }
    }

    readings(data, now) {
      if (this.state !== STATE.RUNNING) return;
      for (const field of METRICS) {
        if (Object.prototype.hasOwnProperty.call(data, field)) {
          this.metrics[field].accept(data[field], now, now + this.protocol.STALE_MS);
        }
      }
    }

    linkLost(kind, now) {
      const link = this.links[kind];
      if (this.state === STATE.RUNNING || this.state === STATE.PAUSED || this.state === STATE.RESUMING) {
        link.interruptions += 1;
      }
      link.lastAt = null;
      if (kind === "Trainer") this.pause("Trainer disconnected. Reconnect, then choose Continue.");
      else this.metrics.bpm.accept(null, now, now);
    }

    freeze(now) {
      if (this.runningSince === null) return;
      this.activeMs += now - this.runningSince;
      this.runningSince = null;
      for (const link of Object.values(this.links)) link.lastAt = null;
      for (const field of METRICS) this.metrics[field].accept(null, now, now);
    }

    pause(message = "Recording paused. Trainer resistance may remain applied.") {
      if (this.state !== STATE.RUNNING) return;
      this.lastTarget = this.app.target === null ? this.lastTarget : this.app.target;
      this.freeze(this.app.clock());
      this.change(STATE.PAUSED, message);
    }

    get canAdjust() {
      return this.state === STATE.RUNNING && this.app.canSetTarget();
    }

    async adjust(watts) {
      if (!this.canAdjust) return;
      const result = await this.app.setTarget(watts);
      if (result.outcome === "success") this.lastTarget = watts;
    }

    end() {
      if (this.state !== STATE.RUNNING && this.state !== STATE.PAUSED) return;
      const now = this.app.clock();
      this.freeze(now);
      this.endTick = now;
      this.endedAt = this.app.utc();
      this.change(STATE.ENDING, "Ending workout");
      this.app.end();
      this.change(STATE.ENDED, "Workout complete.");
    }

    elapsed(now = this.app.clock()) {
      return this.activeMs + (this.runningSince === null ? 0 : now - this.runningSince);
    }

    summary(now = this.app.clock()) {
      const activeMs = this.elapsed(now);
      const totalMs = this.startTick === null ? 0 : (this.endTick === null ? now : this.endTick) - this.startTick;
      const measurements = {};
      for (const field of METRICS) measurements[field] = this.metrics[field].snapshot(now, activeMs);
      const workKj = measurements.power.area / 1000000;
      return { schemaVersion: 1, state: this.state, startedAt: this.startedAt, endedAt: this.endedAt,
        activeMs, totalMs, pausedMs: Math.max(0, totalMs - activeMs),
        resumeAttempts: this.resumeAttempts, resumeAttemptMs: this.resumeAttemptMs, measurements,
        workKj, estimatedKcal: workKj / (4.184 * GROSS_EFFICIENCY),
        estimatedDistanceKm: measurements.speed.area / 3600000, grossEfficiency: GROSS_EFFICIENCY,
        trainerInterruptions: this.links.Trainer.interruptions,
        heartInterruptions: this.links["HR monitor"].interruptions,
        trainerMaximumGapMs: this.links.Trainer.maxGapMs,
        heartMaximumGapMs: this.links["HR monitor"].maxGapMs };
    }
  }

  return { Workout, STATE, duration };
})();
if (typeof module !== "undefined" && module.exports) module.exports = BikeWorkout;
