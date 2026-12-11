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
    return { bpm: (wide ? value.getUint16(1, true) : value.getUint8(1)) || null };
  }

  class Link {
    constructor(app, kind) {
      this.app = app;
      this.kind = kind;
      this.state = "Disconnected";
      this.listeners = [];
      this.resetSamples();
    }

    resetSamples() {
      this.count = 0;
      this.last = null;
      this.samples = {};
      this.suffixSeen = false;
      this.packetError = null;
    }

    async connect() {
      if (this.state !== "Disconnected" || this.connecting) return;
      this.connecting = true;
      this.resetSamples();
      this.state = "Connecting";
      this.app.record(this.kind, "Opening device chooser");
      const trainer = this.kind === "Trainer";
      try {
        this.device = await this.app.bluetooth.requestDevice({
          filters: trainer ? [{ services: [FTMS] }, { namePrefix: "RCR-" }] : [{ services: [HR] }],
          optionalServices: trainer ? [FTMS] : [],
        });
        const device = this.device;
        this.watch(device, "gattserverdisconnected", () => {
          if (this.device === device) this.disconnect("BLE connection lost");
        });
        const server = await device.gatt.connect();
        const service = await server.getPrimaryService(trainer ? FTMS : HR);
        await this.subscribe(service, trainer ? 0x2ad2 : 0x2a37, (value) => this.receive(value), device);
        if (trainer) {
          this.point = await this.subscribe(service, 0x2ad9, (value) => this.app.response(value), device);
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
            }, device);
          }
          this.ensureConnected(device);
        }
        this.state = "Connected";
        this.app.record(this.kind, "Connected", { device: device.name || "(unnamed)" });
      } catch (error) {
        this.disconnect("Connection failed: " + error.message);
      } finally {
        this.connecting = false;
        this.app.onChange();
      }
    }

    ensureConnected(device) {
      if (this.device !== device || !device.gatt.connected) throw new Error("Disconnected during setup");
    }

    watch(target, event, callback) {
      target.addEventListener(event, callback);
      this.listeners.push(() => target.removeEventListener(event, callback));
    }

    async subscribe(service, id, callback, device) {
      const characteristic = await service.getCharacteristic(id);
      await this.subscribeTo(characteristic, callback, device);
      return characteristic;
    }

    async subscribeTo(characteristic, callback, device) {
      this.ensureConnected(device);
      this.watch(characteristic, "characteristicvaluechanged", (event) => {
        if (this.device === device) callback(event.target.value);
      });
      await characteristic.startNotifications();
      this.ensureConnected(device);
    }

    disconnect(reason = "Disconnected by user") {
      const device = this.device;
      this.device = null;
      this.point = null;
      for (const remove of this.listeners.splice(0)) remove();
      this.state = "Disconnected";
      this.resetSamples();
      if (this.kind === "Trainer") this.app.resetControl(reason);
      if (device && device.gatt.connected) device.gatt.disconnect();
      this.app.record(this.kind, reason);
    }

    receive(value) {
      this.count += 1;
      try {
        let data;
        if (this.kind === "Trainer") {
          const decoded = decodeBike(value, /^RCR-/i.test(this.device.name || ""));
          data = decoded.data;
          if (decoded.suffix && !this.suffixSeen) {
            this.suffixSeen = true;
            this.app.record(this.kind, "Accepted RCR 19-byte 0x0044 frame; ignored 11-byte suffix");
          }
        } else {
          data = decodeHeart(value);
        }
        const now = this.app.clock();
        this.last = now;
        for (const name of Object.keys(data)) this.samples[name] = { value: data[name], at: now };
        this.packetError = null;
      } catch (error) {
        if (this.packetError !== error.message) this.app.record(this.kind, error.message);
        this.packetError = error.message;
      }
    }

    metric(name) {
      const sample = this.samples[name];
      return sample && this.app.clock() - sample.at < STALE_MS ? sample.value : null;
    }
  }

  class Prototype {
    constructor(bluetooth, { clock = () => performance.now(), timeout = 5000, onChange = () => {} } = {}) {
      this.bluetooth = bluetooth;
      this.clock = clock;
      this.timeout = timeout;
      this.onChange = onChange;
      this.events = [];
      this.trainer = new Link(this, "Trainer");
      this.heart = new Link(this, "HR monitor");
      this.resetControl("No command sent");
    }

    record(source, message, detail = {}) {
      this.events.push({ at: new Date().toISOString(), source, message, ...detail });
      if (this.events.length > 200) this.events.shift();
      this.onChange();
    }

    resetControl(reason) {
      if (this.pending) this.pending.finish(new Error(reason));
      this.owned = false;
      this.started = false;
      this.target = null;
      this.result = reason;
    }

    loseControl() {
      if (this.pending) {
        this.trainer.disconnect("FTMS control permission lost during command; reconnect trainer");
        return;
      }
      this.resetControl("FTMS control permission lost");
      this.record("FTMS", this.result);
    }

    response(value) {
      const pending = this.pending;
      if (!pending || value.byteLength !== 3 || value.getUint8(0) !== 0x80 ||
          value.getUint8(1) !== pending.opcode || pending.reply !== null) {
        this.record("FTMS", "Ignored unsolicited or malformed indication");
        return;
      }
      pending.reply = value.getUint8(2);
      if (pending.written) pending.finish();
    }

    async requestControl() {
      if (this.owned) throw new Error("FTMS control already acquired");
      await this.command(new Uint8Array([0x00]), "Request Control");
    }

    async setTarget(watts) {
      if (!Number.isInteger(watts) || watts < MIN_W || watts > MAX_W) {
        throw new Error("Target must be an integer from 60 to 150 W");
      }
      if (!this.owned) throw new Error("Request FTMS control first");
      const payload = new Uint8Array([0x05, 0, 0]);
      new DataView(payload.buffer).setInt16(1, watts, true);
      await this.command(payload, "Set Target Power " + watts + " W", watts);
    }

    async start() {
      if (!this.owned || this.target === null || this.started) {
        throw new Error("Start/Resume requires control and a confirmed target");
      }
      await this.command(new Uint8Array([0x07]), "Start/Resume");
    }

    async command(payload, label, watts) {
      if (this.pending) throw new Error("An FTMS command is already pending");
      const point = this.trainer.point;
      if (this.trainer.state !== "Connected" || !point) throw new Error("Connect the trainer first");
      const opcode = payload[0];
      try {
        await new Promise((resolve, reject) => {
          const pending = {
            opcode, written: false, reply: null,
            finish: (error) => {
              if (this.pending !== pending) return;
              clearTimeout(timer);
              this.pending = null;
              if (error) {
                reject(error);
                return;
              }
              const result = pending.reply;
              if (result === 1) {
                if (opcode === 0x00) this.owned = true;
                if (opcode === 0x05) this.target = watts;
                if (opcode === 0x07) this.started = true;
                this.result = label + " acknowledged";
                this.record("FTMS", this.result, { opcode, result });
              } else {
                if (result === 5) this.resetControl("Control not permitted");
                const reason = { 2: "opcode not supported", 3: "invalid parameter",
                  4: "operation failed", 5: "control not permitted" }[result] || "unknown result";
                this.result = label + " rejected: " + reason;
                this.record("FTMS", this.result, { opcode, result });
              }
              resolve();
            },
          };
          const failLink = (message) => {
            if (this.pending === pending) this.trainer.disconnect(message);
          };
          // Reconnect after an ambiguous failure so a late reply cannot confirm another write.
          const timer = setTimeout(() => failLink(label + " timed out; reconnect trainer"), this.timeout);
          this.pending = pending;
          this.result = label + " pending";
          this.record("FTMS", this.result, { opcode });
          // Older Chrome builds expose only writeValue; the characteristic advertises write-with-response.
          const write = point.writeValueWithResponse || point.writeValue;
          Promise.resolve().then(() => {
            if (this.pending === pending) return write.call(point, payload);
          }).then(() => {
            pending.written = true;
            if (pending.reply !== null) pending.finish();
          }).catch((error) => failLink(label + " write failed: " + error.message));
        });
      } catch (error) {
        this.result = error.message;
        this.record("FTMS", this.result, { opcode });
      }
    }
  }

  return { Prototype, decodeBike, decodeHeart, MIN_W, MAX_W, STALE_MS };
})();

if (typeof module !== "undefined" && module.exports) module.exports = BikeBluetooth;
