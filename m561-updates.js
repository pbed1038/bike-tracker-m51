"use strict";

const BikeAppUpdates = (() => {
  function setup(workers, { panel, status, button, canApply, reload, onVisible }) {
    let registration;
    let applying = false;
    let activated = false;
    let controller = workers.controller;
    let watched;
    let failed = false;
    let lastView;

    function render() {
      const waiting = registration && registration.waiting;
      const available = activated || Boolean(waiting);
      const safe = available && canApply();
      const view = [available, safe, activated, applying, failed].join(":");
      if (view === lastView) return;
      lastView = view;
      panel.hidden = !available && !failed;
      button.hidden = !available;
      button.disabled = !safe || applying;
      button.textContent = activated ? "Reload to update" : "Apply update";
      status.textContent = failed ? "Offline caching is unavailable. You can continue online." :
        applying ? "Preparing update…" : !safe ?
          "Update available. Finish saving the workout or resolve recovery before updating." :
          "Bike Tracker update available.";
    }

    button.onclick = () => {
      if (!canApply() || applying) return;
      if (activated) {
        reload();
      } else if (registration && registration.waiting) {
        applying = true;
        registration.waiting.postMessage("activate-bike-tracker-update");
        render();
      }
    };

    workers.addEventListener("controllerchange", () => {
      if (workers.controller && (controller || applying)) activated = true;
      controller = workers.controller;
      applying = false;
      render();
    });

    function observeInstallation() {
      const worker = registration.installing;
      if (worker && worker !== watched) {
        watched = worker;
        worker.addEventListener("statechange", () => {
          if (worker.state === "redundant" && !workers.controller && !registration.active) failed = true;
          render();
        });
      }
      render();
    }

    Promise.resolve().then(() => workers.register("./service-worker.js", {
      scope: "./", updateViaCache: "none",
    })).then((registered) => {
      registration = registered;
      registration.addEventListener("updatefound", observeInstallation);
      observeInstallation();
      onVisible(() => registration.update().catch(() => {}));
    }).catch(() => {
      failed = !workers.controller;
      render();
    });
    return render;
  }

  return { setup };
})();

if (typeof module !== "undefined" && module.exports) module.exports = BikeAppUpdates;
