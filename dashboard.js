"use strict";

(() => {
  const byId = (id) => document.getElementById(id);
  const supported = window.isSecureContext && navigator.bluetooth &&
    typeof navigator.bluetooth.requestDevice === "function";
  const { Prototype, MIN_W, MAX_W, STALE_MS } = BikeBluetooth;
  const app = new Prototype(navigator.bluetooth, { onChange: render });
  const targets = Array.from(document.querySelectorAll("[data-watts], [data-delta]"));
  let latestEvent;

  function write(id, value) {
    const node = byId(id);
    const label = String(value == null ? "—" : value);
    if (node.textContent !== label) node.textContent = label;
  }

  function linkButton(id, link, name) {
    const button = byId(id);
    button.disabled = !supported || Boolean(link.connecting);
    write(id, (link.state === "Connected" ? "Disconnect " : "Connect ") + name);
    let status = link.state;
    if (link === app.heart && status === "Connected" && link.metric("bpm") === null) {
      status += link.last === null ? " · Waiting for measurement" : " · No current BPM";
    }
    write(id + "-state", status);
  }

  function targetFor(button) {
    if (button.dataset.watts) return Number(button.dataset.watts);
    return app.target === null ? null : app.target + Number(button.dataset.delta);
  }

  function render() {
    linkButton("trainer", app.trainer, "Trainer");
    linkButton("heart", app.heart, "HR Monitor");
    for (const field of ["power", "cadence", "speed"]) write(field, app.trainer.metric(field));
    write("bpm", app.heart.metric("bpm"));
    const last = app.trainer.last;
    const age = last === null ? null : app.clock() - last;
    const freshness = age === null ? "No valid telemetry" :
      (age / 1000).toFixed(1) + " s since valid telemetry" + (age >= STALE_MS ? " · Stale" : "");
    write("telemetry", "Trainer · " + app.trainer.count + " notifications · " + freshness);
    write("target", app.target === null ? "—" : app.target + " W");
    write("ownership", app.owned ? (app.started ? "· Control acquired · Start acknowledged" :
      "· Control acquired") : "· No FTMS control");
    write("result", app.result);

    const ready = app.trainer.state === "Connected" && !app.pending;
    byId("request").disabled = !ready || app.owned;
    byId("start").disabled = !ready || !app.owned || app.target === null || app.started;
    for (const button of targets) {
      const watts = targetFor(button);
      button.disabled = !ready || !app.owned || watts === null || watts < MIN_W || watts > MAX_W;
    }

    const event = app.events[app.events.length - 1];
    if (event === latestEvent) return;
    latestEvent = event;
    const list = byId("events");
    list.textContent = "";
    for (const entry of app.events.slice(-20).reverse()) {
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
      confirmCommand("Send " + watts + " W to the trainer? Resistance may change.", () => app.setTarget(watts));
    };
  }

  byId("export").onclick = () => {
    const data = { version: "M5.1", exportedAt: new Date().toISOString(), events: app.events };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "bike-tracker-m5.1-diagnostics.json";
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
  setInterval(render, 250);
  render();
})();
