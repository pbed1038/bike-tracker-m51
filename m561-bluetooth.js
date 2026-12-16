"use strict";

const BikeBluetooth = (() => {
  const FTMS = 0x1826;
  const HR = 0x180d;
  const MIN_W = 60;
  const MAX_W = 150;
  const STALE_MS = 5000;
  const fields = [
    [0, "speed", 2, 100], [1, "averageSpeed", 2, 100],
    [2, "cadence", 2, 2], [3, "averageCadence", 2, 2],
    [4, "distance", 3], [5, "resistance", 2, 1, true],
    [6, "power", 2, 1, true], [7, "averagePower", 2, 1, true],
    [8, "energy", 2], [8, "energyPerHour", 2], [8, "energyPerMinute", 1],
    [9, "heartRate", 1], [10, "metabolicEquivalent", 1, 10],
    [11, "elapsed", 2], [12, "remaining", 2],
  ];

  function decodeBike(value, rcr = false) {
    if (value.byteLength < 2) throw new Error("Missing Indoor Bike Data flags");
    const flags = value.getUint16(0, true);
    if (flags & 0xe000) throw new Error("Unsupported Indoor Bike Data flags");
    const suffix = rcr && flags === 0x0044 && value.byteLength === 19;
    const length = suffix ? 8 : value.byteLength;
    const data = {};
    let offset = 2;
    for (const [bit, name, size, scale = 1, signed = false] of fields) {
      const set = Boolean(flags & (1 << bit));
      if (bit === 0 ? set : !set) continue;
      if (offset + size > length) throw new Error("Truncated Indoor Bike Data at " + name);
      let raw = value.getUint8(offset);
      if (size === 2) raw = signed ? value.getInt16(offset, true) : value.getUint16(offset, true);
      if (size === 3) raw = value.getUint16(offset, true) + value.getUint8(offset + 2) * 65536;
      data[name] = bit === 8 && raw === 256 ** size - 1 ? null : raw / scale;
      offset += size;
    }
    if (offset !== length) throw new Error("Unexpected Indoor Bike Data suffix");
    return { data, suffix };
  }

  function decodeHeart(value) {
    if (value.byteLength < 2) throw new Error("Truncated Heart Rate Measurement");
    const flags = value.getUint8(0);
    const wide = Boolean(flags & 1);
    const end = (wide ? 3 : 2) + (flags & 8 ? 2 : 0);
    const remaining = value.byteLength - end;
    if (flags & 0xe0 || remaining < 0 ||
        (flags & 16 ? remaining < 2 || remaining % 2 !== 0 : remaining !== 0)) {
      throw new Error("Invalid Heart Rate Measurement length or flags");
    }
    if ((flags & 6) === 4) return { bpm: null };
    return { bpm: (wide ? value.getUint16(1, true) : value.getUint8(1)) };
  }

  const CONTROL = Object.freeze({
    DISCONNECTED: "Disconnected",
    CONNECTING: "Connecting",
    READ_ONLY: "Connected / read-only",
    REQUESTING: "Requesting control",
    ACQUIRED: "Control acquired",
    TARGET: "Target acknowledged",
    RUNNING: "Running",
    FAULT: "Control uncertain",
    ENDED: "Session ended",
  });
  const SAMPLE_LIMIT = 8000;
  const HISTORY_LIMIT = 2000;

  class IntervalStats {
    constructor() {
      this.count = 0;
      this.totalMs = 0;
      this.minMs = null;
      this.maxMs = null;
    }

    add(ms) {
      this.count += 1;
      this.totalMs += ms;
      this.minMs = this.minMs === null ? ms : Math.min(this.minMs, ms);
      this.maxMs = this.maxMs === null ? ms : Math.max(this.maxMs, ms);
    }

    summary() {
      return { count: this.count, minMs: this.minMs, maxMs: this.maxMs,
        meanMs: this.count ? this.totalMs / this.count : null };
    }
  }

  class History {
    constructor(limit) {
      this.limit = limit;
      this.entries = [];
      this.dropped = 0;
    }

    append(entry) {
      if (this.entries.length >= this.limit) {
        this.dropped += 1;
        return;
      }
      this.entries.push(entry);
    }

    export() {
      return this.entries.slice();
    }
  }

  class Link {
    constructor(app, kind) {
      this.app = app;
      this.kind = kind;
      this.state = "Disconnected";
      this.listeners = [];
      this.devices = [];
      this.statistics = { received: 0, decoded: 0, invalid: 0, staleEvents: 0,
        connectionLosses: 0, reconnectAttempts: 0 };
      this.intervals = new IntervalStats();
      this.clearReadings();
    }

    clearReadings() {
      this.last = null;
      this.lastReceived = null;
      this.readings = {};
      this.rawBpm = null;
      this.staleFields = {};
      this.frameError = null;
      this.suffixSeen = false;
    }

    transition(state, reason) {
      const previous = this.state;
      this.state = state;
      this.app.transition(this.kind, previous, state, reason);
    }

    async connect(reuse = false) {
      if (this.app.endedAt || this.state !== "Disconnected" || this.attempt ||
          (reuse && !this.selected)) return;
      this.app.begin();
      if (this.selected) this.statistics.reconnectAttempts += 1;
      const attempt = {};
      this.attempt = attempt;
      this.clearReadings();
      this.connectionFailed = false;
      const reason = reuse ? "Reconnecting to selected device" : "Opening device chooser";
      if (this.kind === "Trainer") this.app.setControl(CONTROL.CONNECTING, reason);
      this.transition("Connecting", reason);
      const trainer = this.kind === "Trainer";
      try {
        const device = reuse ? this.selected : await this.app.bluetooth.requestDevice({
          filters: trainer ? [{ services: [FTMS] }, { namePrefix: "RCR-" }] : [{ services: [HR] }],
          optionalServices: trainer ? [FTMS] : [],
        });
        if (this.attempt !== attempt || this.state !== "Connecting") return;
        this.selected = device;
        const name = device.name || "(unnamed)";
        if (!this.devices.includes(name) && this.devices.length < 20) this.devices.push(name);
        this.watch(device, "gattserverdisconnected", () => {
          if (this.current(attempt) && !device.gatt.connected) {
            this.disconnect("BLE connection lost", "loss");
          }
        });
        try {
          const server = await device.gatt.connect();
          this.ensureConnected(attempt);
          const service = await server.getPrimaryService(trainer ? FTMS : HR);
          await this.subscribe(service, trainer ? 0x2ad2 : 0x2a37, (value) => this.receive(value), attempt);
          if (trainer) {
            this.point = await this.subscribe(service, 0x2ad9, (value) => this.app.response(value), attempt);
            if (!this.point.properties.write) throw new Error("Control Point requires writes with response");
            let status;
            try {
              status = await service.getCharacteristic(0x2ada);
            } catch (error) {
              if (error.name !== "NotFoundError") throw error;
            }
            if (status) {
              await this.subscribeTo(status, (value) => {
                if (value.byteLength && value.getUint8(0) === 0xff) this.app.loseControl();
              }, attempt);
            }
          }
          this.ensureConnected(attempt);
          if (trainer) {
            this.app.trainerReconnected = this.app.trainerConnectedBefore;
            this.app.trainerConnectedBefore = true;
            this.app.setControl(CONTROL.READ_ONLY, "Connected to " + name);
          }
          this.transition("Connected", "Connected to " + name);
        } finally {
          if (!this.current(attempt) && device.gatt.connected) device.gatt.disconnect();
        }
      } catch (error) {
        if (this.current(attempt)) {
          this.connectionFailed = true;
          this.disconnect("Connection failed: " + error.message);
        }
      } finally {
        if (this.attempt === attempt && this.state !== "Connected") this.attempt = null;
        this.app.onChange();
      }
    }

    current(attempt) {
      return this.attempt === attempt && this.state !== "Disconnected";
    }

    ensureConnected(attempt) {
      if (!this.current(attempt) || !this.selected.gatt.connected) {
        throw new Error("Disconnected during setup");
      }
    }

    watch(target, event, callback) {
      target.addEventListener(event, callback);
      this.listeners.push(() => target.removeEventListener(event, callback));
    }

    async subscribe(service, id, callback, attempt) {
      const characteristic = await service.getCharacteristic(id);
      await this.subscribeTo(characteristic, callback, attempt);
      return characteristic;
    }

    async subscribeTo(characteristic, callback, attempt) {
      this.ensureConnected(attempt);
      this.watch(characteristic, "characteristicvaluechanged", (event) => {
        if (this.current(attempt) && this.selected.gatt.connected) callback(event.target.value);
      });
      await characteristic.startNotifications();
      this.ensureConnected(attempt);
    }

    disconnect(reason = "Disconnected by user", cause = "disconnect") {
      if (this.state === "Disconnected") return;
      const wasConnecting = this.state === "Connecting";
      const device = this.selected;
      for (const remove of this.listeners.splice(0)) remove();
      this.point = null;
      if (this.app.workoutEngine) this.app.workoutEngine.linkLost(this.kind, this.app.clock());
      this.clearReadings();
      if (!wasConnecting) this.attempt = null;
      if (cause === "loss") this.statistics.connectionLosses += 1;
      if (this.kind === "Trainer") this.app.invalidateControl(reason, cause);
      if (device && device.gatt.connected) device.gatt.disconnect();
      this.transition("Disconnected", reason);
    }

    receive(value) {
      const now = this.app.clock();
      this.statistics.received += 1;
      if (this.app.workoutEngine) this.app.workoutEngine.notification(this.kind, now);
      if (this.lastReceived !== null) this.intervals.add(now - this.lastReceived);
      this.lastReceived = now;
      try {
        let data;
        if (this.kind === "Trainer") {
          const decoded = decodeBike(value, /^RCR-/i.test(this.selected.name || ""));
          data = decoded.data;
          if (decoded.suffix && !this.suffixSeen) {
            this.suffixSeen = true;
            this.app.record(this.kind, "Accepted RCR 19-byte 0x0044 frame");
          }
        } else {
          data = decodeHeart(value);
          // Keep the wire value even if the contact flags invalidate the measurement.
          const rawBpm = value.getUint8(0) & 1 ? value.getUint16(1, true) : value.getUint8(1);
          this.rawBpm = rawBpm;
          if (rawBpm === 0) this.app.zeroHeartRate.append(this.app.stamp(now));
          if (data.bpm === 0) data.bpm = null;
        }
        this.statistics.decoded += 1;
        this.last = now;
        for (const field of Object.keys(data)) {
          this.readings[field] = { value: data[field], at: now };
          this.staleFields[field] = false;
        }
        if (this.app.workoutEngine) this.app.workoutEngine.readings(data, now);
        this.frameError = null;
      } catch (error) {
        this.statistics.invalid += 1;
        if (this.frameError !== error.message) this.app.record(this.kind, error.message);
        this.frameError = error.message;
      }
    }

    reading(field, now) {
      const reading = this.readings[field];
      const ageMs = reading ? now - reading.at : null;
      const status = !reading || reading.value === null ? "missing" :
        ageMs >= STALE_MS ? "stale" : "fresh";
      return { value: status === "fresh" ? reading.value : null, ageMs, status };
    }

    sample(fields, now) {
      const measurements = {};
      for (const field of fields) {
        const reading = this.reading(field, now);
        measurements[field] = field === "bpm" ? { ...reading, rawValue: this.rawBpm } : reading;
        if (reading.status === "stale" && !this.staleFields[field]) {
          this.staleFields[field] = true;
          this.statistics.staleEvents += 1;
          this.app.record(this.kind, "Stale telemetry: " + field);
        }
      }
      return { state: this.state, decodedAgeMs: this.last === null ? null : now - this.last,
        measurements };
    }

    summary() {
      return { ...this.statistics, notificationIntervalMs: this.intervals.summary() };
    }
  }

  class Prototype {
    constructor(bluetooth, { clock = () => performance.now(), utc = () => new Date().toISOString(),
      timeout = 5000, sampleLimit = SAMPLE_LIMIT, onChange = () => {} } = {}) {
      this.bluetooth = bluetooth;
      this.clock = clock;
      this.utc = utc;
      this.timeout = timeout;
      this.onChange = onChange;
      this.trainer = new Link(this, "Trainer");
      this.heart = new Link(this, "HR monitor");
      this.control = CONTROL.DISCONNECTED;
      this.target = null;
      this.pending = null;
      this.result = "No command sent";
      this.warning = null;
      this.startedAt = null;
      this.endedAt = null;
      this.workoutStartedAt = null;
      this.workoutRunningSince = null;
      this.workoutAccumulatedMs = 0;
      this.trainerConnectedBefore = false;
      this.trainerReconnected = false;
      this.samples = new History(sampleLimit);
      this.missedSampleSlots = 0;
      this.zeroHeartRate = new History(HISTORY_LIMIT);
      this.sampleIntervals = new IntervalStats();
      this.sampleDrift = new IntervalStats();
      this.lastSampleAt = null;
      this.sampleCount = 0;
      this.events = new History(HISTORY_LIMIT);
      this.recentEvents = [];
      this.transitions = new History(HISTORY_LIMIT);
      this.commands = new History(HISTORY_LIMIT);
      this.commandId = 0;
      this.ftms = { sent: 0, succeeded: 0, failed: 0, rejected: 0, timeouts: 0,
        unexpectedAcknowledgements: 0 };
      this.ackLatency = new IntervalStats();
    }

    begin() {
      if (this.startedAt !== null) return;
      this.startedAt = this.utc();
      this.startTick = this.clock();
      this.nextSample = this.startTick;
      this.record("Session", "Diagnostic session started");
    }

    elapsed(now = this.clock()) {
      if (this.startedAt === null) return 0;
      return (this.endedAt === null ? now : this.endTick) - this.startTick;
    }

    workoutElapsed(now = this.clock()) {
      return this.workoutAccumulatedMs +
        (this.workoutRunningSince === null ? 0 : now - this.workoutRunningSince);
    }

    stamp(now = this.clock()) {
      return { at: this.utc(), elapsedMs: this.elapsed(now) };
    }

    record(source, message, detail = {}) {
      const event = { ...this.stamp(), source, message, ...detail };
      this.events.append(event);
      this.recentEvents.push(event);
      if (this.recentEvents.length > 20) this.recentEvents.shift();
      this.onChange();
    }

    transition(source, from, to, reason) {
      if (from === to) return;
      this.transitions.append({ ...this.stamp(), source, from, to, reason });
      this.record(source, reason, { from, to });
    }

    setControl(state, reason) {
      const previous = this.control;
      if (previous !== state) {
        const now = this.clock();
        if (previous === CONTROL.RUNNING) {
          this.workoutAccumulatedMs = this.workoutElapsed(now);
          this.workoutRunningSince = null;
        }
        if (state === CONTROL.RUNNING) {
          if (this.workoutStartedAt === null) this.workoutStartedAt = this.utc();
          this.workoutRunningSince = now;
        }
      }
      this.control = state;
      this.transition("FTMS", previous, state, reason);
    }

    canRequest() {
      return this.trainer.state === "Connected" && !this.pending && this.control === CONTROL.READ_ONLY;
    }

    canSetTarget() {
      return this.trainer.state === "Connected" && !this.pending &&
        [CONTROL.ACQUIRED, CONTROL.TARGET, CONTROL.RUNNING].includes(this.control);
    }

    canStart() {
      return this.trainer.state === "Connected" && !this.pending && this.control === CONTROL.TARGET;
    }

    invalidateControl(reason, cause) {
      const hadControl = this.target !== null || this.pending ||
        [CONTROL.ACQUIRED, CONTROL.RUNNING, CONTROL.FAULT].includes(this.control);
      if (this.pending) this.finish(this.pending, cause, reason);
      this.target = null;
      this.result = reason;
      const uncertain = hadControl || cause === "loss" || cause === "permission-lost";
      if (uncertain) {
        this.warning = "Trainer state is uncertain. Physical resistance may remain applied.";
      }
      if (!this.endedAt) {
        this.setControl(uncertain ? CONTROL.FAULT : CONTROL.DISCONNECTED, reason);
      }
    }

    loseControl() {
      this.trainer.disconnect("FTMS control permission lost. Reconnect trainer.", "permission-lost");
    }

    response(value) {
      const pending = this.pending;
      if (!pending || !pending.writeIssued || value.byteLength !== 3 || value.getUint8(0) !== 0x80 ||
          value.getUint8(1) !== pending.opcode || pending.ack !== null) {
        this.ftms.unexpectedAcknowledgements += 1;
        const bytes = [];
        for (let index = 0; index < Math.min(value.byteLength, 8); index += 1) {
          bytes.push(value.getUint8(index));
        }
        this.record("FTMS", "Ignored unexpected acknowledgement", { bytes, length: value.byteLength });
        return;
      }
      pending.ack = { ...this.stamp(), result: value.getUint8(2),
        latencyMs: this.clock() - pending.sentTick };
      this.ackLatency.add(pending.ack.latencyMs);
      this.record("FTMS", "Matching acknowledgement received", { opcode: pending.opcode,
        commandId: pending.id, acknowledgement: pending.ack });
      if (pending.written) this.applyResponse(pending);
    }

    async requestControl() {
      if (!this.canRequest()) throw new Error("Control acquisition is unavailable");
      return this.command(new Uint8Array([0x00]), "Request Control");
    }

    async setTarget(watts) {
      if (!Number.isInteger(watts) || watts < MIN_W || watts > MAX_W) {
        throw new Error("Target must be an integer from 60 to 150 W");
      }
      if (!this.canSetTarget()) throw new Error("Target adjustment is unavailable");
      const payload = new Uint8Array([0x05, 0, 0]);
      new DataView(payload.buffer).setInt16(1, watts, true);
      return this.command(payload, "Set Target Power " + watts + " W", watts);
    }

    async start() {
      if (!this.canStart()) throw new Error("Start/Resume requires control and a confirmed target");
      return this.command(new Uint8Array([0x07]), "Start/Resume");
    }

    command(payload, label, watts = null) {
      const point = this.trainer.point;
      const opcode = payload[0];
      return new Promise((resolve) => {
        const pending = { id: ++this.commandId, opcode, label, watts, prior: this.control,
          writeIssued: false, written: false, ack: null, resolve };
        pending.requested = this.stamp();
        this.pending = pending;
        this.result = label + " pending";
        pending.timer = setTimeout(() => {
          if (this.pending === pending) this.trainer.disconnect(label + " timed out. Reconnect trainer.", "timeout");
        }, this.timeout);
        if (opcode === 0) this.setControl(CONTROL.REQUESTING, this.result);
        this.record("FTMS", this.result, { opcode, commandId: pending.id, watts });
        // Chrome 86 can use the legacy write-with-response API.
        Promise.resolve().then(() => {
          if (this.pending !== pending) return;
          const write = point.writeValueWithResponse || point.writeValue;
          pending.sentTick = this.clock();
          pending.sent = this.stamp(pending.sentTick);
          pending.writeIssued = true;
          this.ftms.sent += 1;
          return write.call(point, payload);
        }).then(() => {
          if (this.pending !== pending) return;
          pending.written = true;
          if (pending.ack !== null) this.applyResponse(pending);
        }).catch((error) => {
          if (this.pending === pending) {
            this.trainer.disconnect(label + " write failed: " + error.message, "write-failed");
          }
        });
      });
    }

    applyResponse(pending) {
      const code = pending.ack.result;
      if (code === 1) {
        const state = pending.opcode === 0 ? CONTROL.ACQUIRED :
          pending.opcode === 7 || pending.prior === CONTROL.RUNNING ? CONTROL.RUNNING : CONTROL.TARGET;
        if (pending.opcode === 5) this.target = pending.watts;
        this.finish(pending, "success", pending.label + " acknowledged");
        this.setControl(state, this.result);
        return;
      }
      const reason = { 2: "opcode not supported", 3: "invalid parameter",
        4: "operation failed", 5: "control not permitted" }[code] || "unknown result";
      const message = pending.label + " rejected: " + reason;
      this.finish(pending, "rejected", message);
      if (code === 5 || code < 2 || code > 5) {
        this.trainer.disconnect(message + ". Reconnect trainer.", "permission-lost");
      } else {
        this.setControl(pending.prior, message);
      }
    }

    finish(pending, outcome, message) {
      clearTimeout(pending.timer);
      this.pending = null;
      this.result = message;
      if (outcome === "success") this.ftms.succeeded += 1;
      else this.ftms.failed += 1;
      if (outcome === "rejected") this.ftms.rejected += 1;
      if (outcome === "timeout") this.ftms.timeouts += 1;
      const entry = { id: pending.id, opcode: pending.opcode, label: pending.label,
        requestedWatts: pending.watts, requested: pending.requested, sent: pending.sent || null, completed: this.stamp(),
        writeCompleted: pending.written, acknowledgement: pending.ack, outcome, message };
      this.commands.append(entry);
      this.record("FTMS", message, { opcode: pending.opcode, commandId: pending.id, outcome });
      pending.resolve(entry);
    }

    tick() {
      if (this.startedAt === null || this.endedAt !== null) return;
      const now = this.clock();
      if (now < this.nextSample) return;
      const missedSlots = Math.floor((now - this.nextSample) / 1000);
      this.missedSampleSlots += missedSlots;
      this.sampleCount += 1;
      this.sampleDrift.add(now - (this.nextSample + missedSlots * 1000));
      if (this.lastSampleAt !== null) this.sampleIntervals.add(now - this.lastSampleAt);
      this.lastSampleAt = now;
      this.nextSample += (missedSlots + 1) * 1000;
      const trainer = this.trainer.sample(["power", "cadence", "speed"], now);
      const heart = this.heart.sample(["bpm"], now);
      const sample = { ...this.stamp(now), trainer, heart, control: this.control,
        acknowledgedTargetWatts: this.target,
        workoutState: this.workoutEngine ? this.workoutEngine.state : null };
      this.samples.append(sample);
      if (this.onSample) this.onSample(sample);
    }

    end() {
      if (this.startedAt === null || this.endedAt !== null) return;
      this.ending = { at: this.utc(), targetBeforeEndingWatts: this.target,
        controlBeforeEnding: this.control, resistanceRelease: "unverified",
        outcome: "Recording ended; manual trainer shutdown required if still active" };
      this.endTick = this.clock();
      this.endedAt = this.ending.at;
      this.trainer.disconnect("Session ended by user", "session-ended");
      this.heart.disconnect("Session ended by user");
      this.warning = "Resistance release is unverified. Use the trainer’s manual end procedure or accessible power switch.";
      this.setControl(CONTROL.ENDED, this.ending.outcome);
    }

    diagnostics(includeSamples = true) {
      return {
        version: "M5.6.1", schemaVersion: 1, exportedAt: this.utc(),
        session: { startedAt: this.startedAt, endedAt: this.endedAt, elapsedMs: this.elapsed(),
          samplePeriodMs: 1000, missedSampleSlots: this.missedSampleSlots },
        workout: this.workoutEngine ?
          { startedAt: this.workoutEngine.startedAt, elapsedMs: this.workoutEngine.elapsed() } :
          { startedAt: this.workoutStartedAt, elapsedMs: this.workoutElapsed() },
        zeroHeartRate: { observations: this.zeroHeartRate.export(), omitted: this.zeroHeartRate.dropped },
        workoutSummary: this.workoutEngine ? this.workoutEngine.summary() : null,
        performance: { actualSampleCount: this.sampleCount, expectedSampleCount: this.sampleCount + this.missedSampleSlots,
          samplingIntervalMs: this.sampleIntervals.summary(), samplingDriftMs: this.sampleDrift.summary() },
        connections: { trainer: { devices: this.trainer.devices.slice(), state: this.trainer.state },
          heart: { devices: this.heart.devices.slice(), state: this.heart.state } },
        controlState: this.control, acknowledgedTargetWatts: this.target,
        events: this.events.export(), samples: includeSamples ? this.samples.export() : [], ftmsCommands: this.commands.export(),
        pendingFtmsCommand: this.pending ? { id: this.pending.id, opcode: this.pending.opcode,
          requestedWatts: this.pending.watts, requested: this.pending.requested, sent: this.pending.sent || null,
          acknowledgement: this.pending.ack } : null,
        transitions: this.transitions.export(), ending: this.ending || null,
        quality: { trainer: this.trainer.summary(), heart: this.heart.summary(),
          ftms: { ...this.ftms, acknowledgementLatencyMs: this.ackLatency.summary() } },
        truncation: { samples: this.samples.dropped, events: this.events.dropped,
          ftmsCommands: this.commands.dropped, transitions: this.transitions.dropped },
        physicalState: { resistanceRelease: "unverified", warning: this.warning },
      };
    }
  }

  return { Prototype, decodeBike, decodeHeart, MIN_W, MAX_W, STALE_MS, CONTROL, SAMPLE_LIMIT };
})();

if (typeof module !== "undefined" && module.exports) module.exports = BikeBluetooth;
