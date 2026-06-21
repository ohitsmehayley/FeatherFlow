const DATA_FILE = "history.csv";
const MQTT_TOPIC = "sensor/deviceRJ";
const OFFLINE_AFTER_MS = 30000;
const FILE_POLL_MS = 5000;

const alertMessages = {
  LOW_FEED: "Feed level is critically low.",
  LOW_WATER: "Water level is critically low.",
  WIFI_DISCONNECTED: "Device has lost WiFi connectivity.",
  MQTT_DISCONNECTED: "Device has lost MQTT broker connectivity.",
  DEVICE_OFFLINE: "No MQTT message received for more than 30 seconds."
};

const metricDefinitions = [
  { key: "temperature", label: "Temperature", unit: "°C", threshold: value => value > 30 ? "warning" : "normal" },
  { key: "humidity", label: "Humidity", unit: "%", threshold: value => value > 80 ? "warning" : "normal" },
  { key: "light", label: "Light Level", unit: "", threshold: () => "normal" },
  { key: "feed_kg", label: "Feed Remaining", unit: "kg", threshold: value => value < 1 ? "critical" : "normal" },
  { key: "water_kg", label: "Water Remaining", unit: "kg", threshold: value => value < 1 ? "critical" : "normal" }
];

const chartDefinitions = [
  { key: "temperature", label: "Temperature", unit: "°C", color: "#d9533f" },
  { key: "humidity", label: "Humidity", unit: "%", color: "#2d86c9" },
  { key: "feed_kg", label: "Feed Weight", unit: "kg", color: "#8b6f27" },
  { key: "water_kg", label: "Water Weight", unit: "kg", color: "#2d6cdf" },
  { key: "light", label: "Light Level", unit: "lux", color: "#d59b25" }
];

const state = {
  coops: [],
  activeCoopId: "",
  records: [],
  alerts: [],
  currentRange: "day",
  lastMessageAt: null,
  offlineRaised: false,
  lastFileSignature: "",
  mqttConnected: false
};

const els = {
  coopList: document.getElementById("coopList"),
  coopName: document.getElementById("coopName"),
  metricsGrid: document.getElementById("metricsGrid"),
  chartsGrid: document.getElementById("chartsGrid"),
  deviceId: document.getElementById("deviceId"),
  mqttStatus: document.getElementById("mqttStatus"),
  lastMessage: document.getElementById("lastMessage"),
  lastUpdate: document.getElementById("lastUpdate"),
  systemStatus: document.getElementById("systemStatus"),
  overallStatus: document.getElementById("overallStatus"),
  deviceStatusPanel: document.getElementById("deviceStatusPanel"),
  alertDot: document.getElementById("alertDot"),
  activeAlertPanel: document.getElementById("activeAlertPanel"),
  activeAlertCount: document.getElementById("activeAlertCount"),
  alertBanner: document.getElementById("alertBanner"),
  activeAlerts: document.getElementById("activeAlerts"),
  alertHistoryTable: document.getElementById("alertHistoryTable"),
  dataLogTable: document.getElementById("dataLogTable"),
  themeToggle: document.getElementById("themeToggle"),
  simulateButton: document.getElementById("simulateButton"),
  addCoopButton: document.getElementById("addCoopButton"),
  coopDialog: document.getElementById("coopDialog"),
  coopForm: document.getElementById("coopForm"),
  cancelCoop: document.getElementById("cancelCoop"),
  mqttHint: document.getElementById("mqttHint")
};

function bootstrap() {
  const storedTheme = localStorage.getItem("coopTheme");
  if (storedTheme === "dark") document.documentElement.classList.add("dark");

  state.coops = readCoops();
  state.activeCoopId = state.coops[0].id;
  renderCoopList();
  renderMetricCards();
  renderChartCards();
  bindEvents();
  loadCsvFile();
  setInterval(loadCsvFile, FILE_POLL_MS);
  setInterval(checkOfflineStatus, 1000);
  exposeMqttHook();
}

function readCoops() {
  const fallback = [{ id: makeId(), name: "North Hen House", deviceId: "noe", topic: MQTT_TOPIC }];
  try {
    const parsed = JSON.parse(localStorage.getItem("smartCoops") || "[]");
    return parsed.length ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function saveCoops() {
  localStorage.setItem("smartCoops", JSON.stringify(state.coops));
}

function activeCoop() {
  return state.coops.find(coop => coop.id === state.activeCoopId) || state.coops[0];
}

function bindEvents() {
  document.querySelectorAll(".range-button").forEach(button => {
    button.addEventListener("click", () => {
      state.currentRange = button.dataset.range;
      document.querySelectorAll(".range-button").forEach(item => item.classList.toggle("active", item === button));
      renderCharts();
    });
  });

  els.themeToggle.addEventListener("click", () => {
    document.documentElement.classList.toggle("dark");
    localStorage.setItem("coopTheme", document.documentElement.classList.contains("dark") ? "dark" : "light");
    renderCharts();
  });

  els.simulateButton.addEventListener("click", () => {
    const latest = latestRecord() || {
      temperature: 24.5,
      humidity: 62.3,
      light: 315,
      feed_kg: 2.8,
      water_kg: 4.1
    };
    receiveMqttMessage({
      id: activeCoop().deviceId,
      temperature: jitter(latest.temperature, 0.8),
      humidity: clamp(jitter(latest.humidity, 1.4), 35, 95),
      light: Math.round(clamp(jitter(latest.light, 18), 0, 900)),
      feed_kg: Math.max(0, jitter(latest.feed_kg, -0.12)),
      water_kg: Math.max(0, jitter(latest.water_kg, -0.16)),
      alert: false,
      alert_type: "NONE"
    });
  });

  els.addCoopButton.addEventListener("click", () => els.coopDialog.showModal());
  els.cancelCoop.addEventListener("click", () => els.coopDialog.close());
  els.coopForm.addEventListener("submit", event => {
    event.preventDefault();
    const form = new FormData(els.coopForm);
    const coop = {
      id: makeId(),
      name: String(form.get("name")).trim(),
      deviceId: String(form.get("deviceId")).trim(),
      topic: String(form.get("topic")).trim()
    };
    state.coops.push(coop);
    state.activeCoopId = coop.id;
    saveCoops();
    els.coopForm.reset();
    els.coopForm.elements.topic.value = MQTT_TOPIC;
    els.coopDialog.close();
    renderAll();
  });
}

function exposeMqttHook() {
  window.receiveMqttMessage = receiveMqttMessage;
  window.smartCoopDashboard = {
    topic: MQTT_TOPIC,
    receiveMqttMessage,
    loadCsvFile
  };
}

async function loadCsvFile() {
  try {
    const response = await fetch(`${DATA_FILE}?v=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) throw new Error("CSV unavailable");
    const text = await response.text();
    const signature = `${text.length}:${text.slice(-120)}`;
    if (signature === state.lastFileSignature) return;
    state.lastFileSignature = signature;
    const records = parseCsv(text).map(csvRecordToSensorRecord).filter(Boolean);
    mergeRecords(records, "file");
    els.mqttHint.textContent = "CSV sync active";
  } catch {
    els.mqttHint.textContent = "Serve locally for CSV sync";
    renderAll();
  }
}

function receiveMqttMessage(message) {
  const record = normalizeMqttRecord(message);
  if (!record) return;
  mergeRecords([record], "mqtt");
}

function mergeRecords(incoming, source) {
  const coop = activeCoop();
  const relevant = incoming.filter(record => record.id === coop.deviceId);
  if (!relevant.length) return;

  const byKey = new Map(state.records.map(record => [recordKey(record), record]));
  relevant.forEach(record => byKey.set(recordKey(record), record));
  state.records = [...byKey.values()].sort((a, b) => a.timestamp - b.timestamp);

  if (source === "mqtt" || source === "file") {
    state.lastMessageAt = new Date();
    state.mqttConnected = true;
    state.offlineRaised = false;
  }

  relevant.forEach(record => collectRecordAlerts(record));
  renderAll();
}

function normalizeMqttRecord(message) {
  if (!message || typeof message !== "object") return null;
  return {
    timestamp: new Date(),
    id: String(message.id || ""),
    temperature: Number(message.temperature),
    humidity: Number(message.humidity),
    light: Number(message.light),
    feed_kg: Number(message.feed_kg),
    water_kg: Number(message.water_kg),
    alert: Boolean(message.alert),
    alert_type: String(message.alert_type || "NONE")
  };
}

function csvRecordToSensorRecord(row) {
  const timestamp = parseDate(row.Timestamp);
  const id = row["Device ID"];
  if (!timestamp || !id) return null;
  return {
    timestamp,
    id,
    temperature: Number(row["Temperature (C)"] ?? row["Temperature (°C)"]),
    humidity: Number(row["Humidity (%)"]),
    light: Number(row["Light Level"]),
    feed_kg: Number(row["Feed (kg)"]),
    water_kg: Number(row["Water (kg)"]),
    alert: String(row.Alert).toUpperCase() === "TRUE",
    alert_type: row["Alert Type"] || "NONE"
  };
}

function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = splitCsvLine(lines[0]);
  return lines.slice(1).map(line => {
    const cells = splitCsvLine(line);
    return Object.fromEntries(headers.map((header, index) => [header.trim(), (cells[index] || "").trim()]));
  });
}

function splitCsvLine(line) {
  const cells = [];
  let current = "";
  let inQuotes = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === "," && !inQuotes) {
      cells.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells;
}

function parseDate(value) {
  if (!value) return null;
  const normalized = value.includes("T") ? value : value.replace(" ", "T");
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

function recordKey(record) {
  return `${record.id}:${record.timestamp.toISOString()}`;
}

function collectRecordAlerts(record) {
  const thresholdAlerts = [];
  if (record.temperature > 30) thresholdAlerts.push(["HIGH_TEMPERATURE", "Temperature is above 30C.", "Warning"]);
  if (record.humidity > 80) thresholdAlerts.push(["HIGH_HUMIDITY", "Humidity is above 80%.", "Warning"]);
  if (record.feed_kg < 1) thresholdAlerts.push(["LOW_FEED", alertMessages.LOW_FEED, "Critical"]);
  if (record.water_kg < 1) thresholdAlerts.push(["LOW_WATER", alertMessages.LOW_WATER, "Critical"]);
  if (record.alert && record.alert_type !== "NONE") {
    thresholdAlerts.push([record.alert_type, alertMessages[record.alert_type] || "Device alert received.", severityFor(record.alert_type)]);
  }

  thresholdAlerts.forEach(([type, message, severity]) => addAlert({
    timestamp: record.timestamp,
    type,
    message,
    severity,
    sourceKey: `${recordKey(record)}:${type}`
  }));
}

function addAlert(alert) {
  if (state.alerts.some(item => item.sourceKey === alert.sourceKey)) return;
  state.alerts.unshift(alert);
  state.alerts = state.alerts.slice(0, 120);
}

function checkOfflineStatus() {
  if (!state.lastMessageAt) return;
  const elapsed = Date.now() - state.lastMessageAt.getTime();
  if (elapsed > OFFLINE_AFTER_MS && !state.offlineRaised) {
    state.mqttConnected = false;
    state.offlineRaised = true;
    addAlert({
      timestamp: new Date(),
      type: "DEVICE_OFFLINE",
      message: alertMessages.DEVICE_OFFLINE,
      severity: "Critical",
      sourceKey: `offline:${new Date().toISOString().slice(0, 16)}`
    });
    renderAll();
  } else if (elapsed <= OFFLINE_AFTER_MS && state.offlineRaised) {
    state.offlineRaised = false;
    state.mqttConnected = true;
    renderAll();
  }
}

function renderAll() {
  const coop = activeCoop();
  els.coopName.textContent = coop.name;
  els.deviceId.textContent = coop.deviceId;
  renderCoopList();
  renderMetricCards();
  renderDeviceStatus();
  renderAlerts();
  renderCharts();
  renderTables();
}

function renderCoopList() {
  els.coopList.innerHTML = state.coops.map(coop => `
    <button class="coop-tab ${coop.id === state.activeCoopId ? "active" : ""}" type="button" data-coop="${coop.id}">
      <span>${escapeHtml(coop.name)}<br><small>${escapeHtml(coop.deviceId)}</small></span>
      <small>${escapeHtml(coop.topic)}</small>
    </button>
  `).join("");
  els.coopList.querySelectorAll(".coop-tab").forEach(button => {
    button.addEventListener("click", () => {
      state.activeCoopId = button.dataset.coop;
      state.lastMessageAt = latestRecord()?.timestamp || null;
      state.offlineRaised = false;
      renderAll();
    });
  });
}

function renderMetricCards() {
  const latest = latestRecord();
  els.metricsGrid.innerHTML = metricDefinitions.map(metric => {
    const value = latest ? latest[metric.key] : null;
    const status = value === null ? "warning" : metric.threshold(value);
    const statusText = status === "normal" ? "Normal" : status === "warning" ? "Warning" : "Critical";
    return `
      <article class="metric-card ${status}">
        <div class="metric-top">
          <span class="metric-label">${metric.label}</span>
          ${status !== "normal" ? `<span class="warn-icon ${status === "critical" ? "critical-icon" : ""}" title="${statusText}" aria-label="${statusText}"></span>` : ""}
        </div>
        <div>
          <span class="metric-value">${value === null ? "--" : formatNumber(value)}</span>
          <span class="metric-unit">${metric.unit}</span>
        </div>
        <div class="metric-footer">
          <strong>${statusText}</strong>
          <span>Updated ${latest ? formatTime(latest.timestamp) : "Never"}</span>
        </div>
      </article>
    `;
  }).join("");
}

function renderDeviceStatus() {
  const latest = latestRecord();
  const activeCritical = activeAlertList().some(alert => alert.severity === "Critical");
  const activeWarning = activeAlertList().some(alert => alert.severity === "Warning");
  const status = !state.mqttConnected || state.offlineRaised || activeCritical ? "critical" : activeWarning ? "warning" : "normal";
  const label = status === "critical" ? (state.offlineRaised ? "Device Offline" : "Critical Alert") : status === "warning" ? "Warning" : "Normal";

  els.systemStatus.textContent = label;
  els.overallStatus.textContent = label;
  els.overallStatus.className = `status-pill ${status === "normal" ? "" : status}`;
  els.deviceStatusPanel.className = `status-panel device-status ${status}`;
  els.mqttStatus.textContent = state.mqttConnected && !state.offlineRaised ? "Online" : "Offline";
  els.lastMessage.textContent = state.lastMessageAt ? formatDateTime(state.lastMessageAt) : "Never";
  els.lastUpdate.textContent = latest ? formatDateTime(latest.timestamp) : "Never";
}

function renderAlerts() {
  const active = activeAlertList();
  const hasCritical = active.some(alert => alert.severity === "Critical");
  const hasWarning = active.some(alert => alert.severity === "Warning");
  const status = hasCritical ? "critical" : hasWarning ? "warning" : "normal";
  els.alertDot.className = `status-dot ${status === "normal" ? "" : status}`;
  els.activeAlertCount.textContent = `${active.length} Active`;

  if (active.length) {
    els.alertBanner.classList.remove("hidden");
    els.alertBanner.textContent = active[0].message;
  } else {
    els.alertBanner.classList.add("hidden");
    els.alertBanner.textContent = "";
  }

  els.activeAlerts.innerHTML = active.length ? active.map(alert => `
    <div class="alert-item">
      <span class="warn-icon ${alert.severity === "Critical" ? "critical-icon" : ""}" aria-hidden="true"></span>
      <strong>${escapeHtml(alert.type)}</strong>
      <span class="severity-pill ${alert.severity === "Critical" ? "critical" : "warning"}">${escapeHtml(alert.severity)}</span>
    </div>
  `).join("") : `<div class="alert-item"><span class="status-dot"></span><strong>No active alerts</strong></div>`;
}

function activeAlertList() {
  const latest = latestRecord();
  if (!latest) return state.offlineRaised ? [offlineAlert()] : [];
  const active = [];
  if (state.offlineRaised) active.push(offlineAlert());
  if (latest.temperature > 30) active.push({ type: "HIGH_TEMPERATURE", message: "Temperature is above 30C.", severity: "Warning" });
  if (latest.humidity > 80) active.push({ type: "HIGH_HUMIDITY", message: "Humidity is above 80%.", severity: "Warning" });
  if (latest.feed_kg < 1) active.push({ type: "LOW_FEED", message: alertMessages.LOW_FEED, severity: "Critical" });
  if (latest.water_kg < 1) active.push({ type: "LOW_WATER", message: alertMessages.LOW_WATER, severity: "Critical" });
  if (latest.alert && latest.alert_type !== "NONE") {
    active.push({
      type: latest.alert_type,
      message: alertMessages[latest.alert_type] || "Device alert received.",
      severity: severityFor(latest.alert_type)
    });
  }
  return dedupeAlerts(active);
}

function offlineAlert() {
  return { type: "DEVICE_OFFLINE", message: "DEVICE OFFLINE", severity: "Critical" };
}

function dedupeAlerts(alerts) {
  const seen = new Set();
  return alerts.filter(alert => {
    if (seen.has(alert.type)) return false;
    seen.add(alert.type);
    return true;
  });
}

function renderChartCards() {
  els.chartsGrid.innerHTML = chartDefinitions.map(chart => `
    <article class="chart-card">
      <div class="chart-title">
        <strong>${chart.label}</strong>
        <span>${chart.unit}</span>
      </div>
      <canvas id="chart-${chart.key}" width="640" height="260" aria-label="${chart.label} chart"></canvas>
    </article>
  `).join("");
}

function renderCharts() {
  const records = filteredRecords();
  chartDefinitions.forEach(chart => {
    const canvas = document.getElementById(`chart-${chart.key}`);
    if (!canvas) return;
    drawLineChart(canvas, records, chart);
  });
}

function filteredRecords() {
  const records = recordsForActiveCoop();
  if (!records.length) return [];
  const end = latestRecord().timestamp.getTime();
  const windows = { hour: 60 * 60 * 1000, day: 24 * 60 * 60 * 1000, week: 7 * 24 * 60 * 60 * 1000 };
  const start = end - windows[state.currentRange];
  return records.filter(record => record.timestamp.getTime() >= start);
}

function drawLineChart(canvas, records, chart) {
  const ctx = canvas.getContext("2d");
  const width = canvas.width;
  const height = canvas.height;
  const styles = getComputedStyle(document.documentElement);
  const ink = styles.getPropertyValue("--ink").trim();
  const muted = styles.getPropertyValue("--muted").trim();
  const line = styles.getPropertyValue("--line").trim();
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "transparent";
  ctx.fillRect(0, 0, width, height);

  const pad = { left: 48, right: 16, top: 14, bottom: 36 };
  const plotWidth = width - pad.left - pad.right;
  const plotHeight = height - pad.top - pad.bottom;
  ctx.strokeStyle = line;
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i += 1) {
    const y = pad.top + (plotHeight / 4) * i;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(width - pad.right, y);
    ctx.stroke();
  }

  if (!records.length) {
    ctx.fillStyle = muted;
    ctx.font = "16px sans-serif";
    ctx.fillText("No records", pad.left, height / 2);
    return;
  }

  const values = records.map(record => Number(record[chart.key])).filter(Number.isFinite);
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (min === max) {
    min -= 1;
    max += 1;
  }
  const spread = max - min;
  min -= spread * 0.12;
  max += spread * 0.12;

  const firstTime = records[0].timestamp.getTime();
  const lastTime = records[records.length - 1].timestamp.getTime();
  const timeSpan = Math.max(1, lastTime - firstTime);
  const points = records.map(record => ({
    x: pad.left + ((record.timestamp.getTime() - firstTime) / timeSpan) * plotWidth,
    y: pad.top + (1 - ((record[chart.key] - min) / (max - min))) * plotHeight,
    value: record[chart.key]
  }));

  ctx.strokeStyle = chart.color;
  ctx.lineWidth = 3;
  ctx.beginPath();
  points.forEach((point, index) => {
    if (index === 0) ctx.moveTo(point.x, point.y);
    else ctx.lineTo(point.x, point.y);
  });
  ctx.stroke();

  ctx.fillStyle = chart.color;
  points.forEach(point => {
    ctx.beginPath();
    ctx.arc(point.x, point.y, 3.5, 0, Math.PI * 2);
    ctx.fill();
  });

  ctx.fillStyle = muted;
  ctx.font = "12px sans-serif";
  ctx.fillText(formatNumber(max), 6, pad.top + 4);
  ctx.fillText(formatNumber(min), 6, height - pad.bottom);
  ctx.fillStyle = ink;
  ctx.fillText(formatTime(records[0].timestamp), pad.left, height - 12);
  ctx.textAlign = "right";
  ctx.fillText(formatTime(records[records.length - 1].timestamp), width - pad.right, height - 12);
  ctx.textAlign = "left";
}

function renderTables() {
  const logs = recordsForActiveCoop().slice().reverse();
  els.dataLogTable.innerHTML = logs.map(record => `
    <tr>
      <td>${formatDateTime(record.timestamp)}</td>
      <td>${formatNumber(record.temperature)} °C</td>
      <td>${formatNumber(record.humidity)}%</td>
      <td>${formatNumber(record.light)}</td>
      <td>${formatNumber(record.feed_kg)} kg</td>
      <td>${formatNumber(record.water_kg)} kg</td>
      <td>${record.alert ? escapeHtml(record.alert_type) : "Normal"}</td>
    </tr>
  `).join("");

  els.alertHistoryTable.innerHTML = state.alerts.map(alert => `
    <tr>
      <td>${formatDateTime(alert.timestamp)}</td>
      <td><span class="severity-pill ${alert.severity === "Critical" ? "critical" : "warning"}">${escapeHtml(alert.severity)}</span></td>
      <td>${escapeHtml(alert.type)}</td>
      <td>${escapeHtml(alert.message)}</td>
    </tr>
  `).join("");
}

function recordsForActiveCoop() {
  const coop = activeCoop();
  return state.records.filter(record => record.id === coop.deviceId);
}

function latestRecord() {
  const records = recordsForActiveCoop();
  return records[records.length - 1] || null;
}

function severityFor(type) {
  return ["LOW_FEED", "LOW_WATER", "WIFI_DISCONNECTED", "MQTT_DISCONNECTED", "DEVICE_OFFLINE"].includes(type) ? "Critical" : "Warning";
}

function formatDateTime(date) {
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).format(date);
}

function formatTime(date) {
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date);
}

function formatNumber(value) {
  if (!Number.isFinite(value)) return "--";
  return Math.abs(value) >= 100 ? String(Math.round(value)) : value.toFixed(1);
}

function jitter(value, amount) {
  return Number((Number(value) + (Math.random() * 2 - 1) * Math.abs(amount)).toFixed(1));
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function makeId() {
  return crypto.randomUUID ? crypto.randomUUID() : `coop-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

bootstrap();
