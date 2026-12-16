"use strict";

(() => {
  const { Prototype, MIN_W, MAX_W, STALE_MS } = BikeBluetooth;
  const { Workout, STATE, duration } = BikeWorkout;
  const byId = (id) => document.getElementById(id);
  const supported = window.isSecureContext && navigator.bluetooth &&
    typeof navigator.bluetooth.requestDevice === "function";
  let app = new Prototype(navigator.bluetooth);
  let workout = new Workout(app, BikeBluetooth);
  const targets = Array.from(document.querySelectorAll("[data-watts], [data-delta]"));
  let confirmation;
  let exported = false;
  let refreshUpdate = () => {};
  let latestEvent;
  let lastFrame = -Infinity;
  let rendering = false;
  const renderTimes = { count: 0, totalMs: 0, maxMs: 0 };
  const longTasks = { count: 0, maxMs: 0 };
  let observer;
  try {
    if (typeof PerformanceObserver === "function" &&
        (PerformanceObserver.supportedEntryTypes || []).includes("longtask")) {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTasks.count += 1;
          longTasks.maxMs = Math.max(longTasks.maxMs, entry.duration);
        }
      });
      observer.observe({ entryTypes: ["longtask"] });
    }
  } catch {
    observer = null;
  }

  let recording = null;
  const chart = [];
  const chartStats = { count: 0, totalMs: 0, maxMs: 0 };

  function drawChart() {
    const start = app.clock();
    BikeChart.draw(byId("live-chart"), chart);
    const ms = app.clock() - start;
    chartStats.count += 1;
    chartStats.totalMs += ms;
    chartStats.maxMs = Math.max(chartStats.maxMs, ms);
  }
  let starting = false;
  let exporting = false;
  let exportStatus = "";
  let temporaryAvailable = false;
  let temporaryMode = false;
  const local = new BikeLocal.Local({
    render,
    editable: () => !starting && [STATE.READY, STATE.ENDED].includes(workout.state) &&
      (!recording || recording.saved || (!recording.store && exported)),
    profile: (profile) => { if (workout.state === STATE.READY) workout.initialTarget = profile ? profile.defaultTargetWatts : 80; },
  });

  function mayStart() {
    return !local.loading && !local.busy && !local.active && Boolean(local.profile) && !starting;
  }

  function diagnosticSnapshot(includeSamples) {
    const data = app.diagnostics(includeSamples);
    data.performance.dashboardRenderMs = { count: renderTimes.count, maxMs: renderTimes.maxMs,
      meanMs: renderTimes.count ? renderTimes.totalMs / renderTimes.count : null };
    data.performance.chartRenderMs = { ...chartStats };
    data.performance.longTasks = observer ? { ...longTasks } : null;
    if (recording) {
      data.workoutId = recording.identity.id;
      data.profileId = recording.identity.profileId;
      data.performance.storage = { ...recording.stats, pendingSamples: recording.samples.length };
    }
    return data;
  }

  async function startWorkout(attempt) {
    if (!mayStart()) return;
    starting = true;
    const identity = { id: BikeStorage.uuid(), profileId: local.profile.id, owner: local.owner };
    let reserved = false;
    render();
    try {
      if (local.store && !temporaryMode) {
        await local.store.reserve(identity);
        reserved = true;
      } else if (local.store) {
        local.active = await local.store.active();
        if (local.active) throw new Error("Resolve the workout already open in this browser before starting another.");
      }
      if (app.trainer.attempt !== attempt || !workout.readyToRun()) return;
      recording = new BikeRecording.Recording(temporaryMode ? null : local.store, identity, (final) => {
        const diagnostics = diagnosticSnapshot(false);
        delete diagnostics.samples;
        return { record: BikeStorage.makeWorkout(identity.id, identity.profileId, diagnostics.workoutSummary,
          final ? "completed" : "recording"), diagnostics, target: workout.lastTarget };
      }, render, () => app.clock());
      const started = await workout.run();
      if (started) reserved = false;
      else recording = null;
    } catch (error) {
      local.error = error.message || String(error);
      if (!reserved && local.store) {
        try {
          local.active = await local.store.active();
          temporaryAvailable = !local.active && error.name === "QuotaExceededError";
        }
        catch (_) { /* Keep the original error visible. */ }
      }
    } finally {
      if (reserved) {
        try { await local.store.release(identity); }
        catch (error) { local.error = error.message || String(error); }
      }
      starting = false;
      render();
    }
  }

  function onWorkoutState(state) {
    if (!recording || ![STATE.RUNNING, STATE.PAUSED].includes(state)) return;
    Promise.resolve().then(() => { if (recording && !recording.ended) recording.flush(); });
  }
  function onSample(sample) {
    if (!recording || workout.startTick === null) return;
    const entry = { ...sample, workoutElapsedMs: app.clock() - workout.startTick };
    recording.append(entry);
    chart.push(BikeChart.point(entry, Date.parse(workout.startedAt)));
    if (chart.length > BikeChart.LIMIT) chart.shift();
  }
  workout.onState = onWorkoutState;
  app.onSample = onSample;

  function write(id, value) {
    const node = byId(id);
    const label = value == null ? "—" : String(value);
    if (node.textContent !== label) node.textContent = label;
  }

  function enabled(id, show, allow = show) {
    const button = byId(id);
    button.hidden = !show;
    button.disabled = !allow;
  }

  function format(value, precision = 0) {
    return Number.isFinite(value) ? value.toFixed(precision) : "—";
  }

  function formatClock(date) {
    return String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
  }

  function renderLink(id, link, field, now) {
    const connected = link.state === "Connected";
    const connecting = link.state === "Connecting" || (!connected && Boolean(link.attempt));
    const state = link.reading(field, now).status;
    const healthy = connected && state === "fresh";
    const label = id === "trainer" ? "Trainer" : "Heart Rate";
    const status = healthy ? "Connected" : connecting ? "Connecting" :
      connected ? state === "stale" ? "Stale telemetry" : "Waiting for a valid measurement" :
        link.connectionFailed ? "Connection failed" : "Disconnected";
    const icon = byId(id + "-icon");
    const tone = healthy ? "good" : connecting || connected ? "wait" : "bad";
    if (icon.dataset.tone !== tone) icon.dataset.tone = tone;
    if (icon.title !== status) icon.title = status;
    write(id + "-icon", healthy ? "✓" : connecting ? "◷" : connected ? "!" : "×");
    write(id + "-state", label + ": " + status);
    const action = (connected ? "Disconnect " : "Choose ") + label;
    byId(id).setAttribute("aria-label", action);
    byId(id).title = action + " · " + status;
    const available = supported && !connecting && app.endedAt === null && !confirmation && !starting && !isTransition();
    enabled(id, true, available);
    enabled(id + "-reconnect", !connected && Boolean(link.selected) && app.endedAt === null, available);
  }

  function isTransition() {
    return [STATE.STARTING, STATE.RESUMING, STATE.ENDING].includes(workout.state);
  }

  function targetFor(button) {
    if (button.dataset.watts) return Number(button.dataset.watts);
    const base = workout.state === STATE.READY ? workout.initialTarget : app.target;
    return base === null ? null : base + Number(button.dataset.delta);
  }

  function canTarget(watts) {
    return !confirmation && !starting && watts !== null && watts >= MIN_W && watts <= MAX_W &&
      (workout.state === STATE.READY || workout.canAdjust);
  }

  function renderDiagnostics() {
    write("warning", app.warning);
    byId("warning").hidden = !app.warning;
    write("control-state", "FTMS · " + app.control + " · " + app.result);
    for (const [id, link] of [["trainer", app.trainer], ["heart", app.heart]]) {
      const stats = link.statistics;
      write(id + "-quality", link.kind + " · " + stats.decoded + "/" + stats.received +
        " decoded · max gap " + format(link.intervals.maxMs) + " ms");
    }
    write("recording", duration(app.elapsed()) + " diagnostic time · " + app.sampleCount + " samples · " +
      app.missedSampleSlots + " missed · " + app.samples.dropped + " omitted");
    write("storage-quality", recording ? recording.stats.checkpoints + " checkpoints · " +
      recording.stats.failures + " storage failures · " + recording.samples.length + " pending samples" : "");
    const event = app.recentEvents[app.recentEvents.length - 1];
    if (event === latestEvent) return;
    latestEvent = event;
    const list = byId("events");
    list.textContent = "";
    for (const entry of app.recentEvents.slice().reverse()) {
      const row = document.createElement("li");
      row.textContent = entry.at.slice(11, 19) + " UTC · " + entry.source + " · " + entry.message;
      list.appendChild(row);
    }
  }

  function render() {
    if (rendering) return;
    rendering = true;
    const begin = app.clock();
    try {
      if (confirmation && !confirmation.valid()) closeConfirmation();
      const state = workout.state;
      const stats = workout.summary(begin);
      renderLink("trainer", app.trainer, "power", begin);
      renderLink("heart", app.heart, "bpm", begin);
      for (const field of ["power", "cadence", "speed", "bpm"]) {
        const link = field === "bpm" ? app.heart : app.trainer;
        const reading = link.reading(field, begin);
        byId(field).dataset.stale = String(reading.status === "stale");
        write(field, reading.status === "stale" ? "Stale" : format(reading.value, field === "speed" ? 1 : 0));
      }
      write("target", format(app.target));
      write("max-bpm", format(stats.measurements.bpm.max));
      write("avg-cadence", format(stats.measurements.cadence.average));
      write("avg-speed", format(stats.measurements.speed.average, 1));
      write("distance", format(stats.estimatedDistanceKm, 2));
      write("calories", stats.measurements.power.validMs ? format(stats.estimatedKcal) : "—");
      write("elapsed", duration(stats.activeMs));
      write("current-time", formatClock(new Date()));
      write("state", state);
      const ready = state === STATE.READY;
      const running = state === STATE.RUNNING;
      const paused = state === STATE.PAUSED;
      const ended = state === STATE.ENDED;
      const available = !confirmation;
      enabled("start", ready, available && mayStart() && workout.readyToRun());
      enabled("temporary-session", ready && temporaryAvailable, ready && temporaryAvailable &&
        !starting && !local.busy && !local.active);
      local.controls(local.callbacks.editable() && available);
      const saved = recording && recording.saved;
      const fallback = recording && !recording.store && exported;
      const retry = Boolean(ended && recording && recording.error);
      for (const id of ["retry-save", "summary-retry-save"]) {
        enabled(id, retry, retry && !exporting && !recording.inFlight);
      }
      write("export-status", exportStatus);
      write("summary-export-status", exportStatus);
      const storageStatus = local.loading ? "Opening local storage…" :
        recording && recording.error ? "Workout storage failed. " + recording.error.message :
        ended && saved ? "Workout saved" : ended && recording && recording.inFlight ? "Saving workout…" :
        ended && recording && !recording.store && !exported ? "Export the workout before starting another." :
        local.active ? "Resolve the previous workout before starting." :
        local.error || (!local.profile ? "Choose or create a profile to start." : "");
      write("storage-status", storageStatus);
      write("summary-storage-status", storageStatus);
      enabled("pause", running, running && available && !app.pending);
      enabled("continue", paused, available && workout.readyToRun());
      enabled("end", running || paused, available && (running || paused));
      enabled("save", ended);
      enabled("new", ended, Boolean(ended && (saved || fallback) && !local.busy && !exporting));
      for (const button of targets) {
        const watts = targetFor(button);
        button.disabled = !canTarget(watts);
        button.setAttribute("aria-pressed", String(Boolean(button.dataset.watts && watts === app.target)));
      }
      const result = app.result;
      const problem = /rejected|failed|timed out|lost/i.test(result) ? result : "";
      const messages = [app.pending ? app.pending.label + " pending…" : "", problem,
        paused || ready ? workout.message : "", app.warning];
      write("status", [...new Set(messages.filter(Boolean))].join(" · ") ||
        (ready ? (supported ? "Starting target " + workout.initialTarget + " W" : "Bluetooth requires trusted HTTPS and supported Chrome.") :
          ""));
      if (!byId("diagnostics").hidden) renderDiagnostics();
      refreshUpdate();
    } finally {
      rendering = false;
      const ms = app.clock() - begin;
      renderTimes.count += 1;
      renderTimes.totalMs += ms;
      renderTimes.maxMs = Math.max(renderTimes.maxMs, ms);
    }
  }

  function openConfirmation(message, trigger, valid, action) {
    if (confirmation || !valid()) return;
    confirmation = { trigger, valid, action };
    write("confirmation-message", message);
    byId("confirmation").hidden = false;
    byId("cancel").focus();
    render();
  }

  function closeConfirmation() {
    const closed = confirmation;
    confirmation = null;
    byId("confirmation").hidden = true;
    return closed;
  }

  function dismissConfirmation(accept) {
    if (!confirmation) return;
    const closed = closeConfirmation();
    if (accept && closed.valid()) closed.action();
    render();
    if (!closed.trigger.disabled && !closed.trigger.hidden) closed.trigger.focus();
  }

  for (const [id, field] of [["trainer", "trainer"], ["heart", "heart"]]) {
    byId(id).onclick = () => {
      const link = app[field];
      if (byId(id).disabled) return;
      if (link.state === "Connected") link.disconnect();
      else link.connect();
    };
    byId(id + "-reconnect").onclick = () => {
      if (!byId(id + "-reconnect").disabled) app[field].connect(true);
    };
  }
  byId("cancel").onclick = () => dismissConfirmation(false);
  byId("confirm").onclick = () => dismissConfirmation(true);
  byId("confirmation").onkeydown = (event) => {
    if (event.key === "Escape") dismissConfirmation(false);
  };

  function confirmRun(id, state, watts, message) {
    const attempt = app.trainer.attempt;
    openConfirmation(message + " at " + watts + " W? Resistance may change.", byId(id),
      () => app.trainer.attempt === attempt && workout.state === state && workout.readyToRun() &&
        (state !== STATE.READY || mayStart()),
      () => state === STATE.READY ? startWorkout(attempt) : workout.run().then(render));
  }

  byId("start").onclick = () => confirmRun("start", STATE.READY, workout.initialTarget, "Start Session");
  byId("continue").onclick = () => confirmRun("continue", STATE.PAUSED, workout.lastTarget,
    app.control === BikeBluetooth.CONTROL.RUNNING ? "Continue recording" : "Reacquire trainer control and continue");
  byId("pause").onclick = () => { if (!byId("pause").disabled) workout.pause(); };
  byId("end").onclick = () => openConfirmation(
    "End the workout and disconnect both devices? Trainer resistance may remain applied.",
    byId("end"), () => [STATE.RUNNING, STATE.PAUSED].includes(workout.state), () => {
      workout.end();
      if (recording) recording.end();
      showSummary();
      render();
    });
  for (const button of targets) {
    button.onclick = () => {
      const watts = targetFor(button);
      if (!canTarget(watts)) return;
      if (workout.state === STATE.READY) {
        workout.initialTarget = watts;
        render();
      } else {
        workout.adjust(watts).catch((error) => {
          app.result = error.message;
          app.record("FTMS", error.message);
        });
      }
    };
  }

  function showSummary() {
    if (workout.state !== STATE.ENDED) return;
    const result = workout.summary();
    const m = result.measurements;
    const values = [
      ["Started / ended (UTC)", result.startedAt + " / " + result.endedAt],
      ["Active / total / paused", [result.activeMs, result.totalMs, result.pausedMs].map(duration).join(" / ")],
      ["Avg / max power", format(m.power.average) + " / " + format(m.power.max) + " W"],
      ["Avg / max heart rate", format(m.bpm.average) + " / " + format(m.bpm.max) + " bpm"],
      ["Avg cadence", format(m.cadence.average) + " rpm"],
      ["Avg trainer speed", format(m.speed.average, 1) + " km/h"],
      ["Estimated distance", format(result.estimatedDistanceKm, 2) + " km"],
      ["Work / est. calories", format(result.workKj) + " kJ / " + format(result.estimatedKcal) + " kcal"],
      ["Coverage power / HR / cadence / speed", [m.power, m.bpm, m.cadence, m.speed]
        .map((metric) => format(result.activeMs ? 100 * metric.validMs / result.activeMs : null) + "%").join(" / ")],
      ["Trainer / HR interruptions", result.trainerInterruptions + " / " + result.heartInterruptions],
      ["Max trainer / HR gap", format(result.trainerMaximumGapMs) + " / " + format(result.heartMaximumGapMs) + " ms"],
    ];
    const list = byId("summary-values");
    list.textContent = "";
    for (const [label, value] of values) {
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = label;
      dd.textContent = value;
      list.appendChild(dt);
      list.appendChild(dd);
    }
    byId("summary").hidden = false;
    byId("summary-close").focus();
  }

  async function exportFile() {
    if (exporting) return;
    exporting = true;
    exportStatus = "";
    render();
    try {
      if (recording && workout.startedAt) {
        const data = await recording.exportData();
        BikeLocal.download("bike-tracker-m5.6.1-diagnostics.json", { ...data.diagnostics,
          samples: data.samples, storage: data.storage, savedWorkout: data.workout });
        if (data.storage.missingCommittedTelemetry) {
          exportStatus = "Export contains only pending samples. Previously stored telemetry could not be read.";
        } else if (workout.state === STATE.ENDED) {
          exported = true;
        }
      } else {
        BikeLocal.download("bike-tracker-m5.6.1-diagnostics.json", diagnosticSnapshot(true));
      }
    } catch (error) {
      exportStatus = "Export failed. " + error.message;
    } finally {
      exporting = false;
      render();
    }
  }

  byId("diagnostics").hidden = true;
  byId("diagnostics-open").onclick = () => {
    if (confirmation) return;
    byId("diagnostics").hidden = false;
    byId("diagnostics-close").focus();
    renderDiagnostics();
  };
  byId("diagnostics-close").onclick = () => { byId("diagnostics").hidden = true; };
  byId("summary-close").onclick = () => { byId("summary").hidden = true; };
  byId("save").onclick = showSummary;
  byId("export").onclick = exportFile;
  byId("summary-export").onclick = exportFile;
  byId("temporary-session").onclick = () => {
    if (byId("temporary-session").disabled) return;
    temporaryAvailable = false;
    temporaryMode = true;
    local.error = "Temporary workout mode. Export the workout manually after ending.";
    render();
  };
  byId("retry-save").onclick = byId("summary-retry-save").onclick = () => { if (recording && recording.ended) recording.flush(); };
  byId("new").onclick = () => {
    if (!byId("new").disabled && workout.state === STATE.ENDED && !local.busy && !exporting) {
      if (!local.store) {
        // Keep temporary profiles available for the next in-memory session.
        app = new Prototype(navigator.bluetooth);
        app.onChange = render;
        app.onSample = onSample;
        latestEvent = null;
        lastFrame = -Infinity;
        workout = new Workout(app, BikeBluetooth);
        workout.onState = onWorkoutState;
        workout.initialTarget = local.profile ? local.profile.defaultTargetWatts : 80;
        recording = null;
        exported = false;
        chart.length = 0;
        exportStatus = "";
        byId("summary").hidden = true;
        render();
      } else window.location.reload();
    }
  };
  if (!supported) {
    byId("environment").hidden = false;
    write("environment", "Open Bike Tracker over trusted HTTPS in a browser with Web Bluetooth.");
  }

  if (typeof BikeAppUpdates !== "undefined" && navigator.serviceWorker) {
    refreshUpdate = BikeAppUpdates.setup(navigator.serviceWorker, {
      panel: byId("app-update"), status: byId("app-update-status"), button: byId("app-update-action"),
      canApply: () => !confirmation && !app.pending && !starting && !exporting &&
        !local.loading && !local.busy && !local.active &&
        app.trainer.state === "Disconnected" && app.heart.state === "Disconnected" &&
        !app.trainer.attempt && !app.heart.attempt &&
        (app.startedAt === null || (workout.state === STATE.ENDED && recording &&
          (recording.saved || (!recording.store && exported)))),
      reload: () => window.location.reload(),
      onVisible: (check) => document.addEventListener("visibilitychange", () => {
        if (!document.hidden) check();
      }),
    });
  }
  app.onChange = render;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && recording && workout.startedAt && !recording.ended) recording.flush("background");
  });
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted && recording && recording.store && !recording.saved && !recording.ended) {
      recording.flush("pagehide").then(() => recording.store.release(recording.identity)).catch(() => {});
    }
    if (event.persisted) {
      app.heart.disconnect();
      app.trainer.disconnect();
    }
  });
  setInterval(() => {
    app.tick();
    if (recording && workout.startedAt) recording.tick();
    const now = app.clock();
    if (now - lastFrame >= 1000) {
      lastFrame = now;
      drawChart();
      render();
    }
  }, 250);
  render();
  local.initialize().catch((error) => { local.error = error.message; render(); });
})();
