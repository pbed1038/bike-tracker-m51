"use strict";

(() => {
  const { Prototype, MIN_W, MAX_W, STALE_MS } = BikeBluetooth;
  const { Workout, STATE, duration } = BikeWorkout;
  const byId = (id) => document.getElementById(id);
  const supported = window.isSecureContext && navigator.bluetooth &&
    typeof navigator.bluetooth.requestDevice === "function";
  const app = new Prototype(navigator.bluetooth);
  const workout = new Workout(app, BikeBluetooth);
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
    byId(id).setAttribute("aria-label", (connected ? "Disconnect " : "Choose ") + label);
    const available = supported && !connecting && app.endedAt === null && !confirmation && !isTransition();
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
    return !confirmation && watts !== null && watts >= MIN_W && watts <= MAX_W &&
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
      write("work", stats.measurements.power.validMs ? format(stats.workKj) : "—");
      write("calories", stats.measurements.power.validMs ? format(stats.estimatedKcal) : "—");
      write("elapsed", duration(stats.activeMs));
      write("current-time", formatClock(new Date()));
      write("state", state);
      const ready = state === STATE.READY;
      const running = state === STATE.RUNNING;
      const paused = state === STATE.PAUSED;
      const ended = state === STATE.ENDED;
      const available = !confirmation;
      enabled("start", ready, available && workout.readyToRun());
      enabled("pause", running, running && available && !app.pending);
      enabled("continue", paused, available && workout.readyToRun());
      enabled("end", running || paused, available && (running || paused));
      enabled("save", ended);
      enabled("new", ended, ended && exported);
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
          ended && !exported ? "Export the workout before starting a new session." : ""));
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

  for (const [id, link] of [["trainer", app.trainer], ["heart", app.heart]]) {
    byId(id).onclick = () => {
      if (byId(id).disabled) return;
      if (link.state === "Connected") link.disconnect();
      else link.connect();
    };
    byId(id + "-reconnect").onclick = () => {
      if (!byId(id + "-reconnect").disabled) link.connect(true);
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
      () => app.trainer.attempt === attempt && workout.state === state && workout.readyToRun(),
      () => workout.run().then(render));
  }

  byId("start").onclick = () => confirmRun("start", STATE.READY, workout.initialTarget, "Start Session");
  byId("continue").onclick = () => confirmRun("continue", STATE.PAUSED, workout.lastTarget,
    app.control === BikeBluetooth.CONTROL.RUNNING ? "Continue recording" : "Reacquire trainer control and continue");
  byId("pause").onclick = () => { if (!byId("pause").disabled) workout.pause(); };
  byId("end").onclick = () => openConfirmation(
    "End the workout and disconnect both devices? Trainer resistance may remain applied.",
    byId("end"), () => [STATE.RUNNING, STATE.PAUSED].includes(workout.state), () => {
      workout.end();
      showSummary();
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

  function exportFile() {
    const data = app.diagnostics();
    data.performance.dashboardRenderMs = { count: renderTimes.count, maxMs: renderTimes.maxMs,
      meanMs: renderTimes.count ? renderTimes.totalMs / renderTimes.count : null };
    data.performance.longTasks = observer ? longTasks : null;
    const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "bike-tracker-m5.5.1-diagnostics.json";
    document.body.appendChild(link);
    link.click();
    if (workout.state === STATE.ENDED) exported = true;
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    render();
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
  byId("new").onclick = () => { if (workout.state === STATE.ENDED && exported) window.location.reload(); };
  if (!supported) {
    byId("environment").hidden = false;
    write("environment", "Open Bike Tracker over trusted HTTPS in a browser with Web Bluetooth.");
  }

  if (typeof BikeAppUpdates !== "undefined" && navigator.serviceWorker) {
    refreshUpdate = BikeAppUpdates.setup(navigator.serviceWorker, {
      panel: byId("app-update"), status: byId("app-update-status"), button: byId("app-update-action"),
      canApply: () => !confirmation && !app.pending &&
        app.trainer.state === "Disconnected" && app.heart.state === "Disconnected" &&
        !app.trainer.attempt && !app.heart.attempt &&
        (app.startedAt === null || (workout.state === STATE.ENDED && exported)),
      reload: () => window.location.reload(),
      onVisible: (check) => document.addEventListener("visibilitychange", () => {
        if (!document.hidden) check();
      }),
    });
  }
  app.onChange = render;
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) {
      app.heart.disconnect();
      app.trainer.disconnect();
    }
  });
  setInterval(() => {
    app.tick();
    const now = app.clock();
    if (now - lastFrame >= 1000) {
      lastFrame = now;
      render();
    }
  }, 250);
  render();
})();
