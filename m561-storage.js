"use strict";

const BikeStorage = (() => {
  const VERSION = "M5.6.1";
  const SCHEMA = 1;
  const LEASE_MS = 90000;
  const STORES = ["profiles", "workouts", "workoutSamples", "workoutDiagnostics",
    "activeWorkoutCheckpoints", "settings"];
  const BACKUP_STORES = STORES.filter((store) => store !== "activeWorkoutCheckpoints");
  const validTarget = (value) => Number.isInteger(value) && value >= 60 && value <= 150;
  const date = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
  const uuidPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const workoutId = (id) => typeof id === "string" &&
    (uuidPattern.test(id) || /^legacy-[0-9a-f]{64}$/.test(id));
  const object = (value) => value && typeof value === "object" && !Array.isArray(value);
  const nonnegative = (value) => Number.isFinite(value) && value >= 0;
  const metricValue = (value) => value === null || Number.isFinite(value);

  function uuid() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, (byte) => ("0" + byte.toString(16)).slice(-2)).join("");
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  }

  function nameOf(raw) {
    const name = typeof raw === "string" ? raw.normalize("NFKC").trim().replace(/\s+/g, " ") : "";
    if (!name || name.length > 40 || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(name)) {
      throw new Error("Enter a display name of 1–40 characters.");
    }
    return name;
  }

  function nameKey(name) {
    return nameOf(name).toLowerCase();
  }

  function request(operation) {
    return new Promise((resolve, reject) => {
      operation.onsuccess = () => resolve(operation.result);
      operation.onerror = () => reject(operation.error);
    });
  }

  async function transaction(db, stores, mode, action) {
    const tx = db.transaction(stores, mode);
    const complete = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error("Storage transaction rolled back."));
    });
    let result;
    try {
      result = Promise.resolve(action((name) => tx.objectStore(name)));
    } catch (error) {
      result = Promise.reject(error);
    }
    result = result.catch((error) => {
      try { tx.abort(); } catch (_) { /* Transaction already ended. */ }
      throw error;
    });
    return Promise.all([result, complete]).then(([value]) => value);
  }

  function walk(cursorRequest, visit) {
    return new Promise((resolve, reject) => {
      cursorRequest.onerror = () => reject(cursorRequest.error);
      cursorRequest.onsuccess = () => {
        try {
          const cursor = cursorRequest.result;
          if (!cursor || visit(cursor) === false) resolve();
          else cursor.continue();
        } catch (error) {
          reject(error);
        }
      };
    });
  }

  function open(factory, keyRange, name = "bike-tracker-local") {
    return new Promise((resolve, reject) => {
      const opening = factory.open(name, SCHEMA);
      let blocked = false;
      opening.onblocked = () => {
        blocked = true;
        reject(new Error("Close other Bike Tracker tabs to open local storage."));
      };
      opening.onupgradeneeded = ({ oldVersion }) => {
        if (oldVersion < 1) {
          const db = opening.result;
          db.createObjectStore("profiles", { keyPath: "id" }).createIndex("name", "nameKey", { unique: true });
          const workouts = db.createObjectStore("workouts", { keyPath: "id" });
          workouts.createIndex("profileDate", ["profileId", "startedAt", "id"]);
          workouts.createIndex("date", "startedAt");
          db.createObjectStore("workoutSamples", { keyPath: ["workoutId", "sequence"] });
          db.createObjectStore("workoutDiagnostics", { keyPath: "workoutId" });
          db.createObjectStore("activeWorkoutCheckpoints", { keyPath: "key" });
          db.createObjectStore("settings", { keyPath: "key" });
        }
      };
      opening.onerror = () => reject(opening.error);
      opening.onsuccess = () => {
        opening.result.onversionchange = () => opening.result.close();
        if (blocked) return opening.result.close();
        resolve(new Store(opening.result, keyRange));
      };
    });
  }

  function profileRecord(existing, changes, now) {
    const displayName = nameOf(changes.displayName);
    if (!validTarget(changes.defaultTargetWatts)) throw new Error("Choose an integer target from 60 to 150 W.");
    if (changes.color && !/^#[0-9a-f]{6}$/i.test(changes.color)) throw new Error("Enter a color such as #36a994.");
    return { ...existing, displayName, nameKey: nameKey(displayName),
      defaultTargetWatts: changes.defaultTargetWatts, color: changes.color || null, updatedAt: now };
  }

  function makeWorkout(id, profileId, summary, status, appVersion = VERSION) {
    return { id, profileId, schemaVersion: SCHEMA, appVersion, status,
      startedAt: summary.startedAt, endedAt: summary.endedAt, summary };
  }

  function hasRecoveryData(active) {
    return Boolean(active.record && (active.sequence > 0 || active.record.summary.activeMs > 0));
  }

  class Store {
    constructor(db, keyRange) {
      this.db = db;
      this.keyRange = keyRange;
    }

    read(names, action) { return transaction(this.db, names, "readonly", action); }
    write(names, action) { return transaction(this.db, names, "readwrite", action); }

    rows(id) { return this.keyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]); }

    async profiles() {
      return this.read(["profiles", "settings"], async (store) => {
        const [profiles, active] = await Promise.all([request(store("profiles").index("name").getAll()),
          request(store("settings").get("activeProfile"))]);
        return { profiles, selected: active ? active.value : null };
      });
    }

    updateProfile(id, changes) {
      return this.write(["profiles", "activeWorkoutCheckpoints"], async (store) => {
        const profiles = store("profiles");
        const now = new Date().toISOString();
        const existing = id ? await request(profiles.get(id)) : { id: uuid(), createdAt: now,
          status: "active", lastAcknowledgedTargetWatts: null };
        if (!existing) throw new Error("Profile is unavailable.");
        const checkpoint = await request(store("activeWorkoutCheckpoints").get("active"));
        if (checkpoint && checkpoint.profileId === id) throw new Error("Resolve this profile’s workout before editing it.");
        const record = profileRecord(existing, changes, now);
        const duplicate = await request(profiles.index("name").get(record.nameKey));
        if (duplicate && duplicate.id !== record.id) throw new Error("A profile already uses this name.");
        profiles.put(record);
        return record;
      });
    }

    setProfile(id, action) {
      return this.write(["profiles", "settings", "activeWorkoutCheckpoints"], async (store) => {
        const profiles = store("profiles");
        const settings = store("settings");
        const [profile, checkpoint, selected] = await Promise.all([request(profiles.get(id)),
          request(store("activeWorkoutCheckpoints").get("active")), request(settings.get("activeProfile"))]);
        if (!profile) throw new Error("Profile is unavailable.");
        if (action === "select") {
          if (profile.status !== "active" || checkpoint) throw new Error("Profile selection is unavailable during a workout.");
          settings.put({ key: "activeProfile", value: id });
        } else {
          if (checkpoint && checkpoint.profileId === id) throw new Error("Resolve this profile’s workout before archiving it.");
          profiles.put({ ...profile, status: action === "archive" ? "archived" : "active", updatedAt: new Date().toISOString() });
          if (action === "archive" && selected && selected.value === id) settings.delete("activeProfile");
        }
      });
    }

    active() {
      return this.read(["activeWorkoutCheckpoints"], (store) => request(store("activeWorkoutCheckpoints").get("active")));
    }

    reserve(identity) {
      return this.write(["profiles", "activeWorkoutCheckpoints"], async (store) => {
        const checkpoints = store("activeWorkoutCheckpoints");
        const [active, profile] = await Promise.all([request(checkpoints.get("active")),
          request(store("profiles").get(identity.profileId))]);
        if (active) throw new Error("Resolve the workout already open in this browser before starting another.");
        if (!profile || profile.status !== "active") throw new Error("Select an active profile.");
        checkpoints.add({ key: "active", ...identity, reservedAt: new Date().toISOString(),
          leaseUntil: Date.now() + LEASE_MS, sequence: 0 });
      });
    }

    persist(identity, sequence, samples, record, diagnostics, target, final) {
      return this.write(STORES, async (store) => {
        const checkpoints = store("activeWorkoutCheckpoints");
        const workouts = store("workouts");
        const active = await request(checkpoints.get("active"));
        if (final && (!active || active.id !== identity.id)) {
          const existing = await request(workouts.get(identity.id));
          if (existing && equal(existing, record)) return;
        }
        if (!active || active.id !== identity.id || active.owner !== identity.owner || active.sequence !== sequence ||
            active.profileId !== record.profileId || record.id !== identity.id) {
          throw new Error("This workout is no longer owned by this application instance.");
        }
        const now = new Date().toISOString();
        if (samples.length) store("workoutSamples").add({ workoutId: identity.id, sequence, samples });
        store("workoutDiagnostics").put({ workoutId: identity.id, data: diagnostics });
        if (validTarget(target)) {
          const profiles = store("profiles");
          const profile = await request(profiles.get(record.profileId));
          if (profile.lastAcknowledgedTargetWatts !== target) {
            profiles.put({ ...profile, lastAcknowledgedTargetWatts: target, updatedAt: now });
          }
        }
        if (final) {
          workouts.add(record);
          checkpoints.delete("active");
        } else {
          checkpoints.put({ ...active, record, checkpointAt: now,
            sequence: sequence + Number(samples.length > 0), leaseUntil: Date.now() + LEASE_MS });
        }
      });
    }

    recordFinalTiming(id, durationMs) {
      return this.write(["workoutDiagnostics"], async (store) => {
        const table = store("workoutDiagnostics");
        const row = await request(table.get(id));
        if (!row || !row.data.performance || !row.data.performance.storage) return;
        row.data.performance.storage.finalSaveMs = durationMs;
        table.put(row);
      });
    }

    release(identity) {
      return this.write(["activeWorkoutCheckpoints"], async (store) => {
        const checkpoints = store("activeWorkoutCheckpoints");
        const active = await request(checkpoints.get("active"));
        if (active && active.id === identity.id && active.owner === identity.owner) {
          if (!active.record) checkpoints.delete("active");
          else checkpoints.put({ ...active, leaseUntil: 0 });
        }
      });
    }

    resolve(active, save) {
      return this.write(STORES, async (store) => {
        const checkpoints = store("activeWorkoutCheckpoints");
        const current = await request(checkpoints.get("active"));
        if (!current || current.id !== active.id || current.leaseUntil > Date.now() ||
            current.checkpointAt !== active.checkpointAt || current.sequence !== active.sequence) {
          throw new Error("Workout changed or is still open in another tab. Refresh recovery.");
        }
        if (save && !hasRecoveryData(current)) throw new Error("No workout data was checkpointed.");
        if (save) {
          store("workouts").add({ ...current.record, status: "interrupted" });
        } else {
          this.removeDetails(store, active.id);
        }
        checkpoints.delete("active");
      });
    }

    removeDetails(store, id) {
      store("workoutDiagnostics").delete(id);
      store("workoutSamples").delete(this.rows(id));
    }

    deleteWorkout(id) {
      return this.write(["workouts", "workoutSamples", "workoutDiagnostics"], async (store) => {
        const workouts = store("workouts");
        if (!await request(workouts.get(id))) throw new Error("Workout is unavailable.");
        workouts.delete(id);
        this.removeDetails(store, id);
      });
    }

    history(profileId, before, limit = 20) {
      const range = this.keyRange.bound([profileId, "", ""], before || [profileId, "\uffff", "\uffff"],
        false, Boolean(before));
      return this.read(["workouts"], async (store) => {
        const records = [];
        let next = null;
        let last = null;
        await walk(store("workouts").index("profileDate").openCursor(range, "prev"), (cursor) => {
          if (records.length === limit) {
            next = last;
            return false;
          }
          records.push(cursor.value);
          last = cursor.key;
        });
        return { records, next };
      });
    }

    overview(profileId) {
      const totals = { count: 0, activeMs: 0, workKj: 0, estimatedDistanceKm: 0 };
      return this.read(["workouts"], async (store) => {
        const range = this.keyRange.bound([profileId, "", ""], [profileId, "\uffff", "\uffff"]);
        await walk(store("workouts").index("profileDate").openCursor(range), ({ value }) => {
          totals.count += 1;
          for (const field of ["activeMs", "workKj", "estimatedDistanceKm"]) totals[field] += value.summary[field];
        });
        return totals;
      });
    }

    detail(id, samples = true) {
      return this.read(["workouts", "workoutSamples", "workoutDiagnostics"], async (store) => {
        const [workout, diagnostics, chunks] = await Promise.all([request(store("workouts").get(id)),
          request(store("workoutDiagnostics").get(id)),
          samples ? request(store("workoutSamples").getAll(this.rows(id))) : []]);
        return { workout, diagnostics: diagnostics ? diagnostics.data : null, chunks };
      });
    }

    backup() {
      return this.read(STORES, async (store) => {
        if (await request(store("activeWorkoutCheckpoints").get("active"))) {
          throw new Error("Resolve the open workout before backing up.");
        }
        const records = {};
        await Promise.all(BACKUP_STORES.map(async (name) => { records[name] = await request(store(name).getAll()); }));
        return { format: "bike-tracker-backup", formatVersion: 1, createdAt: new Date().toISOString(),
          appVersion: VERSION, records };
      });
    }

    merge(records, apply, legacyProfileId = null) {
      return transaction(this.db, STORES, apply ? "readwrite" : "readonly", async (store) => {
        const result = { additions: 0, identical: 0, keptSettings: 0, conflicts: [] };
        if (await request(store("activeWorkoutCheckpoints").get("active"))) {
          throw new Error("Resolve the open workout before importing.");
        }
        if (legacyProfileId) {
          const [profile, existing] = await Promise.all([request(store("profiles").get(legacyProfileId)),
            request(store("workouts").get(records.workouts[0].id))]);
          if (!profile) throw new Error("Destination profile is unavailable.");
          if (existing) {
            if (existing.profileId === legacyProfileId) result.identical = 1;
            else result.conflicts.push("This diagnostic was already imported into a different profile.");
            return result;
          }
        }
        // Issue all reads before evaluating the plan. Writes share the same transaction.
        const plan = await Promise.all(BACKUP_STORES.map(async (name) => {
          const table = store(name);
          return Promise.all(records[name].map(async (record) => {
            const key = recordKey(name, record);
            const [existing, matchingName] = await Promise.all([request(table.get(key)),
              name === "profiles" ? request(table.index("name").get(record.nameKey)) : null]);
            if (existing && equal(existing, record)) result.identical += 1;
            else if (existing && name === "settings") result.keptSettings += 1;
            else if (existing || (matchingName && matchingName.id !== record.id)) result.conflicts.push(name + " / " + key);
            else result.additions += 1;
            return { table, record, add: !existing && !matchingName };
          }));
        }));
        if (apply && result.conflicts.length === 0) {
          for (const group of plan) for (const item of group) if (item.add) item.table.add(item.record);
        }
        return result;
      });
    }
  }

  function equal(left, right) {
    if (left === right) return true;
    if (!left || !right || typeof left !== "object" || typeof right !== "object" ||
        Array.isArray(left) !== Array.isArray(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length &&
      keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && equal(left[key], right[key]));
  }

  function recordKey(name, record) {
    if (name === "profiles" || name === "workouts") return record.id;
    if (name === "workoutSamples") return [record.workoutId, record.sequence];
    if (name === "workoutDiagnostics") return record.workoutId;
    return record.key;
  }

  function requireValid(condition, message) {
    if (!condition) throw new Error(message);
  }

  function validSummary(summary) {
    return object(summary) && summary.schemaVersion === 1 && date(summary.startedAt) &&
      (summary.endedAt === null || date(summary.endedAt)) &&
      ["activeMs", "pausedMs", "totalMs", "estimatedDistanceKm",
        "trainerInterruptions", "heartInterruptions"].every((key) => nonnegative(summary[key])) &&
      Number.isFinite(summary.workKj) && Number.isFinite(summary.estimatedKcal) &&
      summary.activeMs <= summary.totalMs && summary.grossEfficiency === 0.24 && object(summary.measurements) &&
      ["power", "bpm", "cadence", "speed"].every((field) => {
        const item = summary.measurements[field];
        return object(item) && metricValue(item.average) && metricValue(item.max) &&
          Number.isFinite(item.area) && nonnegative(item.validMs) && nonnegative(item.excludedMs);
      });
  }

  function validSample(sample) {
    return object(sample) && date(sample.at) && nonnegative(sample.elapsedMs) &&
      [sample.trainer, sample.heart].every((link) => object(link) && typeof link.state === "string" && object(link.measurements)) &&
      [["trainer", "power"], ["trainer", "cadence"], ["trainer", "speed"], ["heart", "bpm"]].every(([link, field]) => {
        const reading = sample[link].measurements[field];
        return object(reading) && metricValue(reading.value) && ["fresh", "stale", "missing"].includes(reading.status) &&
          (reading.ageMs === null || nonnegative(reading.ageMs));
      }) && (sample.acknowledgedTargetWatts === null || validTarget(sample.acknowledgedTargetWatts)) &&
      typeof sample.workoutState === "string";
  }

  function validateBackup(data) {
    requireValid(object(data) && data.format === "bike-tracker-backup" && data.formatVersion === 1,
      "Unsupported backup format or version.");
    const records = data.records;
    requireValid(date(data.createdAt) && typeof data.appVersion === "string" && object(records) && BACKUP_STORES.every((name) =>
      Array.isArray(records[name]) && records[name].every(object)), "Invalid backup structure.");
    for (const name of BACKUP_STORES) {
      const keys = records[name].map((record) => JSON.stringify(recordKey(name, record)));
      requireValid(new Set(keys).size === keys.length, "Duplicate identifiers in " + name + ".");
    }
    const names = new Set();
    const profiles = new Map();
    for (const profile of records.profiles) {
      requireValid(typeof profile.id === "string" && uuidPattern.test(profile.id) &&
        nameOf(profile.displayName) === profile.displayName && nameKey(profile.displayName) === profile.nameKey &&
        !names.has(profile.nameKey) && date(profile.createdAt) && date(profile.updatedAt) &&
        ["active", "archived"].includes(profile.status) && validTarget(profile.defaultTargetWatts) &&
        (profile.color === null || (typeof profile.color === "string" && /^#[0-9a-f]{6}$/i.test(profile.color))) &&
        (profile.lastAcknowledgedTargetWatts === null || validTarget(profile.lastAcknowledgedTargetWatts)), "Invalid or duplicate profile.");
      names.add(profile.nameKey);
      profiles.set(profile.id, profile);
    }
    const workouts = new Set();
    for (const workout of records.workouts) {
      requireValid(workoutId(workout.id) && profiles.has(workout.profileId) && workout.schemaVersion === SCHEMA &&
        ["completed", "interrupted"].includes(workout.status) && ["M5.5", "M5.5.1", "M5.6", VERSION].includes(workout.appVersion) &&
        validSummary(workout.summary) && workout.startedAt === workout.summary.startedAt &&
        workout.endedAt === workout.summary.endedAt &&
        (workout.status !== "completed" || (workout.summary.state === "Ended" && date(workout.endedAt))),
      "Invalid workout or profile relationship.");
      workouts.add(workout.id);
    }
    for (const chunk of records.workoutSamples) {
      requireValid(workouts.has(chunk.workoutId) && Number.isSafeInteger(chunk.sequence) && chunk.sequence >= 0 &&
        Array.isArray(chunk.samples) && chunk.samples.every(validSample), "Invalid workout telemetry.");
    }
    for (const diagnostic of records.workoutDiagnostics) {
      requireValid(workouts.has(diagnostic.workoutId) && object(diagnostic.data), "Invalid saved diagnostics.");
    }
    for (const setting of records.settings) {
      requireValid(setting.key === "activeProfile" && profiles.has(setting.value) &&
        profiles.get(setting.value).status === "active", "Invalid profile preference.");
    }
    return records;
  }

  async function legacy(data, profileId) {
    requireValid(object(data) && ["M5.5", "M5.5.1"].includes(data.version) && data.schemaVersion === 1 &&
      object(data.session) && date(data.session.startedAt) && validSummary(data.workoutSummary) &&
      Array.isArray(data.samples) && data.samples.every(validSample) && uuidPattern.test(profileId || ""),
    "Unsupported diagnostic or missing recorded workout summary. Select a destination profile.");
    const summary = data.workoutSummary;
    const complete = summary.state === "Ended" && date(summary.endedAt) && date(data.session.endedAt) && object(data.ending);
    requireValid(complete || (["Running", "Paused", "Resuming"].includes(summary.state) &&
      summary.endedAt === null && data.session.endedAt === null), "Ambiguous workout completion state.");
    const identity = JSON.stringify([data.version, data.session.startedAt, summary.startedAt]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
    const id = "legacy-" + Array.from(new Uint8Array(digest), (byte) => ("0" + byte.toString(16)).slice(-2)).join("");
    const { samples, ...diagnostics } = data;
    const records = { profiles: [], settings: [], workouts: [makeWorkout(id, profileId, summary,
      complete ? "completed" : "interrupted", data.version)], workoutSamples: [],
    workoutDiagnostics: [{ workoutId: id, data: diagnostics }] };
    for (let offset = 0; offset < samples.length; offset += 120) {
      records.workoutSamples.push({ workoutId: id, sequence: offset / 120, samples: samples.slice(offset, offset + 120) });
    }
    return records;
  }

  return { open, uuid, makeWorkout, profileRecord, validateBackup, legacy, hasRecoveryData, VERSION };
})();
if (typeof module !== "undefined" && module.exports) module.exports = BikeStorage;
