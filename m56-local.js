"use strict";

const BikeLocal = (() => {
  const { duration } = BikeWorkout;
  const byId = (id) => document.getElementById(id);
  const number = (value, decimals = 0) => Number.isFinite(value) ? value.toFixed(decimals) : "—";

  function element(tag, label, parent) {
    const node = document.createElement(tag);
    if (label !== null) node.textContent = label;
    if (parent) parent.appendChild(node);
    return node;
  }

  function button(label, parent, action) {
    const node = element("button", label, parent);
    node.type = "button";
    node.onclick = action;
    return node;
  }

  function download(name, data) {
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function parseFile(file) {
    return new Promise((resolve, reject) => {
      if (!file) return reject(new Error("Choose a JSON file."));
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read the selected file."));
      reader.onload = () => {
        try { resolve(JSON.parse(reader.result)); }
        catch (_) { reject(new Error("The selected file is not valid JSON.")); }
      };
      reader.readAsText(file);
    });
  }

  function showDetails(parent, record) {
    const summary = record.summary;
    const values = element("dl", null, parent);
    const add = (label, value) => {
      element("dt", label, values);
      element("dd", value, values);
    };
    add("Status", record.status);
    add("Started", new Date(record.startedAt).toLocaleString());
    add("Ended", record.endedAt ? new Date(record.endedAt).toLocaleString() : "—");
    add("Active / total / paused", [summary.activeMs, summary.totalMs, summary.pausedMs].map(duration).join(" / "));
    for (const [field, label, unit] of [["power", "Power", "W"], ["bpm", "Heart rate", "bpm"],
      ["cadence", "Cadence", "rpm"], ["speed", "Trainer speed", "km/h"]]) {
      const reading = summary.measurements[field];
      add(label + " · avg / max", number(reading.average, 1) + " / " + number(reading.max, 1) + " " + unit);
      add(label + " · coverage", duration(reading.validMs) + " valid / " + duration(reading.excludedMs) + " excluded");
    }
    add("Estimated distance", number(summary.estimatedDistanceKm, 2) + " km");
    add("Mechanical work", number(summary.workKj, 1) + " kJ");
    add("Estimated calories", number(summary.estimatedKcal, 1) + " kcal · " + number(summary.grossEfficiency * 100) + "% efficiency");
    add("Trainer / HR interruptions", summary.trainerInterruptions + " / " + summary.heartInterruptions);
    add("Longest trainer / HR gap", number(summary.trainerMaximumGapMs) + " / " + number(summary.heartMaximumGapMs) + " ms");
    add("Continue attempts / time", summary.resumeAttempts + " / " + duration(summary.resumeAttemptMs));
    add("Recorded with", record.appVersion);
  }

  class Local {
    constructor(callbacks) {
      this.callbacks = callbacks;
      this.profiles = [];
      this.profile = null;
      this.loading = true;
      this.busy = false;
      this.active = null;
      this.store = null;
      this.owner = BikeStorage.uuid();
      this.select = byId("profile-select");
      this.overlay = byId("local-panel");
      this.content = byId("local-content");
      this.notice = byId("local-message");
      this.select.onchange = () => this.perform(() => this.selectProfile(this.select.value));
      byId("manage-profiles").onclick = () => this.manage();
      byId("history-open").onclick = () => this.perform(() => this.history());
      byId("recovery-open").onclick = () => this.perform(() => this.recovery());
      byId("local-close").onclick = () => { if (!this.busy) this.overlay.hidden = true; };
      this.overlay.onkeydown = (event) => {
        if (event.key === "Escape" && !this.busy) this.overlay.hidden = true;
      };
    }

    async initialize() {
      try {
        this.store = await BikeStorage.open(window.indexedDB, window.IDBKeyRange);
        await this.refreshProfiles();
        this.active = await this.store.active();
      } catch (error) {
        this.store = null;
        this.error = "Local storage unavailable. Workouts require manual JSON export. " + error.message;
      } finally {
        this.loading = false;
      }
      if (this.active) await this.recovery();
      else if (!this.profile) this.manage();
      this.callbacks.render();
    }

    async refreshProfiles() {
      const { profiles, selected } = await this.store.profiles();
      this.profiles = profiles;
      this.setSelection(profiles.find((item) => item.id === selected && item.status === "active") || null);
    }

    setSelection(profile) {
      const changed = !this.profile || !profile || profile.id !== this.profile.id ||
        profile.defaultTargetWatts !== this.profile.defaultTargetWatts;
      this.profile = profile;
      this.select.textContent = "";
      this.addOption(this.select, "", "Select profile");
      for (const item of this.profiles.filter((entry) => entry.status === "active")) {
        this.addOption(this.select, item.id, item.displayName);
      }
      this.select.value = profile ? profile.id : "";
      if (changed) this.callbacks.profile(profile);
    }

    addOption(select, value, label) {
      element("option", label, select).value = value;
    }

    async selectProfile(id) {
      if (!id || !this.callbacks.editable() || this.active) {
        this.select.value = this.profile ? this.profile.id : "";
        return;
      }
      if (this.store) {
        try {
          await this.store.setProfile(id, "select");
          await this.refreshProfiles();
        } finally {
          this.select.value = this.profile ? this.profile.id : "";
        }
      } else {
        this.setSelection(this.profiles.find((profile) => profile.id === id));
      }
    }

    controls(editable) {
      this.select.disabled = this.loading || this.busy || !editable || Boolean(this.active);
      byId("manage-profiles").disabled = this.loading || this.busy || !editable || Boolean(this.active);
      byId("history-open").disabled = this.busy || !editable || Boolean(this.active) || !this.store;
      byId("recovery-open").hidden = !this.active;
      byId("recovery-open").disabled = this.busy;
    }

    screen(title) {
      byId("local-title").textContent = title;
      this.content.textContent = "";
      this.notice.textContent = "";
      this.overlay.hidden = false;
      byId("local-close").focus();
      return this.content;
    }

    async perform(action) {
      if (this.busy) return;
      this.busy = true;
      this.notice.textContent = "";
      this.callbacks.render();
      try {
        await action();
      } catch (error) {
        this.notice.textContent = error.message || String(error);
        if (this.overlay.hidden) {
          this.error = this.notice.textContent;
        }
      } finally {
        this.busy = false;
        this.callbacks.render();
      }
    }

    manage() {
      const content = this.screen("Manage Profiles");
      if (this.error) element("p", this.error, content);
      const actions = element("div", null, content);
      actions.className = "local-actions";
      button("Create profile", actions, () => this.profileForm());
      if (this.store) {
        button("Export backup", actions, () => this.perform(async () => {
          const backup = await this.store.backup();
          download("bike-tracker-backup-" + backup.createdAt.slice(0, 10) + ".json", backup);
          this.notice.textContent = "Backup exported. Store it securely outside this browser.";
        }));
        button("Restore backup", actions, () => this.importForm(false));
        button("Import diagnostics", actions, () => this.importForm(true));
      }
      element("p", "Profiles and workouts stay in this browser. Anyone with access to it can open them. Export backups to protect against browser data loss.", content);
      for (const profile of this.profiles) {
        const row = element("div", null, content);
        row.className = "local-actions";
        element("strong", profile.displayName + (profile.status === "archived" ? " · archived" : ""), row);
        button("Edit", row, () => this.profileForm(profile));
        if (profile.status === "active") {
          button("Select", row, () => this.perform(async () => {
            await this.selectProfile(profile.id);
            this.overlay.hidden = true;
          }));
        }
        if (this.store) {
          const archived = profile.status === "archived";
          button(archived ? "Restore profile" : "Archive", row, () => this.perform(async () => {
            if (!this.callbacks.editable()) throw new Error("Wait until the workout is saved.");
            await this.store.setProfile(profile.id, archived ? "restore" : "archive");
            await this.refreshProfiles();
            this.manage();
          }));
        }
      }
      if (!this.profiles.length) this.profileForm();
    }

    profileForm(profile) {
      const content = this.screen(profile ? "Edit profile" : "Create profile");
      const form = element("form", null, content);
      const input = (label, type, value) => {
        const node = element("input", null, element("label", label + " ", form));
        node.type = type;
        node.value = value;
        return node;
      };
      const name = input("Display name", "text", profile ? profile.displayName : "");
      name.required = true;
      name.maxLength = 40;
      const target = input("Initial target (W)", "number", profile ? profile.defaultTargetWatts : 80);
      target.required = true;
      target.min = 60;
      target.max = 150;
      target.step = 1;
      const color = input("Color (optional, e.g. #36a994)", "text", profile && profile.color || "");
      const save = element("button", "Save profile", form);
      save.type = "submit";
      button("Back to profiles", form, () => {
        if (this.profiles.length) this.manage();
        else this.overlay.hidden = true;
      });
      form.onsubmit = (event) => {
        event.preventDefault();
        this.perform(async () => {
          if (!this.callbacks.editable() || this.active) throw new Error("Resolve the workout before editing profiles.");
          const changes = { displayName: name.value, defaultTargetWatts: Number(target.value), color: color.value.trim() };
          let entry;
          if (this.store) {
            entry = await this.store.updateProfile(profile && profile.id, changes);
            if (!this.profile && entry.status === "active") await this.store.setProfile(entry.id, "select");
            await this.refreshProfiles();
          } else {
            const now = new Date().toISOString();
            entry = BikeStorage.profileRecord(profile || { id: BikeStorage.uuid(), status: "active",
              createdAt: now, lastAcknowledgedTargetWatts: null }, changes, now);
            if (this.profiles.some((item) => item.nameKey === entry.nameKey && item.id !== entry.id)) {
              throw new Error("A profile already uses this name.");
            }
            this.profiles = this.profiles.filter((item) => item.id !== entry.id).concat(entry);
            this.setSelection(!this.profile || this.profile.id === entry.id ? entry : this.profile);
          }
          if (!profile && this.profile && this.profile.id === entry.id) this.overlay.hidden = true;
          else this.manage();
        });
      };
      name.focus();
    }

    async history(profileId = this.profile && this.profile.id) {
      const content = this.screen("Workout History");
      const filter = element("select", null, element("label", "Profile ", content));
      this.addOption(filter, "", "Choose profile");
      for (const profile of this.profiles) {
        this.addOption(filter, profile.id, profile.displayName + (profile.status === "archived" ? " · archived" : ""));
      }
      filter.value = profileId || "";
      filter.onchange = () => this.perform(() => this.history(filter.value));
      if (!profileId) return;
      const totals = await this.store.overview(profileId);
      element("p", totals.count + " workouts · " + duration(totals.activeMs) + " active · " +
        number(totals.workKj, 1) + " kJ · " + number(totals.estimatedDistanceKm, 2) + " km", content);
      if (!totals.count) element("p", "No workouts saved for this profile.", content);
      const list = element("ul", null, content);
      const more = button("Load more", content, () => this.perform(load));
      let before = null;
      const local = this;
      async function load() {
        const page = await local.store.history(profileId, before);
        for (const record of page.records) {
          const summary = record.summary;
          const bpm = summary.measurements.bpm.average;
          button(new Date(record.startedAt).toLocaleString() + " · " + duration(summary.activeMs) + " · " +
            number(summary.measurements.power.average) + " W · " + (bpm === null ? "" : number(bpm) + " bpm · ") +
            number(summary.workKj, 1) + " kJ · " + record.status, element("li", null, list),
          () => local.perform(() => local.workoutDetail(record.id, profileId)));
        }
        before = page.next;
        more.hidden = !before;
      }
      await load();
    }

    async workoutDetail(id, profileId) {
      const detail = await this.store.detail(id, false);
      if (!detail.workout) throw new Error("Workout is unavailable.");
      const content = this.screen("Saved Workout");
      button("Back to history", content, () => this.perform(() => this.history(profileId)));
      showDetails(content, detail.workout);
      const actions = element("div", null, content);
      actions.className = "local-actions";
      button("Export workout JSON", actions, () => this.perform(async () => {
        const full = await this.store.detail(id);
        if (!full.workout) throw new Error("Workout is unavailable.");
        download("bike-tracker-workout-" + id + ".json", { formatVersion: 1, ...full });
      }));
      if (detail.diagnostics) button("Export diagnostics", actions, () => this.perform(async () => {
        const full = await this.store.detail(id);
        if (!full.workout) throw new Error("Workout is unavailable.");
        const samples = [];
        for (const chunk of full.chunks) for (const sample of chunk.samples) samples.push(sample);
        download("bike-tracker-diagnostics-" + id + ".json", { ...full.diagnostics, samples, workoutId: id });
      }));
      button("Delete workout", actions, () => this.confirm("Delete this workout and its recorded data?",
        async () => { await this.store.deleteWorkout(id); await this.history(profileId); },
        () => this.perform(() => this.workoutDetail(id, profileId))));
    }

    confirm(question, action, cancel) {
      const content = this.screen(question);
      button("Cancel", content, cancel).focus();
      button("Confirm", content, () => this.perform(action));
    }

    async recovery() {
      this.active = await this.store.active();
      if (!this.active) {
        await this.refreshProfiles();
        if (this.profile) this.overlay.hidden = true;
        else this.manage();
        return;
      }
      const active = this.active;
      const content = this.screen("Workout Recovery");
      const profile = this.profiles.find((item) => item.id === active.profileId);
      element("p", profile ? profile.displayName : "Profile unavailable", content);
      if (active.record) {
        element("p", "Last checkpoint " + new Date(active.checkpointAt).toLocaleString() +
          ". Measurements after that checkpoint may be missing.", content);
        showDetails(content, { ...active.record, status: active.record.status === "completed" ? "completed" : "interrupted" });
        button("Export recovered data", content, () => this.perform(async () => {
          const { diagnostics, chunks } = await this.store.detail(active.id);
          download("bike-tracker-recovered-" + active.id + ".json", { formatVersion: 1,
            workout: { ...active.record, status: active.record.status === "completed" ? "completed" : "interrupted" },
            chunks: chunks.filter((chunk) => chunk.sequence < active.sequence), diagnostics, checkpointAt: active.checkpointAt });
        }));
      } else element("p", "The start at " + new Date(active.reservedAt).toLocaleString() +
        " did not reach a recorded checkpoint.", content);
      const leased = active.leaseUntil > Date.now();
      if (leased) element("p", "This workout may be open in another tab. Close that tab or wait for its storage lease to expire, then refresh.", content);
      button("Refresh recovery", content, () => this.perform(() => this.recovery()));
      if (!leased) {
        if (active.record) button("Save as interrupted workout", content, () => this.perform(async () => {
          await this.store.resolve(active, true);
          await this.recovery();
        }));
        button("Discard", content, () => this.confirm("Discard this recovery checkpoint and its telemetry?",
          async () => { await this.store.resolve(active, false); await this.recovery(); },
          () => this.perform(() => this.recovery())));
      }
    }

    importForm(legacy) {
      const content = this.screen(legacy ? "Import Earlier Diagnostics" : "Restore Backup");
      const file = element("input", null, content);
      file.type = "file";
      file.accept = ".json,application/json";
      const destination = legacy ? element("select", null, element("label", "Destination profile ", content)) : null;
      if (destination) {
        this.addOption(destination, "", "Choose profile");
        for (const profile of this.profiles) this.addOption(destination, profile.id, profile.displayName);
      }
      button("Back to profiles", content, () => this.manage());
      button("Preview import", content, () => this.perform(async () => {
        const profileId = destination && destination.value;
        const data = await parseFile(file.files[0]);
        const records = legacy ? await BikeStorage.legacy(data, profileId) : BikeStorage.validateBackup(data);
        const plan = await this.store.merge(records, false, profileId);
        const preview = this.screen("Import Preview");
        element("p", records.profiles.length + " profiles · " + records.workouts.length + " workouts · " +
          plan.additions + " new records · " + plan.identical + " already present · " +
          plan.keptSettings + " existing preferences kept", preview);
        if (legacy) element("p", "Workout status: " + records.workouts[0].status, preview);
        button("Back", preview, () => this.importForm(legacy));
        if (plan.conflicts.length) {
          element("p", "Import paused. Use a backup with matching identifiers or restore into a separate browser installation.", preview);
          for (const conflict of plan.conflicts) element("p", conflict, preview);
          return;
        }
        button("Merge into this browser", preview, () => this.perform(async () => {
          const result = await this.store.merge(records, true, profileId);
          if (result.conflicts.length) throw new Error("Data changed since preview: " + result.conflicts.join(", "));
          await this.refreshProfiles();
          this.manage();
          this.notice.textContent = "Import complete. " + result.additions + " new records.";
        }));
      }));
    }
  }

  return { Local, download };
})();
