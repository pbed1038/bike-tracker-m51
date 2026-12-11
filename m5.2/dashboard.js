"use strict";

(() => {
  const { Prototype, MIN_W, MAX_W, STALE_MS } = BikeBluetooth;
  const byId = (id) => document.getElementById(id);
  const supported = window.isSecureContext && navigator.bluetooth &&
    typeof navigator.bluetooth.requestDevice === "function";
  const app = new Prototype(navigator.bluetooth, { onChange: render });
  const targets = Array.from(document.querySelectorAll("[data-watts], [data-delta]"));
  let latestEvent;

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

  function render() {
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
    const seconds = Math.floor(app.elapsed(now) / 1000);
    write("elapsed", String(Math.floor(seconds / 60)).padStart(2, "0") + ":" +
      String(seconds % 60).padStart(2, "0"));
    write("recording", app.samples.entries.length + " samples" +
      (app.samples.dropped ? " · Storage limit reached, " + app.samples.dropped + " samples omitted" : ""));

    byId("request").disabled = !app.canRequest();
    byId("start").disabled = !app.canStart();
    byId("end").disabled = app.startedAt === null || app.endedAt !== null;
    for (const button of targets) {
      const watts = targetFor(button);
      button.disabled = !app.canSetTarget() || watts === null || watts < MIN_W || watts > MAX_W;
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

  function confirmCommand(message, command) {
    if (window.confirm(message)) {
      command().catch((error) => {
        app.result = error.message;
        app.record("FTMS", error.message);
      });
    }
  }

  byId("request").onclick = () => confirmCommand(
    "Request FTMS control of the Van Rysel HT RCR on firmware v0.107? Keep the power switch accessible.",
    () => app.requestControl());
  byId("start").onclick = () => confirmCommand(
    "Send Start/Resume at the confirmed " + app.target + " W target? Resistance may change.",
    () => app.start());
  for (const button of targets) {
    button.onclick = () => {
      const watts = targetFor(button);
      const note = watts === MIN_W ? " The minimum target does not release resistance." : "";
      confirmCommand("Send " + watts + " W to the trainer? Resistance may change." + note,
        () => app.setTarget(watts));
    };
  }
  byId("end").onclick = () => {
    if (window.confirm("End recording and disconnect both devices? Resistance may remain applied. " +
      "Use the trainer’s manual end procedure or accessible power switch. You can export after ending.")) app.end();
  };

  byId("export").onclick = () => {
    const blob = new Blob([JSON.stringify(app.diagnostics())], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "bike-tracker-m5.2-diagnostics.json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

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
