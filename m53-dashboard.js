"use strict";

(() => {
  const { Prototype, MIN_W, MAX_W, STALE_MS } = BikeBluetooth;
  const byId = (id) => document.getElementById(id);
  const supported = window.isSecureContext && navigator.bluetooth &&
    typeof navigator.bluetooth.requestDevice === "function";
  const app = new Prototype(navigator.bluetooth, { onChange: render });
  const targets = Array.from(document.querySelectorAll("[data-watts], [data-delta]"));
  let latestEvent;
  let confirmation;
  let diagnosticsExported = false;
  let refreshUpdate = () => {};

  function write(id, value) {
    const node = byId(id);
    const label = value == null ? "—" : String(value);
    if (node.textContent !== label) node.textContent = label;
  }

  function renderLink(id, link, name, now) {
    const connected = link.state === "Connected";
    const reconnect = byId(id + "-reconnect");
    const unavailable = !supported || Boolean(app.endedAt) || link.state === "Connecting" ||
      (!connected && Boolean(link.attempt));
    byId(id).disabled = unavailable;
    reconnect.hidden = connected || !link.selected || Boolean(app.endedAt);
    reconnect.disabled = unavailable;
    write(id, (connected ? "Disconnect " : link.selected ? "Choose " : "Connect ") + name);
    write(id + "-state", link.state);
    const age = link.last === null ? null : now - link.last;
    const freshness = age === null ? "No valid telemetry" :
      (age / 1000).toFixed(1) + " s since valid frame" + (age >= STALE_MS ? " · Stale" : "");
    const stats = link.statistics;
    write(id + "-quality", name + " · " + stats.received + " received · " +
      stats.decoded + " decoded · " + stats.invalid + " invalid · " + freshness);
  }

  function targetFor(button) {
    if (button.dataset.watts) return Number(button.dataset.watts);
    return app.target === null ? null : app.target + Number(button.dataset.delta);
  }

  function formatElapsed(ms) {
    const seconds = Math.floor(ms / 1000);
    return String(Math.floor(seconds / 60)).padStart(2, "0") + ":" +
      String(seconds % 60).padStart(2, "0");
  }

  function render() {
    refreshUpdate();
    if (confirmation && !confirmation.valid()) closeConfirmation();
    const now = app.clock();
    renderLink("trainer", app.trainer, "Trainer", now);
    renderLink("heart", app.heart, "HR Monitor", now);
    for (const field of ["power", "cadence", "speed", "bpm"]) {
      const link = field === "bpm" ? app.heart : app.trainer;
      const reading = link.reading(field, now);
      write(field, reading.status === "fresh" ?
        reading.value.toFixed(field === "speed" ? 1 : 0) : reading.status === "stale" ? "Stale" : "—");
    }
    write("target", app.target === null ? null : app.target + " W");
    write("ownership", "· " + app.control);
    write("result", app.result);
    byId("warning").hidden = !app.warning;
    write("warning", app.warning);
    write("elapsed", formatElapsed(app.elapsed(now)));
    write("workout-elapsed", formatElapsed(app.workoutElapsed(now)));
    write("recording", app.samples.entries.length + " samples" +
      (app.samples.dropped ? " · Storage limit reached, " + app.samples.dropped + " samples omitted" : ""));

    byId("request").disabled = Boolean(confirmation) || !app.canRequest();
    byId("start").disabled = Boolean(confirmation) || !app.canStart();
    byId("end").disabled = Boolean(confirmation) || app.startedAt === null || app.endedAt !== null;
    for (const button of targets) {
      const watts = targetFor(button);
      button.disabled = Boolean(confirmation) || !app.canSetTarget() || watts === null || watts < MIN_W || watts > MAX_W;
    }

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

  for (const [id, link] of [["trainer", app.trainer], ["heart", app.heart]]) {
    byId(id).onclick = () => {
      if (link.state === "Connected") link.disconnect();
      else link.connect();
    };
    byId(id + "-reconnect").onclick = () => link.connect(true);
  }

  function runCommand(command) {
    command().catch((error) => {
      app.result = error.message;
      app.record("FTMS", error.message);
    });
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
    if (!closed.trigger.disabled) closed.trigger.focus();
  }

  byId("cancel").onclick = () => dismissConfirmation(false);
  byId("confirm").onclick = () => dismissConfirmation(true);
  byId("confirmation").onkeydown = (event) => {
    if (event.key === "Escape") dismissConfirmation(false);
  };

  byId("request").onclick = () => {
    if (!confirmation && app.canRequest()) runCommand(() => app.requestControl());
  };
  byId("start").onclick = () => {
    const target = app.target;
    const attempt = app.trainer.attempt;
    const action = app.trainerReconnected ? "Resume ERG after reconnecting" : "Start / Resume";
    openConfirmation(action + " at " + target + " W? Resistance may change.", byId("start"),
      () => app.canStart() && app.target === target && app.trainer.attempt === attempt,
      () => runCommand(() => app.start()));
  };
  for (const button of targets) {
    button.onclick = () => {
      const watts = targetFor(button);
      if (!confirmation && app.canSetTarget() && watts !== null && watts >= MIN_W && watts <= MAX_W) {
        runCommand(() => app.setTarget(watts));
      }
    };
  }
  byId("end").onclick = () => openConfirmation(
    "End recording and disconnect both devices? Resistance may remain applied. " +
    "Use the trainer’s manual end procedure or accessible power switch.",
    byId("end"), () => app.startedAt !== null && app.endedAt === null, () => app.end());

  byId("export").onclick = () => {
    const blob = new Blob([JSON.stringify(app.diagnostics())], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "bike-tracker-m5.3-diagnostics.json";
    document.body.appendChild(link);
    link.click();
    if (app.endedAt !== null) diagnosticsExported = true;
    refreshUpdate();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (typeof BikeAppUpdates !== "undefined" && navigator.serviceWorker) {
    refreshUpdate = BikeAppUpdates.setup(navigator.serviceWorker, {
      panel: byId("app-update"),
      status: byId("app-update-status"),
      button: byId("app-update-action"),
      canApply: () => !confirmation && !app.pending &&
        app.trainer.state === "Disconnected" && app.heart.state === "Disconnected" &&
        !app.trainer.attempt && !app.heart.attempt &&
        (app.startedAt === null || (app.endedAt !== null && diagnosticsExported)),
      reload: () => window.location.reload(),
      onVisible: (check) => document.addEventListener("visibilitychange", () => {
        if (!document.hidden) check();
      }),
    });
  }

  if (!supported) {
    byId("environment").hidden = false;
    write("environment", window.isSecureContext ?
      "Web Bluetooth is unavailable in this browser." : "Open this page over trusted HTTPS to use Bluetooth.");
  }
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) {
      app.heart.disconnect();
      app.trainer.disconnect();
    }
  });
  setInterval(() => {
    app.tick();
    render();
  }, 250);
  render();
})();
