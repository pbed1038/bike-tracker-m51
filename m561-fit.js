"use strict";

const BikeFit = (() => {
  const EPOCH = 631065600;
  const U8 = 2, U16 = 0x84, U32 = 0x86, ENUM = 0;
  const size = { [U8]: 1, [ENUM]: 1, [U16]: 2, [U32]: 4 };
  const max = { [U8]: 255, [ENUM]: 255, [U16]: 65535, [U32]: 4294967295 };
  const common = [[254,U16],[253,U32],[0,ENUM],[1,ENUM],[2,U32],[7,U32],[8,U32],[9,U32],[11,U16]];
  const definitions = [
    [0, [[0,ENUM],[1,U16],[2,U16],[4,U32]]],
    [21, [[253,U32],[0,ENUM],[1,ENUM],[4,U8]]],
    [20, [[253,U32],[3,U8],[4,U8],[5,U32],[6,U16],[7,U16]]],
    [19, [...common,[15,U8],[16,U8],[17,U8],[18,U8],[19,U16],[20,U16],[25,ENUM],[39,ENUM],[41,U32],[155,U16]]],
    [18, [...common,[5,ENUM],[6,ENUM],[16,U8],[17,U8],[18,U8],[19,U8],[20,U16],[21,U16],[25,U16],[26,U16],[48,U32],[196,U16]]],
    [34, [[253,U32],[0,U32],[1,U16],[2,ENUM],[3,ENUM],[4,ENUM]]],
  ];

  function crc(bytes) {
    let value = 0;
    for (const byte of bytes) {
      value ^= byte;
      for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xa001 : 0);
    }
    return value;
  }

  function encode(workout, chunks, diagnostics = null) {
    const s = workout.summary;
    const start = Date.parse(workout.startedAt);
    const end = workout.endedAt ? Date.parse(workout.endedAt) : start + s.totalMs;
    const stamp = (ms) => Math.floor(ms / 1000) - EPOCH;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || stamp(start) < 0x10000000 ||
        stamp(end) >= max[U32] || !["completed","interrupted"].includes(workout.status)) {
      throw new Error("This workout has no valid FIT timeline.");
    }
    const bytes = [];
    const defined = new Set();
    function put(value, length) {
      for (let i = 0; i < length; i++) bytes.push((value >>> (8 * i)) & 255);
    }
    function write(local, values) {
      const [global, fields] = definitions[local];
      if (!defined.has(local)) {
        bytes.push(0x40 | local, 0, 0);
        put(global, 2);
        bytes.push(fields.length);
        for (const [field, type] of fields) bytes.push(field, size[type], type);
        defined.add(local);
      }
      bytes.push(local);
      fields.forEach(([, type], i) => {
        const value = values[i];
        put(Number.isFinite(value) && value >= 0 && Math.round(value) < max[type] ? Math.round(value) : max[type], size[type]);
      });
    }
    const timeline = [];
    const timer = (ms, on) => timeline.push([ms, on ? 0 : 2, 1, [stamp(ms), 0, on ? 0 : 4, 0]]);
    const transitions = diagnostics && Array.isArray(diagnostics.transitions) ? diagnostics.transitions.filter(
      (event) => event.source === "Workout" && ["Running","Paused","Ending"].includes(event.to)) : [];
    timer(start, true);
    let running = true;
    const change = (ms, next) => {
      if (running !== next) timer(ms, next);
      running = next;
    };
    for (const event of transitions) {
      const ms = Date.parse(event.at);
      if (ms >= start && ms <= end) change(ms, event.to === "Running");
    }
    if (transitions.length) {
      if (running) timer(end, false);
    } else {
      running = true;
    }
    const fresh = (reading, scale = 1, minimum = 0) => reading && reading.status === "fresh" &&
      Number.isFinite(reading.value) && reading.value >= minimum ? reading.value * scale : null;
    const records = new Map();
    for (const chunk of chunks) for (const p of chunk.samples) {
      const ms = Number.isFinite(p.workoutElapsedMs) ? start + p.workoutElapsedMs : Date.parse(p.at);
      if (!(ms >= start && ms <= end)) continue;
      if (!transitions.length && ["Running","Paused","Resuming"].includes(p.workoutState)) {
        change(ms, p.workoutState === "Running");
      }
      if (p.workoutState !== "Running") continue;
      const trainer = p.trainer.measurements;
      const values = [fresh(p.heart.measurements.bpm, 1, 1), fresh(trainer.cadence), null,
        fresh(trainer.speed, 1000 / 3.6), fresh(trainer.power)];
      if (values.some((value) => value !== null)) records.set(stamp(ms), [ms, 1, 2, [stamp(ms), ...values]]);
    }
    if (!transitions.length && running) timer(end, false);
    for (const row of records.values()) timeline.push(row);
    write(0, [4,255,0,stamp(start)]);
    timeline.sort((a,b) => a[0] - b[0] || a[1] - b[1]);
    for (const [, , type, values] of timeline) write(type, values);
    const totals = [stamp(start), s.totalMs, s.activeMs, s.estimatedDistanceKm * 100000, s.estimatedKcal];
    const metrics = ["bpm", "cadence", "power"].reduce((result, field) => {
      const metric = s.measurements[field];
      return result.concat(metric.average, metric.max);
    }, []);
    write(3, [0,stamp(end),9,1,...totals,...metrics,2,6,s.workKj * 1000]);
    write(4, [0,stamp(end),8,1,...totals,2,6,...metrics,0,1,s.workKj * 1000]);
    write(5, [stamp(end),s.activeMs,1,0,26,1]);
    const file = new Uint8Array(16 + bytes.length);
    const view = new DataView(file.buffer);
    file.set([14, 0x10]);
    view.setUint16(2, 21218, true);
    view.setUint32(4, bytes.length, true);
    file.set([46,70,73,84], 8);
    view.setUint16(12, crc(file.subarray(0,12)), true);
    file.set(bytes,14);
    view.setUint16(file.length - 2, crc(file.subarray(0,-2)), true);
    return file;
  }

  function filename(start) {
    const date = new Date(start);
    const pad = (n) => String(n).padStart(2, "0");
    return "BikeTracker_" + date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" +
      pad(date.getDate()) + "_" + [date.getHours(),date.getMinutes(),date.getSeconds()].map(pad).join("") + ".fit";
  }

  return { encode, filename };
})();
if (typeof module !== "undefined" && module.exports) module.exports = BikeFit;
