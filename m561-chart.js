"use strict";

const BikeChart = (() => {
  const LIMIT = 600;
  const SERIES = [
    ["power", "#6db9ff", 400, "Power · W"],
    ["target", "#d0d9d8", 400, "Target · W"],
    ["heart", "#ff8aa5", 220, "Heart rate · bpm"],
  ];

  function reading(metric, positive = false) {
    return metric && metric.status === "fresh" && Number.isFinite(metric.value) &&
      (positive ? metric.value > 0 : metric.value >= 0) ? metric.value : null;
  }

  function point(sample, start) {
    return {
      t: Number.isFinite(sample.workoutElapsedMs) ? sample.workoutElapsedMs : Date.parse(sample.at) - start,
      power: reading(sample.trainer.measurements.power),
      target: sample.trainer.state === "Connected" && Number.isFinite(sample.acknowledgedTargetWatts) ?
        sample.acknowledgedTargetWatts : null,
      heart: reading(sample.heart.measurements.bpm, true),
      paused: sample.workoutState !== "Running",
    };
  }

  function historical(chunks, start) {
    const length = chunks.reduce((sum, chunk) => sum + chunk.samples.length, 0);
    const stride = Math.max(1, Math.ceil(length / LIMIT));
    const points = [];
    let bucket = null;
    let count = 0;
    let previousTime = null;
    for (const chunk of chunks) for (const sample of chunk.samples) {
      const current = point(sample, Date.parse(start));
      if (!Number.isFinite(current.t) || current.t < 0) continue;
      current.gap = (previousTime !== null && current.t - previousTime > 2500) || Boolean(bucket && bucket.gap);
      previousTime = current.t;
      if (bucket) {
        for (const [field] of SERIES) if (bucket[field] === null) current[field] = null;
        current.paused = current.paused || bucket.paused;
      }
      current.bucketed = stride > 1;
      bucket = current;
      if (++count % stride === 0) {
        points.push(bucket);
        bucket = null;
      }
    }
    if (bucket) points.push(bucket);
    return points;
  }

  function draw(canvas, points, pixelRatio = globalThis.devicePixelRatio || 1) {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!(width >= 100 && height >= 55)) return;
    const density = Math.min(2, pixelRatio);
    const w = Math.round(width * density);
    const h = Math.round(height * density);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(w / width, 0, 0, h / height, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const left = 32, right = width - 32, top = 19, bottom = height - 19;
    const first = points.length ? points[0].t : 0;
    const last = points.length ? Math.max(first + 1000, points[points.length - 1].t) : 60000;
    const x = (t) => left + (t - first) / (last - first) * (right - left);
    const label = (ms) => Math.floor(ms / 60000) + ":" + String(Math.floor(ms / 1000) % 60).padStart(2, "0");
    ctx.font = "11px sans-serif";
    ctx.fillStyle = "#b5c7c5";
    ctx.fillText(label(first), left, height - 4);
    ctx.textAlign = "right";
    ctx.fillText(label(last), right, height - 4);
    ctx.textAlign = "left";
    if (!points.length) {
      ctx.fillText("Waiting for workout telemetry", left + 8, (top + bottom) / 2);
    }
    ctx.fillStyle = "#5e4d32";
    points.forEach((p, index) => {
      if (p.paused) ctx.fillRect(x(index ? points[index - 1].t : p.t), top,
        Math.max(1, x(p.t) - x(index ? points[index - 1].t : p.t)), bottom - top);
    });
    let powerMax = 150;
    let hrMax = 180;
    for (const p of points) {
      powerMax = Math.max(powerMax, Math.ceil(Math.max(p.power || 0, p.target || 0) / 50) * 50);
      hrMax = Math.max(hrMax, Math.ceil((p.heart || 0) / 20) * 20);
    }
    for (const fraction of [0, 0.5, 1]) {
      const y = bottom - (bottom - top) * fraction;
      ctx.fillStyle = "#365052";
      ctx.fillRect(left, y, right - left, 1);
      ctx.fillStyle = SERIES[0][1];
      ctx.fillText(String(powerMax * fraction), 2, y + 3);
      ctx.fillStyle = SERIES[2][1];
      ctx.fillText(String(hrMax * fraction), right + 4, y + 3);
    }
    SERIES.forEach(([field, color, , legend], index) => {
      ctx.fillStyle = color;
      ctx.fillText(legend, left + (right - left) * index / 3, 11);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.setLineDash(field === "target" ? [5, 3] : []);
      ctx.beginPath();
      const scale = field === "heart" ? hrMax : powerMax;
      const y = (value) => bottom - value / scale * (bottom - top);
      let previous = null;
      for (const p of points) {
        if (p[field] === null) { previous = null; continue; }
        if (!previous || p.gap || (!p.bucketed && p.t - previous.t > 2500)) {
          ctx.moveTo(x(p.t), y(p[field]));
          ctx.lineTo(x(p.t) + 1, y(p[field]));
        } else {
          if (field === "target") ctx.lineTo(x(p.t), y(previous[field]));
          ctx.lineTo(x(p.t), y(p[field]));
        }
        previous = p;
      }
      ctx.stroke();
    });
  }

  return { LIMIT, point, historical, draw };
})();
if (typeof module !== "undefined" && module.exports) module.exports = BikeChart;
