"use strict";

const STORAGE_KEYS = {
  income: "ci.v1.income",
  sessions: "ci.v1.sessions",
  activeId: "ci.v1.activeSessionId",
};

const SEOUL = [37.5665, 126.978];
const MIN_POINT_METERS = 8;
const MAX_ACCURACY_M = 80;
const FLUSH_EVERY = 1;
const WEEKDAYS = ["월", "화", "수", "목", "금", "토", "일"];
const WEEKDAYS_SUN = ["일", "월", "화", "수", "목", "금", "토"];

const state = {
  view: "day",
  selectedDate: todayKey(),
  income: {},
  sessions: [],
  activeId: null,
  watchId: null,
  map: null,
  mapLayers: null,
  wakeLock: null,
  saveTimer: null,
  toastTimer: null,
};

function todayKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseKey(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d, 12, 0, 0, 0);
}

function addDays(key, n) {
  const d = parseKey(key);
  d.setDate(d.getDate() + n);
  return todayKey(d);
}

function startOfWeek(key) {
  const d = parseKey(key);
  const dow = d.getDay();
  const diff = dow === 0 ? -6 : 1 - dow;
  d.setDate(d.getDate() + diff);
  return todayKey(d);
}

function weekKeys(key) {
  const start = startOfWeek(key);
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}

function monthKeys(key) {
  const d = parseKey(key);
  const y = d.getFullYear();
  const m = d.getMonth();
  const last = new Date(y, m + 1, 0).getDate();
  const keys = [];
  for (let day = 1; day <= last; day++) keys.push(todayKey(new Date(y, m, day)));
  return keys;
}

function formatDateTitle(key) {
  const d = parseKey(key);
  const dow = WEEKDAYS_SUN[d.getDay()];
  return {
    main: `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 (${dow})`,
    short: `${d.getMonth() + 1}월 ${d.getDate()}일 (${dow})`,
  };
}

function formatCompact(n) {
  const v = Math.round(Number(n) || 0);
  if (v >= 10000) {
    const man = v / 10000;
    const digits = v % 10000 === 0 || v >= 100000 ? 0 : 1;
    return `${man.toFixed(digits)}만`;
  }
  return v.toLocaleString("ko-KR");
}

function formatWon(n) {
  const v = Math.round(Number(n) || 0);
  return `${v.toLocaleString("ko-KR")}원`;
}

function parseWon(s) {
  if (s == null || s === "") return 0;
  const n = Number(String(s).replace(/[^\d.-]/g, ""));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n);
}

function formatKm(m) {
  if (!m || m < 0) return "0 km";
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km`;
}

function formatDuration(ms) {
  if (!ms || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}시간 ${m}분`;
  if (m > 0) return `${m}분`;
  return `${s}초`;
}

function formatTime(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function haversine(a, b) {
  const R = 6371000;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const lat1 = toRad(a[0]);
  const lat2 = toRad(b[0]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function pathDistance(points) {
  let d = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    d += haversine([a[0], a[1]], [b[0], b[1]]);
  }
  return d;
}

function sessionDistance(session) {
  return pathDistance(session.points || []);
}

function sessionDuration(session) {
  const pts = session.points || [];
  const start = session.startedAt;
  const end = session.endedAt || (pts.length ? pts[pts.length - 1][2] : start);
  return Math.max(0, (end || 0) - (start || 0));
}

function uid() {
  if (crypto && crypto.randomUUID) return crypto.randomUUID();
  return `s_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function saveJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function normalizeIncomeRecord(rec) {
  if (!rec || typeof rec !== "object") return { coupang: 0, baemin: 0, note: "" };
  let coupang = parseWon(rec.coupang);
  let baemin = parseWon(rec.baemin);
  if (!coupang && rec.amount != null) coupang = parseWon(rec.amount);
  if (!coupang && rec.income != null) coupang = parseWon(rec.income);
  return { coupang, baemin, note: rec.note || "" };
}

function getDayIncome(key) {
  return normalizeIncomeRecord(state.income[key]);
}

function setDayIncome(key, patch) {
  const cur = getDayIncome(key);
  const next = { ...cur, ...patch, updatedAt: Date.now() };
  if (!next.coupang && !next.baemin && !next.note) {
    delete state.income[key];
  } else {
    state.income[key] = next;
  }
  saveJson(STORAGE_KEYS.income, state.income);
}

function sumIncome(keys) {
  return keys.reduce(
    (acc, k) => {
      const r = getDayIncome(k);
      acc.coupang += r.coupang;
      acc.baemin += r.baemin;
      acc.total += r.coupang + r.baemin;
      return acc;
    },
    { coupang: 0, baemin: 0, total: 0 }
  );
}

function sessionsOn(key) {
  return state.sessions.filter((s) => s.date === key);
}

function sumDistance(keys) {
  const set = new Set(keys);
  return state.sessions.reduce((acc, s) => (set.has(s.date) ? acc + sessionDistance(s) : acc), 0);
}

function persistSessions() {
  saveJson(STORAGE_KEYS.sessions, state.sessions);
  if (state.activeId) saveJson(STORAGE_KEYS.activeId, state.activeId);
  else localStorage.removeItem(STORAGE_KEYS.activeId);
}

function getActiveSession() {
  if (!state.activeId) return null;
  return state.sessions.find((s) => s.id === state.activeId) || null;
}

function loadAll() {
  state.income = loadJson(STORAGE_KEYS.income, {}) || {};
  state.sessions = loadJson(STORAGE_KEYS.sessions, []) || [];
  state.activeId = loadJson(STORAGE_KEYS.activeId, null);
  if (state.activeId && !getActiveSession()) state.activeId = null;
}

function toast(msg) {
  clearTimeout(state.toastTimer);
  let el = document.querySelector(".toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.hidden = false;
  state.toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2600);
}

function isSecureOk() {
  return window.isSecureContext || location.hostname === "localhost" || location.hostname === "127.0.0.1";
}

function online() {
  return navigator.onLine !== false;
}

/* ---------- GPS ---------- */

async function ensurePermission() {
  if (!navigator.geolocation) {
    toast("이 브라우저는 위치 기능을 지원하지 않아요.");
    return false;
  }
  if (!isSecureOk()) {
    toast("위치 기록은 localhost 또는 HTTPS에서만 쓸 수 있어요.");
    return false;
  }
  if (navigator.permissions && navigator.permissions.query) {
    try {
      const st = await navigator.permissions.query({ name: "geolocation" });
      if (st.state === "granted") return true;
      if (st.state === "denied") {
        toast("위치 권한이 꺼져 있어요. 브라우저 설정에서 이 사이트를 허용해 주세요.");
        return false;
      }
    } catch {
      /* Safari 등에서 query가 실패할 수 있음 — 바로 요청 */
    }
  }
  const dlg = document.getElementById("dlg-permission");
  return new Promise((resolve) => {
    const btn = document.getElementById("btn-allow-geo");
    const onAllow = () => {
      cleanup();
      dlg.close();
      resolve(true);
    };
    const onClose = () => {
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      btn.removeEventListener("click", onAllow);
      dlg.removeEventListener("close", onClose);
    };
    btn.addEventListener("click", onAllow);
    dlg.addEventListener("close", onClose);
    if (typeof dlg.showModal === "function") dlg.showModal();
    else resolve(true);
  });
}

async function requestWakeLock() {
  try {
    if (navigator.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request("screen");
      state.wakeLock.addEventListener("release", () => {
        state.wakeLock = null;
      });
    }
  } catch {
    state.wakeLock = null;
  }
}

async function releaseWakeLock() {
  try {
    if (state.wakeLock) await state.wakeLock.release();
  } catch {
    /* ignore */
  }
  state.wakeLock = null;
}

function startWatch() {
  if (state.watchId != null) return;
  state.watchId = navigator.geolocation.watchPosition(onPosition, onPositionError, {
    enableHighAccuracy: true,
    maximumAge: 3000,
    timeout: 20000,
  });
}

function stopWatch() {
  if (state.watchId != null && navigator.geolocation) {
    navigator.geolocation.clearWatch(state.watchId);
  }
  state.watchId = null;
}

function onPosition(pos) {
  const session = getActiveSession();
  if (!session) return;
  const { latitude, longitude, accuracy } = pos.coords;
  const ts = pos.timestamp || Date.now();
  const acc = Number.isFinite(accuracy) ? accuracy : null;
  const pts = session.points;
  if (acc != null && acc > MAX_ACCURACY_M && pts.length > 0) {
    renderLiveBits();
    return;
  }
  const next = [Number(latitude.toFixed(6)), Number(longitude.toFixed(6)), ts, acc != null ? Math.round(acc) : null];
  if (pts.length) {
    const last = pts[pts.length - 1];
    const dist = haversine([last[0], last[1]], [next[0], next[1]]);
    if (dist < MIN_POINT_METERS && ts - last[2] < 15000) {
      renderLiveBits();
      return;
    }
  }
  pts.push(next);
  if (pts.length % FLUSH_EVERY === 0) persistSessions();
  renderLiveBits();
  updateMap();
}

function onPositionError(err) {
  if (!getActiveSession()) return;
  if (err && err.code === 1) {
    toast("위치 권한이 거부되어 동선을 멈췄어요.");
    stopTracking(true);
  } else if (err && err.code === 2) {
    toast("지금 위치를 찾을 수 없어요. 잠시 후 다시 시도해 주세요.");
  }
}

async function startTracking() {
  const ok = await ensurePermission();
  if (!ok) return;
  if (getActiveSession()) return;
  const date = todayKey();
  const session = {
    id: uid(),
    date,
    startedAt: Date.now(),
    endedAt: null,
    points: [],
  };
  state.sessions.push(session);
  state.activeId = session.id;
  persistSessions();
  startWatch();
  await requestWakeLock();
  if (state.selectedDate !== date) state.selectedDate = date;
  state.view = "day";
  render();
  navigator.geolocation.getCurrentPosition(onPosition, onPositionError, {
    enableHighAccuracy: true,
    maximumAge: 0,
    timeout: 15000,
  });
}

function stopTracking(fromError) {
  const session = getActiveSession();
  if (session) {
    session.endedAt = Date.now();
    const pts = session.points;
    if (pts.length === 1) {
      /* keep the single point so the session is visible */
    }
  }
  state.activeId = null;
  persistSessions();
  stopWatch();
  releaseWakeLock();
  if (!fromError) toast("동선 기록을 끝냈어요.");
  render();
}

function resumeTrackingIfNeeded() {
  if (!getActiveSession()) return;
  if (!navigator.geolocation || !isSecureOk()) return;
  startWatch();
  requestWakeLock();
}

function deleteSession(id) {
  if (state.activeId === id) {
    toast("기록 중인 동선은 먼저 종료해 주세요.");
    return;
  }
  if (!confirm("이 동선 기록을 삭제할까요?")) return;
  state.sessions = state.sessions.filter((s) => s.id !== id);
  persistSessions();
  render();
}

/* ---------- Map ---------- */

function destroyMap() {
  if (state.map) {
    try { state.map.remove(); } catch { /* already gone */ }
  }
  state.map = null;
  state.mapLayers = null;
}

function ensureMap() {
  const el = document.getElementById("route-map");
  if (!el || typeof L === "undefined") return null;
  if (state.map && state.map.getContainer() === el) {
    state.map.invalidateSize();
    return state.map;
  }
  destroyMap();
  const map = L.map(el, {
    zoomControl: true,
    attributionControl: true,
  });
  const tiles = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    maxZoom: 19,
  });
  let tileFailed = false;
  tiles.on("tileerror", () => {
    if (tileFailed) return;
    tileFailed = true;
    const note = document.getElementById("map-note");
    if (note) {
      note.hidden = false;
      note.textContent = "지도 타일을 못 불러왔어요. 동선은 이 화면에 그대로 표시됩니다.";
    }
  });
  if (online()) tiles.addTo(map);
  else {
    const note = document.getElementById("map-note");
    if (note) {
      note.hidden = false;
      note.textContent = "오프라인입니다. 도로 배경 없이 동선만 표시해요.";
    }
  }
  map.setView(SEOUL, 13);
  state.map = map;
  state.mapLayers = L.layerGroup().addTo(map);
  setTimeout(() => map.invalidateSize(), 80);
  return map;
}

function latlngs(points) {
  return (points || []).map((p) => [p[0], p[1]]);
}

function updateMap() {
  const map = ensureMap();
  if (!map || !state.mapLayers) return;
  state.mapLayers.clearLayers();
  const daySessions = sessionsOn(state.selectedDate);
  const colors = ["#d9480f", "#346aff", "#1aa6a1", "#9c36b5", "#e67700"];
  const allPts = [];
  daySessions.forEach((s, i) => {
    const pts = latlngs(s.points);
    if (!pts.length) return;
    pts.forEach((p) => allPts.push(p));
    const isLive = s.id === state.activeId;
    L.polyline(pts, {
      color: isLive ? "#d9480f" : colors[i % colors.length],
      weight: isLive ? 5 : 4,
      opacity: 0.9,
    }).addTo(state.mapLayers);
    L.circleMarker(pts[0], {
      radius: 7,
      color: "#fff",
      weight: 2,
      fillColor: "#2f9e44",
      fillOpacity: 1,
    })
      .bindTooltip("시작")
      .addTo(state.mapLayers);
    const last = pts[pts.length - 1];
    L.circleMarker(last, {
      radius: isLive ? 8 : 7,
      color: "#fff",
      weight: 2,
      fillColor: isLive ? "#d9480f" : "#1e3a5f",
      fillOpacity: 1,
    })
      .bindTooltip(isLive ? "현재" : "종료")
      .addTo(state.mapLayers);
  });
  if (allPts.length === 1) {
    map.setView(allPts[0], 16);
  } else if (allPts.length > 1) {
    map.fitBounds(allPts, { padding: [28, 28], maxZoom: 17 });
  }
}

/* ---------- Views ---------- */

function incomeFormHtml(key) {
  const rec = getDayIncome(key);
  const total = rec.coupang + rec.baemin;
  const coupangVal = rec.coupang ? rec.coupang.toLocaleString("ko-KR") : "";
  const baeminVal = rec.baemin ? rec.baemin.toLocaleString("ko-KR") : "";
  return `
    <article class="card">
      <h2>이날 수입</h2>
      <div class="hero-total">
        <span class="label">합계</span>
        <span class="amount" id="day-total">${formatWon(total)}</span>
      </div>
      <div class="split" id="day-split">
        <div class="split-item coupang"><div class="k">쿠팡이츠</div><div class="v" id="split-coupang">${formatWon(rec.coupang)}</div></div>
        <div class="split-item baemin"><div class="k">배민</div><div class="v" id="split-baemin">${formatWon(rec.baemin)}</div></div>
      </div>
      <div class="field" style="margin-top:14px">
        <label for="in-coupang">쿠팡이츠</label>
        <input id="in-coupang" class="coupang-input" type="text" inputmode="numeric" autocomplete="off" placeholder="0" value="${coupangVal}">
      </div>
      <div class="field">
        <label for="in-baemin">배민 <span class="opt">(없으면 비워 두세요)</span></label>
        <input id="in-baemin" class="baemin-input" type="text" inputmode="numeric" autocomplete="off" placeholder="0" value="${baeminVal}">
      </div>
      <div class="field">
        <label for="in-note">메모 <span class="opt">(선택)</span></label>
        <textarea id="in-note" placeholder="날씨, 피크 시간 등">${escapeHtml(rec.note)}</textarea>
      </div>
      <p class="save-hint" id="save-hint">입력하면 바로 저장됩니다.</p>
    </article>
  `;
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function routeCardHtml(key) {
  const isToday = key === todayKey();
  const active = getActiveSession();
  const trackingNow = !!active;
  const daySessions = sessionsOn(key);
  const dist = daySessions.reduce((a, s) => a + sessionDistance(s), 0);
  let liveLine = "";
  if (trackingNow) {
    const d = sessionDistance(active);
    const dur = formatDuration(Date.now() - active.startedAt);
    liveLine = `
      <div class="live-banner" id="live-banner">
        <span><span class="live-dot"></span>동선 기록 중 · ${formatTime(active.startedAt)} 시작 · <span id="live-stats">${formatKm(d)} · ${dur}</span></span>
      </div>
    `;
  }
  const items = daySessions
    .slice()
    .reverse()
    .map((s) => {
      const live = s.id === state.activeId;
      const end = s.endedAt || (live ? Date.now() : s.startedAt);
      return `<li data-id="${s.id}">
        <div>
          <div>${formatTime(s.startedAt)} – ${live ? "기록 중" : formatTime(end)}</div>
          <div class="meta">${s.points.length}개 지점${live ? " · 진행 중" : ""}</div>
        </div>
        <div class="right">
          ${formatKm(sessionDistance(s))}<div class="meta">${formatDuration(sessionDuration(s))}</div>
          ${live ? "" : `<button type="button" class="icon-btn sess-del" data-del="${s.id}" aria-label="동선 삭제" style="width:auto;height:auto;font-size:12px;color:#c92a2a">삭제</button>`}
        </div>
      </li>`;
    })
    .join("");

  let action = "";
  if (isToday) {
    action = trackingNow
      ? `<button type="button" class="btn live" id="btn-stop-track">동선 종료</button>`
      : `<button type="button" class="btn start" id="btn-start-track">동선 시작</button>
         <p class="geo-hint">시작하면 현재 위치가 이 기기에만 쌓입니다. 지도는 OpenStreetMap을 쓰며 API 키는 필요 없습니다. 오프라인이면 도로 없이 경로만 보여요.</p>`;
  } else {
    action = `<p class="geo-hint">동선 시작·종료는 오늘 날짜에서만 할 수 있어요. 위 날짜를 오늘로 바꾸거나 날짜를 누르세요.</p>`;
  }

  return `
    <article class="card">
      <h2>배달 동선</h2>
      ${liveLine}
      ${action}
      <div class="map-wrap ${trackingNow ? "is-tall" : ""}">
        <div id="route-map" role="img" aria-label="배달 동선 지도"></div>
        <div class="map-note" id="map-note" hidden></div>
      </div>
      <p class="session-empty" style="${daySessions.length ? "display:none" : ""}">이 날짜에 기록된 동선이 없어요. 이날 총 이동 ${formatKm(dist)}.</p>
      ${daySessions.length ? `<ul class="session-list">${items}</ul>
        <p class="save-hint">이날 동선 합계 ${formatKm(dist)}</p>` : ""}
    </article>
  `;
}

function renderDay() {
  const key = state.selectedDate;
  const el = document.getElementById("view-day");
  const week = sumIncome(weekKeys(key));
  const month = sumIncome(monthKeys(key));
  el.innerHTML = `
    ${incomeFormHtml(key)}
    ${routeCardHtml(key)}
    <article class="card">
      <h2>이 주 · 이 달 미리보기</h2>
      <div class="summary-rows">
        <div class="summary-row coupang"><span class="k">이번 주 쿠팡이츠</span><span class="v">${formatWon(week.coupang)}</span></div>
        <div class="summary-row baemin"><span class="k">이번 주 배민</span><span class="v">${formatWon(week.baemin)}</span></div>
        <div class="summary-row total"><span class="k">이번 주 합계</span><span class="v">${formatWon(week.total)}</span></div>
        <div class="summary-row coupang"><span class="k">이번 달 쿠팡이츠</span><span class="v">${formatWon(month.coupang)}</span></div>
        <div class="summary-row baemin"><span class="k">이번 달 배민</span><span class="v">${formatWon(month.baemin)}</span></div>
        <div class="summary-row total"><span class="k">이번 달 합계</span><span class="v">${formatWon(month.total)}</span></div>
      </div>
    </article>
  `;
  bindIncomeForm();
  bindRouteButtons();
  requestAnimationFrame(() => updateMap());
}

function bindIncomeForm() {
  const c = document.getElementById("in-coupang");
  const b = document.getElementById("in-baemin");
  const n = document.getElementById("in-note");
  if (!c) return;
  const persist = () => {
    const key = state.selectedDate;
    setDayIncome(key, {
      coupang: parseWon(c.value),
      baemin: parseWon(b.value),
      note: n.value.trim(),
    });
    const rec = getDayIncome(key);
    const total = rec.coupang + rec.baemin;
    const totalEl = document.getElementById("day-total");
    const sc = document.getElementById("split-coupang");
    const sb = document.getElementById("split-baemin");
    if (totalEl) totalEl.textContent = formatWon(total);
    if (sc) sc.textContent = formatWon(rec.coupang);
    if (sb) sb.textContent = formatWon(rec.baemin);
    const hint = document.getElementById("save-hint");
    if (hint) hint.textContent = "저장됨";
  };
  const onInput = () => {
    const hint = document.getElementById("save-hint");
    if (hint) hint.textContent = "저장 중…";
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(persist, 250);
  };
  const onBlur = (input) => {
    persist();
    const v = parseWon(input.value);
    input.value = v ? v.toLocaleString("ko-KR") : "";
  };
  c.addEventListener("input", onInput);
  b.addEventListener("input", onInput);
  n.addEventListener("input", onInput);
  c.addEventListener("blur", () => onBlur(c));
  b.addEventListener("blur", () => onBlur(b));
}

function bindRouteButtons() {
  const start = document.getElementById("btn-start-track");
  const stop = document.getElementById("btn-stop-track");
  if (start) start.addEventListener("click", () => startTracking());
  if (stop) stop.addEventListener("click", () => stopTracking(false));
  document.querySelectorAll("[data-del]").forEach((btn) => {
    btn.addEventListener("click", () => deleteSession(btn.getAttribute("data-del")));
  });
}

function renderLiveBits() {
  const stats = document.getElementById("live-stats");
  const active = getActiveSession();
  if (stats && active) {
    stats.textContent = `${formatKm(sessionDistance(active))} · ${formatDuration(Date.now() - active.startedAt)}`;
  }
}

function renderWeek() {
  const key = state.selectedDate;
  const keys = weekKeys(key);
  const sum = sumIncome(keys);
  const dist = sumDistance(keys);
  const max = Math.max(1, ...keys.map((k) => {
    const r = getDayIncome(k);
    return r.coupang + r.baemin;
  }));
  const start = parseKey(keys[0]);
  const end = parseKey(keys[6]);
  const range = `${start.getMonth() + 1}월 ${start.getDate()}일 – ${end.getMonth() + 1}월 ${end.getDate()}일`;
  const rows = keys
    .map((k, i) => {
      const r = getDayIncome(k);
      const total = r.coupang + r.baemin;
      const d = parseKey(k);
      const sel = k === state.selectedDate ? " is-selected" : "";
      return `<button type="button" class="week-row${sel}" data-goto="${k}">
        <div>
          <div class="dayname">${WEEKDAYS[i]}</div>
          <div class="sub">${d.getMonth() + 1}/${d.getDate()}</div>
        </div>
        <div class="bars">
          <div class="bar"><span class="c" style="width:${(r.coupang / max) * 100}%"></span></div>
          <div class="bar"><span class="b" style="width:${(r.baemin / max) * 100}%"></span></div>
        </div>
        <div class="sum">${total ? formatWon(total) : "—"}<div class="sub">이츠 ${formatWon(r.coupang)} · 배민 ${formatWon(r.baemin)}</div></div>
      </button>`;
    })
    .join("");

  document.getElementById("view-week").innerHTML = `
    <article class="card">
      <h2>${range}</h2>
      <div class="summary-rows">
        <div class="summary-row coupang"><span class="k">쿠팡이츠</span><span class="v">${formatWon(sum.coupang)}</span></div>
        <div class="summary-row baemin"><span class="k">배민</span><span class="v">${formatWon(sum.baemin)}</span></div>
        <div class="summary-row total"><span class="k">주간 합계</span><span class="v">${formatWon(sum.total)}</span></div>
        <div class="summary-row dist"><span class="k">동선</span><span class="v">${formatKm(dist)}</span></div>
      </div>
      ${rows}
    </article>
  `;
  document.querySelectorAll("[data-goto]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedDate = btn.getAttribute("data-goto");
      state.view = "day";
      render();
    });
  });
}

function renderMonth() {
  const key = state.selectedDate;
  const d0 = parseKey(key);
  const keys = monthKeys(key);
  const sum = sumIncome(keys);
  const dist = sumDistance(keys);
  const firstDow = new Date(d0.getFullYear(), d0.getMonth(), 1).getDay();
  const offset = firstDow === 0 ? 6 : firstDow - 1;
  const leading = Array.from({ length: offset }, (_, i) => addDays(keys[0], -(offset - i)));
  const last = keys[keys.length - 1];
  const trailingCount = (7 - ((leading.length + keys.length) % 7)) % 7;
  const trailing = Array.from({ length: trailingCount }, (_, i) => addDays(last, i + 1));
  const cells = [...leading, ...keys, ...trailing]
    .map((k) => {
      const rec = getDayIncome(k);
      const total = rec.coupang + rec.baemin;
      const inMonth = k.slice(0, 7) === key.slice(0, 7);
      const d = parseKey(k);
      const cls = [
        "day-cell",
        d.getDay() === 0 ? "sun" : "",
        k === todayKey() ? "is-today" : "",
        k === state.selectedDate ? "is-selected" : "",
        inMonth ? "" : "is-out",
        total ? "" : "is-empty",
      ]
        .filter(Boolean)
        .join(" ");
      const amt = total
        ? `<span class="amt">${formatCompact(total)}</span>`
        : "";
      return `<button type="button" class="${cls}" data-goto="${k}"><span class="n">${d.getDate()}</span>${inMonth ? amt : ""}</button>`;
    })
    .join("");
  const dow = WEEKDAYS.map((w) => `<div class="dow">${w}</div>`).join("");

  document.getElementById("view-month").innerHTML = `
    <article class="card">
      <h2>${d0.getFullYear()}년 ${d0.getMonth() + 1}월</h2>
      <div class="summary-rows">
        <div class="summary-row coupang"><span class="k">쿠팡이츠</span><span class="v">${formatWon(sum.coupang)}</span></div>
        <div class="summary-row baemin"><span class="k">배민</span><span class="v">${formatWon(sum.baemin)}</span></div>
        <div class="summary-row total"><span class="k">월간 합계</span><span class="v">${formatWon(sum.total)}</span></div>
        <div class="summary-row dist"><span class="k">동선</span><span class="v">${formatKm(dist)}</span></div>
      </div>
      <div class="month-grid">${dow}${cells}</div>
    </article>
  `;
  document.querySelectorAll("#view-month [data-goto]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedDate = btn.getAttribute("data-goto");
      state.view = "day";
      render();
    });
  });
}

function updateHeader() {
  const label = document.getElementById("date-label");
  const t = formatDateTitle(state.selectedDate);
  if (state.view === "day") {
    const isToday = state.selectedDate === todayKey();
    label.innerHTML = `${t.short}${isToday ? "" : '<span class="sub">눌러서 오늘로</span>'}`;
  } else if (state.view === "week") {
    const keys = weekKeys(state.selectedDate);
    const a = parseKey(keys[0]);
    const b = parseKey(keys[6]);
    label.innerHTML = `${a.getMonth() + 1}월 ${a.getDate()}일 – ${b.getMonth() + 1}월 ${b.getDate()}일<span class="sub">주간 (월–일)</span>`;
  } else {
    const d = parseKey(state.selectedDate);
    label.innerHTML = `${d.getFullYear()}년 ${d.getMonth() + 1}월<span class="sub">월간</span>`;
  }
}

function shiftDate(dir) {
  if (state.view === "day") state.selectedDate = addDays(state.selectedDate, dir);
  else if (state.view === "week") state.selectedDate = addDays(state.selectedDate, dir * 7);
  else {
    const d = parseKey(state.selectedDate);
    d.setMonth(d.getMonth() + dir);
    state.selectedDate = todayKey(d);
  }
  render();
}

function render() {
  destroyMap();
  document.querySelectorAll(".tab").forEach((t) => {
    t.classList.toggle("is-active", t.dataset.view === state.view);
  });
  document.querySelectorAll(".view").forEach((v) => {
    const on = v.dataset.view === state.view;
    v.hidden = !on;
    v.classList.toggle("is-hidden", !on);
  });
  updateHeader();
  if (state.view === "day") renderDay();
  else if (state.view === "week") renderWeek();
  else renderMonth();
}

/* ---------- Settings / backup ---------- */

function exportData() {
  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    income: state.income,
    sessions: state.sessions,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `배달장부-${todayKey()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast("내보내기 파일을 저장했어요.");
}

function importData(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      if (!data || typeof data !== "object") throw new Error("형식 오류");
      const income = data.income || {};
      const sessions = Array.isArray(data.sessions) ? data.sessions : [];
      if (!confirm("가져온 기록으로 같은 날짜 수입은 덮어쓰고, 동선은 없는 것만 추가합니다. 진행할까요?")) return;
      Object.keys(income).forEach((k) => {
        state.income[k] = normalizeIncomeRecord(income[k]);
        state.income[k].updatedAt = Date.now();
      });
      const ids = new Set(state.sessions.map((s) => s.id));
      sessions.forEach((s) => {
        if (s && s.id && !ids.has(s.id) && Array.isArray(s.points)) {
          state.sessions.push(s);
          ids.add(s.id);
        }
      });
      saveJson(STORAGE_KEYS.income, state.income);
      persistSessions();
      render();
      toast("가져오기를 마쳤어요.");
    } catch {
      toast("파일을 읽지 못했어요. JSON 백업인지 확인해 주세요.");
    }
  };
  reader.readAsText(file);
}

function clearAll() {
  if (!confirm("모든 수입과 동선 기록을 삭제할까요? 이 작업은 되돌릴 수 없어요.")) return;
  if (!confirm("정말로 전부 지울까요?")) return;
  if (getActiveSession()) stopTracking(true);
  state.income = {};
  state.sessions = [];
  state.activeId = null;
  localStorage.removeItem(STORAGE_KEYS.income);
  localStorage.removeItem(STORAGE_KEYS.sessions);
  localStorage.removeItem(STORAGE_KEYS.activeId);
  render();
  toast("기록을 모두 삭제했어요.");
}

/* ---------- Init ---------- */

function bindChrome() {
  document.getElementById("btn-prev").addEventListener("click", () => shiftDate(-1));
  document.getElementById("btn-next").addEventListener("click", () => shiftDate(1));
  document.getElementById("date-label").addEventListener("click", () => {
    state.selectedDate = todayKey();
    render();
  });
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      state.view = tab.dataset.view;
      render();
    });
  });
  document.getElementById("btn-settings").addEventListener("click", () => {
    document.getElementById("dlg-settings").showModal();
  });
  document.getElementById("btn-export").addEventListener("click", exportData);
  document.getElementById("btn-import").addEventListener("click", () => {
    document.getElementById("import-file").click();
  });
  document.getElementById("import-file").addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (file) importData(file);
  });
  document.getElementById("btn-clear").addEventListener("click", clearAll);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      if (getActiveSession()) {
        requestWakeLock();
        navigator.geolocation &&
          navigator.geolocation.getCurrentPosition(onPosition, onPositionError, {
            enableHighAccuracy: true,
            maximumAge: 0,
            timeout: 15000,
          });
        renderLiveBits();
      }
    }
  });
  window.addEventListener("online", () => {
    if (state.map && online()) {
      /* tiles re-enable on next day render */
    }
  });
  window.addEventListener("pagehide", () => persistSessions());
}

function registerSw() {
  if (!("serviceWorker" in navigator)) return;
  if (!isSecureOk()) return;
  navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {});
}

loadAll();
bindChrome();
resumeTrackingIfNeeded();
render();
registerSw();
setInterval(() => {
  if (getActiveSession()) renderLiveBits();
}, 15000);
