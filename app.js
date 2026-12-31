(function () {
  "use strict";

  // =========================================================================
  // 1. CONSTANTS, DEFAULT STATE & SAFE STORAGE
  // =========================================================================
  const LS_STATE_KEY = "horizon_v2_state";
  const LS_CKPT_KEY = "horizon_v2_checkpoints";
  const IDB_NAME = "horizon_pdf_db_v2";
  const IDB_STORE = "pdfs";
  const MAX_UNDO = 50;
  const MAX_BASE_CANVAS_DIM = 4096; // Safe for iOS Safari GPU limit
  const DEFAULT_WORLD_W = 3370;
  const DEFAULT_WORLD_H = 2384;
  const DEFAULT_MM_PER_PT = 94.6334; // Verified from X1-1..22, Y1-17..1, Y14..Y1
  const DEFAULT_H2_BBOX = { x: 400, y: 1210, w: 1280, h: 990 };

  const PDFJS_CDNS = [
    {
      lib: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js",
      worker: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js"
    },
    {
      lib: "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js",
      worker: "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js"
    }
  ];

  const EXTRA_COLORS = ["#06b6d4", "#ec4899", "#84cc16", "#f43f5e", "#a78bfa", "#14b8a6", "#eab308", "#fb7185"];

  function createDefaultLayers() {
    return [
      {
        id: "purple", name: "Tím", color: "#9333ea", visible: true, opacity: 0.42,
        pattern: "solid",
        note: { itemName: "", team: "", elevation: "", status: "Chưa làm", progress: 0, detail: "" }
      },
      {
        id: "yellow", name: "Vàng", color: "#eab308", visible: true, opacity: 0.42,
        pattern: "solid",
        note: { itemName: "", team: "", elevation: "", status: "Chưa làm", progress: 0, detail: "" }
      },
      {
        id: "green", name: "Xanh lá", color: "#16a34a", visible: true, opacity: 0.42,
        pattern: "solid",
        note: { itemName: "", team: "", elevation: "", status: "Chưa làm", progress: 0, detail: "" }
      },
      {
        id: "orange", name: "Cam", color: "#ea580c", visible: true, opacity: 0.42,
        pattern: "solid",
        note: { itemName: "", team: "", elevation: "", status: "Chưa làm", progress: 0, detail: "" }
      },
      {
        id: "blue", name: "Xanh dương", color: "#2563eb", visible: true, opacity: 0.42,
        pattern: "solid",
        note: { itemName: "", team: "", elevation: "", status: "Chưa làm", progress: 0, detail: "" }
      },
      {
        id: "red", name: "Đỏ", color: "#dc2626", visible: true, opacity: 0.42,
        pattern: "solid",
        note: { itemName: "", team: "", elevation: "", status: "Chưa làm", progress: 0, detail: "" }
      }
    ];
  }

  function createInitialState() {
    return {
      schemaVersion: 2,
      pdfName: "",
      worldW: DEFAULT_WORLD_W,
      worldH: DEFAULT_WORLD_H,
      h2Bbox: { ...DEFAULT_H2_BBOX },
      mmPerWorldPx: DEFAULT_MM_PER_PT,
      scaleSource: "Mặc định Horizon (1pt = 94.63 mm)",
      autoCalPairs: [],
      blendMode: "multiply",
      darkCad: false,
      labelMode: "off", // 'off' | 'compact' | 'full' — fixes IMG_0392
      showLegend: false,
      autoFill: true,
      activeLayerId: "purple",
      activePattern: "solid",
      nextRegionSeq: 1,
      layers: createDefaultLayers(),
      regions: [], // { id, name, layerId, pattern, points:[{x,y}] }
      inks: [],    // { id, layerId, color, width, points:[{x,y,p}] }
      pins: [],    // { id, layerId, x, y, text }
      view: { zoom: 0.25, panX: 0, panY: 0 },
      spen: {
        preset: "auto",       // 'auto' | 'spen' | 'touch_pc'
        onlyPenDraw: false,
        airView: true,
        pressureSmooth: true,
        barrelAction: "ortho90",
        aimMode: "auto"       // 'auto' | 'on' | 'off'
      }
    };
  }

  let state = createInitialState();
  let historyStack = [];
  let redoStack = [];
  let isDirty = false;
  let saveTimer = null;
  let lastSavedAt = null;

  // Runtime transient state
  let pdfDoc = null;
  let pdfPage = null;
  let pdfjsReady = false;
  let baseCanvasScale = 1;
  let hiResTimer = null;
  let pdfTextCache = [];
  let searchHits = [];
  let searchIndex = -1;

  let currentTool = "pan"; // default safe pan tool — fixes IMG_0389
  let detectedPen = false;
  let orthoLock = false;
  let snapEnabled = true;
  let selectedId = null; // region id or pin id
  let selectedType = null; // 'region' | 'pin'
  let draftPoints = [];
  let hoverWorld = null;
  let rectStartWorld = null;
  let activePointers = new Map();
  let gestureState = null;
  let cal2PtMode = false;
  let calTargetMm = 98105;
  let toastTimer = null;
  let splitRenderNonce = 0;

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function showToast(msg, ms = 2200) {
    const el = $("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("is-open");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("is-open"), ms);
  }

  function safeLsGet(key) {
    try { return window.localStorage ? window.localStorage.getItem(key) : null; }
    catch (_) { return null; }
  }
  function safeLsSet(key, val) {
    try { if (window.localStorage) window.localStorage.setItem(key, val); return true; }
    catch (_) { return false; }
  }

  function openIdb() {
    return new Promise((resolve, reject) => {
      try {
        if (!window.indexedDB) { reject(new Error("No IndexedDB")); return; }
        const req = window.indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("IDB error"));
      } catch (err) { reject(err); }
    });
  }

  async function savePdfBlob(arrayBuf, name) {
    try {
      const db = await openIdb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).put({ data: arrayBuf, name: name, savedAt: Date.now() }, "current_pdf");
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) { return false; }
  }

  async function loadPdfBlob() {
    try {
      const db = await openIdb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).get("current_pdf");
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (_) { return null; }
  }

  function markDirty(auto = true) {
    isDirty = true;
    const dot = $("saveDot");
    if (dot) { dot.className = "status-dot dot-dirty"; }
    if (auto) {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => persistState(false), 600);
    }
  }

  function persistState(showMsg) {
    const ok = safeLsSet(LS_STATE_KEY, JSON.stringify(state));
    if (ok) {
      isDirty = false;
      lastSavedAt = new Date();
      const dot = $("saveDot");
      if (dot) dot.className = "status-dot dot-saved";
      const info = $("autoSaveInfo");
      if (info) {
        info.textContent = "Đã lưu lúc " + lastSavedAt.toLocaleTimeString("vi-VN") +
          " · " + state.regions.length + " vùng, " + state.inks.length + " nét";
      }
      if (showMsg) showToast("Đã lưu tự động vào trình duyệt");
    } else if (showMsg) {
      showToast("Không lưu được localStorage — hãy xuất file JSON hoặc mã HZN1", 3200);
    }
    return ok;
  }

  function cloneSnapshot() {
    return JSON.stringify({
      activeLayerId: state.activeLayerId,
      nextRegionSeq: state.nextRegionSeq,
      layers: state.layers,
      regions: state.regions,
      inks: state.inks,
      pins: state.pins
    });
  }

  function pushHistory() {
    historyStack.push(cloneSnapshot());
    if (historyStack.length > MAX_UNDO) historyStack.shift();
    redoStack = [];
    updateUndoRedoBtns();
  }

  function applySnapshot(snapStr) {
    const snap = JSON.parse(snapStr);
    state.activeLayerId = snap.activeLayerId;
    state.nextRegionSeq = snap.nextRegionSeq;
    state.layers = snap.layers;
    state.regions = snap.regions;
    state.inks = snap.inks;
    state.pins = snap.pins;
    selectedId = null;
    selectedType = null;
    renderAll();
    markDirty(true);
  }

  function updateUndoRedoBtns() {
    $("btnUndo").disabled = (draftPoints.length === 0 && historyStack.length === 0);
    $("btnRedo").disabled = (redoStack.length === 0);
  }

  function doUndo() {
    if (draftPoints.length > 0) {
      draftPoints.pop();
      if (draftPoints.length === 0) rectStartWorld = null;
      updatePolyBar();
      renderUiSvg();
      updateUndoRedoBtns();
      return;
    }
    if (historyStack.length === 0) return;
    redoStack.push(cloneSnapshot());
    const prev = historyStack.pop();
    applySnapshot(prev);
    updateUndoRedoBtns();
    showToast("Đã hoàn tác");
  }

  function doRedo() {
    if (redoStack.length === 0) return;
    historyStack.push(cloneSnapshot());
    const next = redoStack.pop();
    applySnapshot(next);
    updateUndoRedoBtns();
    showToast("Đã làm lại");
  }

  // =========================================================================
  // 2. GEOMETRY, MATH & UNITS
  // =========================================================================
  function getLayer(id) {
    return state.layers.find((l) => l.id === id) || state.layers[0];
  }

  function screenToWorld(sx, sy) {
    return {
      x: (sx - state.view.panX) / state.view.zoom,
      y: (sy - state.view.panY) / state.view.zoom
    };
  }

  function worldToScreen(wx, wy) {
    return {
      x: wx * state.view.zoom + state.view.panX,
      y: wy * state.view.zoom + state.view.panY
    };
  }

  function stageLocalCoords(clientX, clientY) {
    const r = $("stage").getBoundingClientRect();
    return { x: clientX - r.left, y: clientY - r.top };
  }

  function polyAreaWorld(pts) {
    if (!pts || pts.length < 3) return 0;
    let sum = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      sum += (a.x * b.y - b.x * a.y);
    }
    return Math.abs(sum) * 0.5;
  }

  function polyPerimeterWorld(pts) {
    if (!pts || pts.length < 2) return 0;
    let p = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      p += Math.hypot(b.x - a.x, b.y - a.y);
    }
    return p;
  }

  function worldAreaToM2(areaWorld) {
    const mPerUnit = state.mmPerWorldPx / 1000;
    return areaWorld * mPerUnit * mPerUnit;
  }

  function worldLenToM(lenWorld) {
    return lenWorld * (state.mmPerWorldPx / 1000);
  }

  function polyCentroid(pts) {
    if (!pts || !pts.length) return { x: 0, y: 0 };
    let sx = 0, sy = 0;
    for (const p of pts) { sx += p.x; sy += p.y; }
    return { x: sx / pts.length, y: sy / pts.length };
  }

  function polyBbox(pts) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
  }

  function pointInPolygon(pt, pts) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i].x, yi = pts[i].y;
      const xj = pts[j].x, yj = pts[j].y;
      const intersect = ((yi > pt.y) !== (yj > pt.y)) &&
        (pt.x < (xj - xi) * (pt.y - yi) / ((yj - yi) || 1e-9) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function nearestPointOnSegment(p, a, b) {
    const abx = b.x - a.x, aby = b.y - a.y;
    const lenSq = abx * abx + aby * aby;
    if (lenSq < 1e-6) return { x: a.x, y: a.y };
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq));
    return { x: a.x + t * abx, y: a.y + t * aby };
  }

  function applySnapAndOrtho(wpt, prevPt, forceOrtho) {
    let x = wpt.x, y = wpt.y;
    let snapped = false;

    if (snapEnabled) {
      const tolWorld = 12 / state.view.zoom;
      let bestDist = tolWorld;
      let bestPt = null;
      for (const reg of state.regions) {
        for (const v of reg.points) {
          const d = Math.hypot(v.x - x, v.y - y);
          if (d < bestDist) { bestDist = d; bestPt = { x: v.x, y: v.y }; }
        }
      }
      if (bestPt) {
        x = bestPt.x; y = bestPt.y; snapped = true;
      } else {
        let edgeDist = tolWorld * 0.7;
        for (const reg of state.regions) {
          const pts = reg.points;
          for (let i = 0; i < pts.length; i++) {
            const np = nearestPointOnSegment({ x, y }, pts[i], pts[(i + 1) % pts.length]);
            const d = Math.hypot(np.x - x, np.y - y);
            if (d < edgeDist) { edgeDist = d; bestPt = np; }
          }
        }
        if (bestPt) { x = bestPt.x; y = bestPt.y; snapped = true; }
      }
    }

    if ((orthoLock || forceOrtho) && prevPt) {
      const dx = Math.abs(x - prevPt.x);
      const dy = Math.abs(y - prevPt.y);
      if (dx >= dy) y = prevPt.y;
      else x = prevPt.x;
    }

    return {
      x: Math.max(0, Math.min(state.worldW, x)),
      y: Math.max(0, Math.min(state.worldH, y)),
      snapped
    };
  }

  function simplifyPolyline(pts, tol) {
    if (pts.length <= 2) return pts;
    const sqTol = tol * tol;
    const out = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const prev = out[out.length - 1];
      const dx = pts[i].x - prev.x, dy = pts[i].y - prev.y;
      if (dx * dx + dy * dy >= sqTol) out.push(pts[i]);
    }
    out.push(pts[pts.length - 1]);
    return out;
  }

  function escapeXml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeHtml(str) { return escapeXml(str); }

  function sanitizeFilename(name) {
    return String(name || "layer").replace(/[^\w\-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "layer";
  }

  // =========================================================================
  // 3. PDF.JS LOADER, VECTOR RENDERER & AUTO-CALIBRATION
  // =========================================================================
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = resolve;
      s.onerror = () => reject(new Error("Failed: " + src));
      document.head.appendChild(s);
    });
  }

  async function ensurePdfJs() {
    if (pdfjsReady && window.pdfjsLib) return true;
    for (const cdn of PDFJS_CDNS) {
      try {
        await loadScript(cdn.lib);
        if (window.pdfjsLib) {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = cdn.worker;
          pdfjsReady = true;
          return true;
        }
      } catch (_) { /* try fallback CDN */ }
    }
    return false;
  }

  function drawFallbackCadGrid() {
    const c = $("pdfBaseCanvas");
    const targetScale = Math.min(1, MAX_BASE_CANVAS_DIM / Math.max(state.worldW, state.worldH));
    baseCanvasScale = targetScale;
    c.width = Math.round(state.worldW * targetScale);
    c.height = Math.round(state.worldH * targetScale);
    c.style.width = state.worldW + "px";
    c.style.height = state.worldH + "px";
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, c.width, c.height);

    ctx.save();
    ctx.scale(targetScale, targetScale);
    // Minor grid (100pt)
    ctx.strokeStyle = "#e2e8f0";
    ctx.lineWidth = 1;
    for (let x = 0; x <= state.worldW; x += 100) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, state.worldH); ctx.stroke();
    }
    for (let y = 0; y <= state.worldH; y += 100) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(state.worldW, y); ctx.stroke();
    }
    // Major grid (500pt)
    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = 2;
    for (let x = 0; x <= state.worldW; x += 500) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, state.worldH); ctx.stroke();
    }
    for (let y = 0; y <= state.worldH; y += 500) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(state.worldW, y); ctx.stroke();
    }
    // H2 reference outline
    ctx.strokeStyle = "#64748b";
    ctx.setLineDash([18, 12]);
    ctx.lineWidth = 4;
    ctx.strokeRect(state.h2Bbox.x, state.h2Bbox.y, state.h2Bbox.w, state.h2Bbox.h);
    ctx.setLineDash([]);
    ctx.fillStyle = "#64748b";
    ctx.font = "bold 46px sans-serif";
    ctx.fillText("LƯỚI CAD MẪU (NẠP FILE PDF ĐỂ DỰNG 100% VECTOR)", 220, 320);
    ctx.font = "bold 36px sans-serif";
    ctx.fillText("KHUNG THAM CHIẾU KHỐI H2", state.h2Bbox.x + 28, state.h2Bbox.y + 60);
    ctx.restore();

    const hr = $("pdfHiResCanvas");
    hr.width = 1; hr.height = 1;
    $("emptyBanner").classList.add("is-open");
  }

  async function renderPdfBase() {
    if (!pdfPage) { drawFallbackCadGrid(); return; }
    const vp1 = pdfPage.getViewport({ scale: 1.0 });
    state.worldW = vp1.width;
    state.worldH = vp1.height;

    const maxDim = Math.max(vp1.width, vp1.height);
    baseCanvasScale = Math.min(1.5, MAX_BASE_CANVAS_DIM / maxDim);
    const vp = pdfPage.getViewport({ scale: baseCanvasScale });
    const c = $("pdfBaseCanvas");
    c.width = Math.round(vp.width);
    c.height = Math.round(vp.height);
    c.style.width = vp1.width + "px";
    c.style.height = vp1.height + "px";

    const ctx = c.getContext("2d", { alpha: false });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, c.width, c.height);
    await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
    $("emptyBanner").classList.remove("is-open");
    scheduleHiResRender();
  }

  function scheduleHiResRender() {
    if (!pdfPage) return;
    clearTimeout(hiResTimer);
    hiResTimer = setTimeout(() => renderVisibleHiResTile(), 160);
  }

  let hiResRenderTask = null;
  async function renderVisibleHiResTile() {
    if (!pdfPage) return;
    const hr = $("pdfHiResCanvas");
    const stageRect = $("stage").getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const effectiveScale = state.view.zoom * dpr;

    if (effectiveScale <= baseCanvasScale * 1.15) {
      hr.style.display = "none";
      return;
    }

    if (hiResRenderTask && hiResRenderTask.cancel) {
      try { hiResRenderTask.cancel(); } catch (_) {}
    }

    // Tile size matches stage viewport in CSS pixels, positioned over baseLayerWrap
    const w = Math.max(1, Math.round(stageRect.width * dpr));
    const h = Math.max(1, Math.round(stageRect.height * dpr));
    hr.width = w;
    hr.height = h;
    hr.style.display = "block";
    hr.style.width = (stageRect.width / state.view.zoom) + "px";
    hr.style.height = (stageRect.height / state.view.zoom) + "px";
    hr.style.left = (-state.view.panX / state.view.zoom) + "px";
    hr.style.top = (-state.view.panY / state.view.zoom) + "px";

    const ctx = hr.getContext("2d", { alpha: false });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);

    const vp = pdfPage.getViewport({ scale: 1.0 });
    // hr sits inside baseLayerWrap at (-panX/zoom, -panY/zoom), so its top-left is stage (0,0).
    // Passing full matrix maps PDF pt (wx, wy) directly to canvas px ((wx*zoom + panX)*dpr, (wy*zoom + panY)*dpr).
    const renderCtx = {
      canvasContext: ctx,
      viewport: vp,
      transform: [
        state.view.zoom * dpr, 0,
        0, state.view.zoom * dpr,
        state.view.panX * dpr,
        state.view.panY * dpr
      ]
    };

    try {
      hiResRenderTask = pdfPage.render(renderCtx);
      await hiResRenderTask.promise;
    } catch (_) { /* cancelled */ }
  }

  async function extractPdfTextAndAutoCalibrate() {
    if (!pdfPage) return;
    const tc = await pdfPage.getTextContent();
    const vp = pdfPage.getViewport({ scale: 1.0 });
    pdfTextCache = [];
    for (const item of tc.items) {
      const s = (item.str || "").trim();
      if (!s) continue;
      // Convert PDF coordinates to viewport top-left
      const tx = window.pdfjsLib.Util.transform(vp.transform, item.transform);
      const x = tx[4];
      const y = tx[5];
      pdfTextCache.push({ str: s, x, y, w: item.width || 0, h: Math.abs(item.height || 10) });
    }

    // Detect H2 BBox from X1-*, Y1-*, H2-PC*
    const x1Items = pdfTextCache.filter((t) => /^X1-\d+$/i.test(t.str));
    const y1Items = pdfTextCache.filter((t) => /^Y1-\d+$/i.test(t.str));
    const h2PcItems = pdfTextCache.filter((t) => /^H2-PC/i.test(t.str));

    if (h2PcItems.length >= 4) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const it of [...h2PcItems, ...x1Items, ...y1Items]) {
        if (it.x < minX) minX = it.x;
        if (it.y < minY) minY = it.y;
        if (it.x > maxX) maxX = it.x;
        if (it.y > maxY) maxY = it.y;
      }
      state.h2Bbox = {
        x: Math.max(0, minX - 60),
        y: Math.max(0, minY - 60),
        w: Math.min(state.worldW, (maxX - minX) + 120),
        h: Math.min(state.worldH, (maxY - minY) + 120)
      };
    }

    // Cross-check 3 Horizon canonical pairs
    const findExact = (label) => pdfTextCache.filter((t) => t.str.toUpperCase() === label.toUpperCase());
    const pairs = [];

    const x1_1 = findExact("X1-1")[0];
    const x1_22 = findExact("X1-22")[0];
    if (x1_1 && x1_22) {
      const dist = Math.hypot(x1_22.x - x1_1.x, x1_22.y - x1_1.y);
      if (dist > 100) pairs.push({ label: "X1-1 ↔ X1-22", realMm: 98105, distPt: dist, ratio: 98105 / dist });
    }

    const y1_17 = findExact("Y1-17")[0];
    const y1_1 = findExact("Y1-1")[0];
    if (y1_17 && y1_1) {
      const dist = Math.hypot(y1_1.x - y1_17.x, y1_1.y - y1_17.y);
      if (dist > 100) pairs.push({ label: "Y1-17 ↔ Y1-1", realMm: 71430, distPt: dist, ratio: 71430 / dist });
    }

    const y1List = findExact("Y1");
    const y14List = findExact("Y14");
    if (y1List.length && y14List.length) {
      // Pick pair sharing closest X coordinate
      let best = null;
      for (const a of y1List) {
        for (const b of y14List) {
          const dx = Math.abs(a.x - b.x);
          const dy = Math.abs(a.y - b.y);
          if (dx < 25 && dy > 100 && (!best || dx < best.dx)) {
            best = { dx, dy };
          }
        }
      }
      if (best) pairs.push({ label: "Y14 ↔ Y1", realMm: 73800, distPt: best.dy, ratio: 73800 / best.dy });
    }

    state.autoCalPairs = pairs;
    if (pairs.length > 0) {
      const sorted = pairs.map((p) => p.ratio).sort((a, b) => a - b);
      const med = sorted[Math.floor(sorted.length / 2)];
      const valid = pairs.filter((p) => Math.abs(p.ratio - med) / med <= 0.1);
      const avg = valid.reduce((s, p) => s + p.ratio, 0) / valid.length;
      state.mmPerWorldPx = avg;
      state.scaleSource = "Tự động PDF (" + valid.length + " cặp trục)";
      showToast("Đã tự hiệu chuẩn tỉ lệ: 1pt = " + avg.toFixed(2) + " mm (" + valid.length + " cặp trục)");
    }
    updateScaleStrip();
    renderAutoCalReport();
  }

  function renderAutoCalReport() {
    const box = $("autoCalReport");
    if (!box) return;
    if (!state.autoCalPairs || state.autoCalPairs.length === 0) {
      box.innerHTML = "Đang dùng: <strong>1pt = " + state.mmPerWorldPx.toFixed(4) +
        " mm</strong> (" + escapeHtml(state.scaleSource) + ").";
      return;
    }
    let html = "<strong>Kết quả đối chiếu chéo từ vector PDF:</strong><br>";
    for (const p of state.autoCalPairs) {
      const diffPct = Math.abs(p.ratio - state.mmPerWorldPx) / state.mmPerWorldPx * 100;
      html += "• " + escapeHtml(p.label) + " = " + p.realMm.toLocaleString("vi-VN") +
        " mm / " + p.distPt.toFixed(1) + " pt → <strong>" + p.ratio.toFixed(4) +
        " mm/pt</strong> (lệch " + diffPct.toFixed(2) + "%)<br>";
    }
    html += "<span style='color:#22c55e;'>Hệ số khóa: 1pt = " + state.mmPerWorldPx.toFixed(4) + " mm</span>";
    box.innerHTML = html;
    $("manualMmInput").value = state.mmPerWorldPx.toFixed(4);
  }

  async function handlePdfFile(file) {
    if (!file) return;
    showToast("Đang nạp file PDF vector...", 4000);
    try {
      const okLib = await ensurePdfJs();
      if (!okLib) {
        showToast("Không tải được PDF.js (cần mạng để tải CDN). Kiểm tra kết nối internet.", 4500);
        return;
      }
      const buf = await file.arrayBuffer();
      const loadingTask = window.pdfjsLib.getDocument({ data: buf.slice(0) });
      pdfDoc = await loadingTask.promise;
      pdfPage = await pdfDoc.getPage(1);
      state.pdfName = file.name;
      $("pdfNameChip").textContent = file.name;
      $("pdfNameChip").title = file.name;
      $("btnPdfText").textContent = "Đổi PDF";

      await renderPdfBase();
      await extractPdfTextAndAutoCalibrate();
      await savePdfBlob(buf, file.name);
      zoomFit();
      renderAll();
      markDirty(true);
      showToast("Đã nạp PDF: " + file.name);
    } catch (err) {
      showToast("Lỗi đọc PDF: " + (err && err.message ? err.message : "không xác định"), 4000);
    }
  }

  // =========================================================================
  // 4. VIEWPORT & TRANSFORM
  // =========================================================================
  function applyViewTransform() {
    const wrap = $("baseLayerWrap");
    wrap.style.transform = "translate(" + state.view.panX + "px, " + state.view.panY + "px) scale(" + state.view.zoom + ")";
    $("zoomReadout").textContent = Math.round(state.view.zoom * 100) + "%";
    renderOverlaySvg();
    renderUiSvg();
    updateLoupe();
    scheduleHiResRender();
  }

  function zoomAt(screenX, screenY, factor) {
    const oldZoom = state.view.zoom;
    const newZoom = Math.max(0.08, Math.min(8, oldZoom * factor));
    const wx = (screenX - state.view.panX) / oldZoom;
    const wy = (screenY - state.view.panY) / oldZoom;
    state.view.zoom = newZoom;
    state.view.panX = screenX - wx * newZoom;
    state.view.panY = screenY - wy * newZoom;
    applyViewTransform();
  }

  function zoomToWorldBox(box, padPx = 16) {
    const r = $("stage").getBoundingClientRect();
    const availW = Math.max(40, r.width - padPx * 2);
    const availH = Math.max(40, r.height - padPx * 2);
    const z = Math.max(0.08, Math.min(6, Math.min(availW / box.w, availH / box.h)));
    state.view.zoom = z;
    state.view.panX = (r.width - box.w * z) * 0.5 - box.x * z;
    state.view.panY = (r.height - box.h * z) * 0.5 - box.y * z;
    applyViewTransform();
  }

  function zoomFit() {
    zoomToWorldBox({ x: 0, y: 0, w: state.worldW, h: state.worldH }, 12);
  }

  function zoomH2() {
    zoomToWorldBox(state.h2Bbox, 18);
    showToast("Đã zoom tới Khối H2");
  }

  function updateScaleStrip() {
    $("scaleLabel").textContent = "Tỉ lệ: 1pt = " + state.mmPerWorldPx.toFixed(2) + " mm (" + state.scaleSource + ")";
  }

  // =========================================================================
  // 5. SVG OVERLAY RENDERING (HATCH PATTERNS, REGIONS, INK, PINS, LABELS)
  // =========================================================================
  function buildSvgPatternDefs(layers) {
    let defs = "<defs>";
    for (const l of layers) {
      const col = l.color;
      const safeId = escapeXml(l.id);
      defs +=
        '<pattern id="pat_' + safeId + '_hatch45" patternUnits="userSpaceOnUse" width="16" height="16" patternTransform="rotate(45)">' +
          '<rect width="16" height="16" fill="' + col + '" fill-opacity="0.18"/>' +
          '<line x1="0" y1="0" x2="0" y2="16" stroke="' + col + '" stroke-width="5" stroke-opacity="0.72"/>' +
        '</pattern>' +
        '<pattern id="pat_' + safeId + '_hatch135" patternUnits="userSpaceOnUse" width="16" height="16" patternTransform="rotate(135)">' +
          '<rect width="16" height="16" fill="' + col + '" fill-opacity="0.18"/>' +
          '<line x1="0" y1="0" x2="0" y2="16" stroke="' + col + '" stroke-width="5" stroke-opacity="0.72"/>' +
        '</pattern>' +
        '<pattern id="pat_' + safeId + '_cross" patternUnits="userSpaceOnUse" width="18" height="18">' +
          '<rect width="18" height="18" fill="' + col + '" fill-opacity="0.12"/>' +
          '<path d="M0,0 L18,18 M18,0 L0,18" stroke="' + col + '" stroke-width="2.5" stroke-opacity="0.72"/>' +
        '</pattern>' +
        '<pattern id="pat_' + safeId + '_dots" patternUnits="userSpaceOnUse" width="16" height="16">' +
          '<rect width="16" height="16" fill="' + col + '" fill-opacity="0.12"/>' +
          '<circle cx="8" cy="8" r="3.4" fill="' + col + '" fill-opacity="0.78"/>' +
        '</pattern>';
    }
    defs += "</defs>";
    return defs;
  }

  function fillAttrFor(layer, patternKey) {
    const pat = patternKey || layer.pattern || "solid";
    if (pat === "none") return { fill: "none", fillOpacity: 0 };
    if (pat === "solid") return { fill: layer.color, fillOpacity: layer.opacity };
    return { fill: "url(#pat_" + escapeXml(layer.id) + "_" + pat + ")", fillOpacity: Math.min(1, layer.opacity + 0.35) };
  }

  function renderOverlaySvg() {
    const svg = $("overlaySvg");
    svg.setAttribute("class", (state.blendMode === "screen" || state.darkCad) ? "blend-screen" : "blend-multiply");

    const layerMap = new Map(state.layers.map((l) => [l.id, l]));
    let html = buildSvgPatternDefs(state.layers);
    html += '<g transform="translate(' + state.view.panX + ',' + state.view.panY + ') scale(' + state.view.zoom + ')">';

    for (const reg of state.regions) {
      const layer = layerMap.get(reg.layerId);
      if (!layer || !layer.visible || !reg.points || reg.points.length < 3) continue;
      const ptsStr = reg.points.map((p) => p.x.toFixed(1) + "," + p.y.toFixed(1)).join(" ");
      const f = fillAttrFor(layer, reg.pattern);
      html += '<polygon points="' + ptsStr + '" fill="' + f.fill + '" fill-opacity="' + f.fillOpacity +
        '" stroke="' + layer.color + '" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>';
    }

    // Handwritten / Freehand inks
    for (const ink of state.inks) {
      const layer = layerMap.get(ink.layerId);
      if (!layer || !layer.visible || !ink.points || ink.points.length < 2) continue;
      if (state.spen.pressureSmooth && ink.points.some((p) => p.p && Math.abs(p.p - 0.5) > 0.05)) {
        // Variable width segments
        for (let i = 0; i < ink.points.length - 1; i++) {
          const a = ink.points[i], b = ink.points[i + 1];
          const pr = ((a.p || 0.5) + (b.p || 0.5)) * 0.5;
          const sw = Math.max(1, (ink.width || 6) * (0.4 + pr * 1.4));
          html += '<line x1="' + a.x.toFixed(1) + '" y1="' + a.y.toFixed(1) +
            '" x2="' + b.x.toFixed(1) + '" y2="' + b.y.toFixed(1) +
            '" stroke="' + escapeXml(ink.color || layer.color) + '" stroke-width="' + sw.toFixed(1) +
            '" stroke-linecap="round" stroke-opacity="' + Math.min(1, layer.opacity + 0.45) + '"/>';
        }
      } else {
        const d = ink.points.map((p, i) => (i === 0 ? "M" : "L") + p.x.toFixed(1) + "," + p.y.toFixed(1)).join(" ");
        html += '<path d="' + d + '" fill="none" stroke="' + escapeXml(ink.color || layer.color) +
          '" stroke-width="' + (ink.width || 6) + '" stroke-linecap="round" stroke-linejoin="round" stroke-opacity="' +
          Math.min(1, layer.opacity + 0.45) + '"/>';
      }
    }

    html += "</g>";
    svg.innerHTML = html;
  }

  function renderUiSvg() {
    const svg = $("uiSvg");
    const layerMap = new Map(state.layers.map((l) => [l.id, l]));
    let html = "";

    // Labels (OFF by default — fixes IMG_0392!)
    if (state.labelMode !== "off") {
      for (const reg of state.regions) {
        const layer = layerMap.get(reg.layerId);
        if (!layer || !layer.visible || reg.points.length < 3) continue;
        const bb = polyBbox(reg.points);
        const sw = bb.w * state.view.zoom;
        const sh = bb.h * state.view.zoom;
        if (state.labelMode === "compact" && (sw < 54 || sh < 28)) continue;
        const c = worldToScreen(polyCentroid(reg.points).x, polyCentroid(reg.points).y);
        const area = worldAreaToM2(polyAreaWorld(reg.points));
        const txt = state.labelMode === "full"
          ? reg.name + " · " + area.toFixed(1) + " m²"
          : area.toFixed(1) + " m²";
        const w = Math.max(40, txt.length * 6.5 + 10);
        html += '<g transform="translate(' + c.x.toFixed(1) + ',' + c.y.toFixed(1) + ')">' +
          '<rect x="' + (-w / 2).toFixed(1) + '" y="-10" width="' + w.toFixed(1) + '" height="19" rx="5" fill="rgba(15,23,42,0.82)" stroke="' + layer.color + '" stroke-width="1"/>' +
          '<text x="0" y="3" text-anchor="middle" fill="#fff" font-size="10.5" font-weight="600" font-family="sans-serif">' + escapeXml(txt) + '</text>' +
        '</g>';
      }
    }

    // Text Pins
    for (const pin of state.pins) {
      const layer = layerMap.get(pin.layerId);
      if (!layer || !layer.visible) continue;
      const s = worldToScreen(pin.x, pin.y);
      const isSel = (selectedType === "pin" && selectedId === pin.id);
      const w = Math.min(200, Math.max(44, pin.text.length * 6.6 + 16));
      html += '<g transform="translate(' + s.x.toFixed(1) + ',' + s.y.toFixed(1) + ')">' +
        '<rect x="0" y="-22" width="' + w.toFixed(1) + '" height="22" rx="6" fill="' + (isSel ? "#0284c7" : "#0f172a") +
        '" fill-opacity="0.92" stroke="' + layer.color + '" stroke-width="' + (isSel ? 2.5 : 1.5) + '"/>' +
        '<circle cx="0" cy="0" r="4" fill="' + layer.color + '" stroke="#fff" stroke-width="1.2"/>' +
        '<text x="8" y="-7" fill="#fff" font-size="11" font-weight="600" font-family="sans-serif">' + escapeXml(pin.text.slice(0, 32)) + '</text>' +
      '</g>';
    }

    // Selected Region Vertex Editor Handles
    if (selectedType === "region" && selectedId) {
      const reg = state.regions.find((r) => r.id === selectedId);
      if (reg) {
        const ptsS = reg.points.map((p) => worldToScreen(p.x, p.y));
        const dStr = ptsS.map((p, i) => (i === 0 ? "M" : "L") + p.x.toFixed(1) + "," + p.y.toFixed(1)).join(" ") + " Z";
        html += '<path d="' + dStr + '" fill="none" stroke="#38bdf8" stroke-width="2.5" stroke-dasharray="6 4"/>';
        // Midpoint + handles
        for (let i = 0; i < ptsS.length; i++) {
          const a = ptsS[i], b = ptsS[(i + 1) % ptsS.length];
          if (Math.hypot(b.x - a.x, b.y - a.y) > 36) {
            const mx = (a.x + b.x) * 0.5, my = (a.y + b.y) * 0.5;
            html += '<circle cx="' + mx.toFixed(1) + '" cy="' + my.toFixed(1) + '" r="6" fill="#0f172a" stroke="#38bdf8" stroke-width="1.5"/>' +
              '<text x="' + mx.toFixed(1) + '" y="' + (my + 3.5).toFixed(1) + '" text-anchor="middle" fill="#38bdf8" font-size="11" font-weight="700">+</text>';
          }
        }
        // Vertex handles
        for (const p of ptsS) {
          html += '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="8" fill="#ffffff" stroke="#0284c7" stroke-width="2.5"/>';
        }
      }
    }

    // PDF Text Search Highlights
    if (searchHits.length > 0) {
      searchHits.forEach((h, idx) => {
        const s = worldToScreen(h.x, h.y);
        const isCur = idx === searchIndex;
        html += '<circle cx="' + s.x.toFixed(1) + '" cy="' + s.y.toFixed(1) + '" r="' + (isCur ? 18 : 11) +
          '" fill="' + (isCur ? "rgba(239,68,68,0.28)" : "rgba(245,158,11,0.22)") +
          '" stroke="' + (isCur ? "#ef4444" : "#f59e0b") + '" stroke-width="2.5"/>';
      });
    }

    // Active Draft Polygon / Rect / Measure / Lasso
    const activeLayer = getLayer(state.activeLayerId);
    if (draftPoints.length > 0) {
      const ptsS = draftPoints.map((p) => worldToScreen(p.x, p.y));
      const strokeCol = currentTool === "measure" ? "#ef4444" : (activeLayer ? activeLayer.color : "#38bdf8");

      if (currentTool === "rect" && draftPoints.length === 1 && hoverWorld) {
        const b = worldToScreen(hoverWorld.x, hoverWorld.y);
        const a = ptsS[0];
        const rx = Math.min(a.x, b.x), ry = Math.min(a.y, b.y);
        const rw = Math.abs(b.x - a.x), rh = Math.abs(b.y - a.y);
        html += '<rect x="' + rx.toFixed(1) + '" y="' + ry.toFixed(1) + '" width="' + rw.toFixed(1) +
          '" height="' + rh.toFixed(1) + '" fill="' + strokeCol + '" fill-opacity="0.22" stroke="' + strokeCol +
          '" stroke-width="2" stroke-dasharray="5 4"/>';
      } else {
        const dStr = ptsS.map((p, i) => (i === 0 ? "M" : "L") + p.x.toFixed(1) + "," + p.y.toFixed(1)).join(" ");
        html += '<path d="' + dStr + '" fill="' + (currentTool === "measure" ? "none" : strokeCol) +
          '" fill-opacity="0.18" stroke="' + strokeCol + '" stroke-width="2.4" stroke-linejoin="round"/>';
        if (hoverWorld && (currentTool === "polygon" || currentTool === "measure")) {
          const last = ptsS[ptsS.length - 1];
          const cur = worldToScreen(hoverWorld.x, hoverWorld.y);
          html += '<line x1="' + last.x.toFixed(1) + '" y1="' + last.y.toFixed(1) +
            '" x2="' + cur.x.toFixed(1) + '" y2="' + cur.y.toFixed(1) +
            '" stroke="' + strokeCol + '" stroke-width="1.8" stroke-dasharray="5 4"/>';
        }
      }

      if (currentTool !== "lasso" && currentTool !== "ink") {
        ptsS.forEach((p, idx) => {
          html += '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + (idx === 0 ? 9 : 6) +
            '" fill="' + (idx === 0 ? "#22c55e" : "#ffffff") + '" stroke="' + strokeCol + '" stroke-width="2"/>';
        });
      }

      // Live Measure segment length readout
      if (currentTool === "measure" && draftPoints.length >= 2) {
        const totalM = worldLenToM(polyPerimeterWorld(draftPoints) -
          Math.hypot(draftPoints[0].x - draftPoints[draftPoints.length - 1].x, draftPoints[0].y - draftPoints[draftPoints.length - 1].y));
        const lastS = ptsS[ptsS.length - 1];
        html += '<rect x="' + (lastS.x + 8).toFixed(1) + '" y="' + (lastS.y - 24).toFixed(1) +
          '" width="104" height="20" rx="5" fill="rgba(15,23,42,0.9)" stroke="#ef4444"/>' +
          '<text x="' + (lastS.x + 14).toFixed(1) + '" y="' + (lastS.y - 10).toFixed(1) +
          '" fill="#fff" font-size="11" font-weight="700">' + totalM.toFixed(2) + ' m</text>';
      }
    }

    // Air View hover preview dot (S Pen or mouse)
    if (hoverWorld && (detectedPen || state.spen.preset === "spen" || !isTouchCrosshairActive()) && currentTool !== "pan") {
      const s = worldToScreen(hoverWorld.x, hoverWorld.y);
      html += '<circle cx="' + s.x.toFixed(1) + '" cy="' + s.y.toFixed(1) + '" r="' + (hoverWorld.snapped ? 8 : 4) +
        '" fill="' + (hoverWorld.snapped ? "rgba(34,197,94,0.35)" : "none") +
        '" stroke="' + (hoverWorld.snapped ? "#22c55e" : "#0284c7") + '" stroke-width="1.8"/>';
    }

    svg.innerHTML = html;
  }

  function isTouchCrosshairActive() {
    const drawTools = ["polygon", "rect", "measure"];
    if (!drawTools.includes(currentTool) && !cal2PtMode) return false;
    if (state.spen.aimMode === "on") return true;
    if (state.spen.aimMode === "off") return false;
    if (state.spen.preset === "spen") return false;
    if (detectedPen && state.spen.preset === "auto") return false;
    return window.innerWidth <= 900 || ("ontouchstart" in window && navigator.maxTouchPoints > 0);
  }

  function updateCrosshairUi() {
    const on = isTouchCrosshairActive();
    $("crosshairOverlay").classList.toggle("is-open", on);
    $("loupeWrap").classList.toggle("is-open", on);
    $("aimActionBar").classList.toggle("is-open", on && draftPoints.length === 0 && !selectedId);
    if (on) {
      updateHoverFromCenter();
      updateLoupe();
    }
  }

  function updateHoverFromCenter() {
    const r = $("stage").getBoundingClientRect();
    const raw = screenToWorld(r.width * 0.5, r.height * 0.5);
    const prev = draftPoints.length > 0 ? draftPoints[draftPoints.length - 1] : null;
    hoverWorld = applySnapAndOrtho(raw, prev, false);
    $("coordLabel").textContent = "X: " + worldLenToM(hoverWorld.x).toFixed(1) + " m · Y: " + worldLenToM(hoverWorld.y).toFixed(1) + " m";
  }

  function updateLoupe() {
    if (!$("loupeWrap").classList.contains("is-open")) return;
    const loupe = $("loupeCanvas");
    const ctx = loupe.getContext("2d");
    const size = 108;
    ctx.fillStyle = state.darkCad ? "#0a0f18" : "#ffffff";
    ctx.fillRect(0, 0, size, size);

    const r = $("stage").getBoundingClientRect();
    const cx = r.width * 0.5;
    const cy = r.height * 0.5;
    const wCenter = screenToWorld(cx, cy);
    const mag = 3;
    const srcW = (size / (state.view.zoom * mag)) * baseCanvasScale;
    const srcH = (size / (state.view.zoom * mag)) * baseCanvasScale;
    const sx = wCenter.x * baseCanvasScale - srcW * 0.5;
    const sy = wCenter.y * baseCanvasScale - srcH * 0.5;

    try {
      ctx.drawImage($("pdfBaseCanvas"), sx, sy, srcW, srcH, 0, 0, size, size);
    } catch (_) {}

    // Reticle inside loupe
    ctx.strokeStyle = "#ef4444";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(size * 0.5 - 12, size * 0.5); ctx.lineTo(size * 0.5 + 12, size * 0.5);
    ctx.moveTo(size * 0.5, size * 0.5 - 12); ctx.lineTo(size * 0.5, size * 0.5 + 12);
    ctx.stroke();
  }

  // =========================================================================
  // 6. POINTER EVENTS & S PEN (GALAXY NOTE 10+)
  // =========================================================================
  function shouldIgnoreTouchForDraw(e) {
    if (e.pointerType !== "touch") return false;
    if (state.spen.preset === "spen") return true;
    if (state.spen.preset === "touch_pc") return false;
    return state.spen.onlyPenDraw || (detectedPen && state.spen.preset === "auto");
  }

  function isBarrelPressed(e) {
    return (e.pointerType === "pen") && (((e.buttons || 0) & 32) === 32 || e.button === 5);
  }

  function commitPoint(wpt) {
    if (cal2PtMode) {
      draftPoints.push({ x: wpt.x, y: wpt.y });
      if (draftPoints.length === 2) {
        const dist = Math.hypot(draftPoints[1].x - draftPoints[0].x, draftPoints[1].y - draftPoints[0].y);
        if (dist > 5) {
          state.mmPerWorldPx = calTargetMm / dist;
          state.scaleSource = "Hiệu chuẩn 2 điểm (" + calTargetMm.toLocaleString("vi-VN") + " mm)";
          updateScaleStrip();
          markDirty(true);
          showToast("Đã hiệu chuẩn: 1pt = " + state.mmPerWorldPx.toFixed(4) + " mm");
        }
        draftPoints = [];
        cal2PtMode = false;
        setTool("pan");
      } else {
        showToast("Đã chốt điểm 1 — chọn điểm thứ 2");
        updatePolyBar();
        renderUiSvg();
      }
      return;
    }

    if (currentTool === "polygon") {
      if (draftPoints.length >= 3) {
        const firstS = worldToScreen(draftPoints[0].x, draftPoints[0].y);
        const curS = worldToScreen(wpt.x, wpt.y);
        if (Math.hypot(curS.x - firstS.x, curS.y - firstS.y) < 22) {
          finishPolygon();
          return;
        }
      }
      draftPoints.push({ x: wpt.x, y: wpt.y });
      updatePolyBar();
      renderUiSvg();
      updateUndoRedoBtns();
      return;
    }

    if (currentTool === "rect") {
      if (!rectStartWorld) {
        rectStartWorld = { x: wpt.x, y: wpt.y };
        draftPoints = [{ x: wpt.x, y: wpt.y }];
        updatePolyBar();
        renderUiSvg();
      } else {
        const p1 = rectStartWorld;
        const p2 = wpt;
        if (Math.abs(p2.x - p1.x) > 3 && Math.abs(p2.y - p1.y) > 3) {
          createRegion([
            { x: p1.x, y: p1.y },
            { x: p2.x, y: p1.y },
            { x: p2.x, y: p2.y },
            { x: p1.x, y: p2.y }
          ]);
        }
        rectStartWorld = null;
        draftPoints = [];
        updatePolyBar();
        renderUiSvg();
      }
      return;
    }

    if (currentTool === "measure") {
      draftPoints.push({ x: wpt.x, y: wpt.y });
      updatePolyBar();
      renderUiSvg();
      return;
    }
  }

  function createRegion(pts) {
    if (!pts || pts.length < 3) return;
    pushHistory();
    const reg = {
      id: "reg_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
      name: "Vùng " + state.nextRegionSeq++,
      layerId: state.activeLayerId,
      pattern: state.autoFill ? state.activePattern : "none",
      points: pts.map((p) => ({ x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 }))
    };
    state.regions.push(reg);
    renderOverlaySvg();
    renderUiSvg();
    renderColorRow();
    markDirty(true);
    const area = worldAreaToM2(polyAreaWorld(reg.points));
    showToast("Đã tạo " + reg.name + " (" + area.toFixed(1) + " m²)");
  }

  function finishPolygon() {
    if (draftPoints.length < 3) {
      showToast("Cần ít nhất 3 điểm để khép vùng");
      return;
    }
    const pts = draftPoints.slice();
    draftPoints = [];
    rectStartWorld = null;
    createRegion(pts);
    updatePolyBar();
    updateUndoRedoBtns();
  }

  function hitTestRegion(wpt) {
    for (let i = state.regions.length - 1; i >= 0; i--) {
      const reg = state.regions[i];
      const layer = getLayer(reg.layerId);
      if (!layer || !layer.visible) continue;
      if (pointInPolygon(wpt, reg.points)) return reg;
    }
    return null;
  }

  function hitTestPin(spt) {
    for (let i = state.pins.length - 1; i >= 0; i--) {
      const pin = state.pins[i];
      const layer = getLayer(pin.layerId);
      if (!layer || !layer.visible) continue;
      const ps = worldToScreen(pin.x, pin.y);
      if (spt.x >= ps.x - 10 && spt.x <= ps.x + 180 && spt.y >= ps.y - 28 && spt.y <= ps.y + 10) return pin;
    }
    return null;
  }

  function bindStageEvents() {
    const stage = $("stage");

    stage.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "pen") {
        detectedPen = true;
        updateSpenBadge();
        updateCrosshairUi();
      }
      stage.setPointerCapture(e.pointerId);
      const spt = stageLocalCoords(e.clientX, e.clientY);
      activePointers.set(e.pointerId, { x: spt.x, y: spt.y, type: e.pointerType });

      // Barrel button shortcuts on S Pen
      if (isBarrelPressed(e)) {
        if (state.spen.barrelAction === "undo") { doUndo(); return; }
        if (state.spen.barrelAction === "erase") {
          const hit = hitTestRegion(screenToWorld(spt.x, spt.y));
          if (hit) {
            pushHistory();
            state.regions = state.regions.filter((r) => r.id !== hit.id);
            renderOverlaySvg(); renderUiSvg(); renderColorRow(); markDirty(true);
            showToast("Tẩy nhanh: đã xóa " + hit.name);
          }
          return;
        }
      }

      // Two-finger pinch/pan always works in every tool
      if (activePointers.size === 2) {
        const pts = Array.from(activePointers.values());
        const midX = (pts[0].x + pts[1].x) * 0.5;
        const midY = (pts[0].y + pts[1].y) * 0.5;
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
        gestureState = {
          mode: "pinch",
          startZoom: state.view.zoom,
          startPanX: state.view.panX,
          startPanY: state.view.panY,
          startMidX: midX,
          startMidY: midY,
          startDist: dist
        };
        return;
      }

      const wRaw = screenToWorld(spt.x, spt.y);
      const touchAsPan = shouldIgnoreTouchForDraw(e);

      // Force Pan when tool=pan OR palm-rejection active on touch
      if (currentTool === "pan" || (touchAsPan && !cal2PtMode)) {
        gestureState = { mode: "pan", startX: spt.x, startY: spt.y, panX0: state.view.panX, panY0: state.view.panY };
        stage.classList.add("tool-panning");
        return;
      }

      // Touch crosshair mode drags canvas instead of accidentally dropping points!
      if (isTouchCrosshairActive() && e.pointerType === "touch") {
        gestureState = { mode: "pan", startX: spt.x, startY: spt.y, panX0: state.view.panX, panY0: state.view.panY };
        stage.classList.add("tool-panning");
        return;
      }

      if (currentTool === "lasso" || currentTool === "ink") {
        const pVal = (e.pointerType === "pen" && e.pressure > 0) ? e.pressure : 0.5;
        draftPoints = [{ x: wRaw.x, y: wRaw.y, p: pVal }];
        gestureState = { mode: currentTool, pointerId: e.pointerId };
        renderUiSvg();
        return;
      }

      if (currentTool === "bucket") {
        const reg = hitTestRegion(wRaw);
        if (reg) {
          pushHistory();
          reg.layerId = state.activeLayerId;
          reg.pattern = state.activePattern;
          renderOverlaySvg(); renderUiSvg(); renderColorRow(); markDirty(true);
          showToast("Đã tô " + reg.name + " → " + getLayer(reg.layerId).name);
        } else {
          showToast("Chạm vào bên trong một vùng đã vẽ để tô màu");
        }
        return;
      }

      if (currentTool === "text") {
        const existingPin = hitTestPin(spt);
        if (existingPin) {
          const nv = window.prompt("Sửa nội dung ghi chú (để trống để xóa):", existingPin.text);
          if (nv !== null) {
            pushHistory();
            if (!nv.trim()) state.pins = state.pins.filter((p) => p.id !== existingPin.id);
            else existingPin.text = nv.trim();
            renderUiSvg(); markDirty(true);
          }
          return;
        }
        const txt = window.prompt("Nhập nội dung ghim công trường:");
        if (txt && txt.trim()) {
          pushHistory();
          state.pins.push({
            id: "pin_" + Date.now(),
            layerId: state.activeLayerId,
            x: wRaw.x, y: wRaw.y,
            text: txt.trim()
          });
          renderUiSvg(); markDirty(true);
        }
        return;
      }

      if (currentTool === "edit") {
        // 1) Check selected region vertex drag / midpoint insert
        if (selectedType === "region" && selectedId) {
          const reg = state.regions.find((r) => r.id === selectedId);
          if (reg) {
            for (let i = 0; i < reg.points.length; i++) {
              const vs = worldToScreen(reg.points[i].x, reg.points[i].y);
              if (Math.hypot(spt.x - vs.x, spt.y - vs.y) < 16) {
                pushHistory();
                gestureState = { mode: "dragVertex", regId: reg.id, vIdx: i };
                return;
              }
            }
            for (let i = 0; i < reg.points.length; i++) {
              const a = worldToScreen(reg.points[i].x, reg.points[i].y);
              const b = worldToScreen(reg.points[(i + 1) % reg.points.length].x, reg.points[(i + 1) % reg.points.length].y);
              const mx = (a.x + b.x) * 0.5, my = (a.y + b.y) * 0.5;
              if (Math.hypot(b.x - a.x, b.y - a.y) > 36 && Math.hypot(spt.x - mx, spt.y - my) < 13) {
                pushHistory();
                const np = screenToWorld(mx, my);
                reg.points.splice(i + 1, 0, np);
                gestureState = { mode: "dragVertex", regId: reg.id, vIdx: i + 1 };
                renderOverlaySvg(); renderUiSvg(); markDirty(true);
                return;
              }
            }
          }
        }
        // 2) Pin drag / select
        const pin = hitTestPin(spt);
        if (pin) {
          selectedId = pin.id; selectedType = "pin";
          gestureState = { mode: "dragPin", pinId: pin.id, dx: pin.x - wRaw.x, dy: pin.y - wRaw.y };
          updateSelectionBar(); renderUiSvg();
          return;
        }
        // 3) Select region
        const reg = hitTestRegion(wRaw);
        if (reg) {
          selectedId = reg.id; selectedType = "region";
          updateSelectionBar(); renderUiSvg();
        } else {
          selectedId = null; selectedType = null;
          updateSelectionBar(); renderUiSvg();
          gestureState = { mode: "pan", startX: spt.x, startY: spt.y, panX0: state.view.panX, panY0: state.view.panY };
        }
        return;
      }

      // Direct mouse/pen drawing for polygon / rect / measure
      const prev = draftPoints.length > 0 ? draftPoints[draftPoints.length - 1] : null;
      const forceOrtho = e.shiftKey || (isBarrelPressed(e) && state.spen.barrelAction === "ortho90");
      const pt = applySnapAndOrtho(wRaw, prev, forceOrtho);
      hoverWorld = pt;
      commitPoint(pt);
    });

    stage.addEventListener("pointermove", (e) => {
      const spt = stageLocalCoords(e.clientX, e.clientY);
      if (e.pointerType === "pen") {
        detectedPen = true;
      }
      if (activePointers.has(e.pointerId)) {
        activePointers.set(e.pointerId, { x: spt.x, y: spt.y, type: e.pointerType });
      }

      if (gestureState && gestureState.mode === "pinch" && activePointers.size >= 2) {
        const pts = Array.from(activePointers.values());
        const midX = (pts[0].x + pts[1].x) * 0.5;
        const midY = (pts[0].y + pts[1].y) * 0.5;
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
        const newZoom = Math.max(0.08, Math.min(8, gestureState.startZoom * (dist / gestureState.startDist)));
        const wx = (gestureState.startMidX - gestureState.startPanX) / gestureState.startZoom;
        const wy = (gestureState.startMidY - gestureState.startPanY) / gestureState.startZoom;
        state.view.zoom = newZoom;
        state.view.panX = midX - wx * newZoom;
        state.view.panY = midY - wy * newZoom;
        if (isTouchCrosshairActive()) updateHoverFromCenter();
        applyViewTransform();
        return;
      }

      if (gestureState && gestureState.mode === "pan") {
        state.view.panX = gestureState.panX0 + (spt.x - gestureState.startX);
        state.view.panY = gestureState.panY0 + (spt.y - gestureState.startY);
        if (isTouchCrosshairActive()) updateHoverFromCenter();
        applyViewTransform();
        return;
      }

      const wRaw = screenToWorld(spt.x, spt.y);
      $("coordLabel").textContent = "X: " + worldLenToM(wRaw.x).toFixed(1) + " m · Y: " + worldLenToM(wRaw.y).toFixed(1) + " m";

      if (gestureState && gestureState.mode === "dragVertex") {
        const reg = state.regions.find((r) => r.id === gestureState.regId);
        if (reg) {
          const snapped = applySnapAndOrtho(wRaw, null, false);
          reg.points[gestureState.vIdx] = { x: snapped.x, y: snapped.y };
          renderOverlaySvg(); renderUiSvg(); updateSelectionBar(); markDirty(true);
        }
        return;
      }

      if (gestureState && gestureState.mode === "dragPin") {
        const pin = state.pins.find((p) => p.id === gestureState.pinId);
        if (pin) {
          pin.x = wRaw.x + gestureState.dx;
          pin.y = wRaw.y + gestureState.dy;
          renderUiSvg(); markDirty(true);
        }
        return;
      }

      if (gestureState && (gestureState.mode === "lasso" || gestureState.mode === "ink")) {
        const events = (state.spen.pressureSmooth && e.getCoalescedEvents) ? e.getCoalescedEvents() : [e];
        for (const ev of events) {
          const cs = stageLocalCoords(ev.clientX, ev.clientY);
          const cw = screenToWorld(cs.x, cs.y);
          const pVal = (ev.pointerType === "pen" && ev.pressure > 0) ? ev.pressure : 0.5;
          draftPoints.push({ x: cw.x, y: cw.y, p: pVal });
        }
        renderUiSvg();
        return;
      }

      // Air View hover / mouse rubberband preview
      if ((state.spen.airView || e.pointerType === "mouse") && !isTouchCrosshairActive()) {
        const prev = draftPoints.length > 0 ? draftPoints[draftPoints.length - 1] : null;
        const forceOrtho = e.shiftKey || (isBarrelPressed(e) && state.spen.barrelAction === "ortho90");
        hoverWorld = applySnapAndOrtho(wRaw, prev, forceOrtho);
        if (draftPoints.length > 0 || currentTool !== "pan") renderUiSvg();
      }
    });

    const endPointer = (e) => {
      activePointers.delete(e.pointerId);
      stage.classList.remove("tool-panning");
      if (!gestureState) return;

      if (gestureState.mode === "lasso") {
        const simplified = simplifyPolyline(draftPoints, 4 / state.view.zoom);
        draftPoints = [];
        if (simplified.length >= 3) createRegion(simplified);
        renderUiSvg();
      } else if (gestureState.mode === "ink") {
        const simplified = simplifyPolyline(draftPoints, 1.8 / state.view.zoom);
        draftPoints = [];
        if (simplified.length >= 2) {
          pushHistory();
          const lay = getLayer(state.activeLayerId);
          state.inks.push({
            id: "ink_" + Date.now(),
            layerId: lay.id,
            color: lay.color,
            width: Math.max(2, 6 / Math.sqrt(Math.max(0.2, state.view.zoom))),
            points: simplified.map((p) => ({
              x: Math.round(p.x * 10) / 10,
              y: Math.round(p.y * 10) / 10,
              p: Math.round((p.p || 0.5) * 100) / 100
            }))
          });
          renderOverlaySvg(); renderUiSvg(); markDirty(true);
        }
      }
      if (activePointers.size === 0) gestureState = null;
    };

    stage.addEventListener("pointerup", endPointer);
    stage.addEventListener("pointercancel", endPointer);

    // Wheel zoom on PC
    stage.addEventListener("wheel", (e) => {
      e.preventDefault();
      const spt = stageLocalCoords(e.clientX, e.clientY);
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      zoomAt(spt.x, spt.y, factor);
    }, { passive: false });

    // Double-click finishes polygon or deletes vertex in edit mode
    stage.addEventListener("dblclick", (e) => {
      if (currentTool === "polygon" && draftPoints.length >= 3) {
        finishPolygon();
      } else if (currentTool === "edit" && selectedType === "region" && selectedId) {
        const reg = state.regions.find((r) => r.id === selectedId);
        if (reg && reg.points.length > 3) {
          const spt = stageLocalCoords(e.clientX, e.clientY);
          for (let i = 0; i < reg.points.length; i++) {
            const vs = worldToScreen(reg.points[i].x, reg.points[i].y);
            if (Math.hypot(spt.x - vs.x, spt.y - vs.y) < 16) {
              pushHistory();
              reg.points.splice(i, 1);
              renderOverlaySvg(); renderUiSvg(); updateSelectionBar(); markDirty(true);
              showToast("Đã xóa đỉnh");
              return;
            }
          }
        }
      }
    });
  }

  // =========================================================================
  // 7. UI CONTROLS, TOOLBARS & MODALS
  // =========================================================================
  function setTool(tool) {
    currentTool = tool;
    draftPoints = [];
    rectStartWorld = null;
    if (tool !== "edit") { selectedId = null; selectedType = null; }
    document.querySelectorAll(".tool-btn").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.tool === tool);
    });
    const stage = $("stage");
    stage.classList.remove("tool-draw", "tool-bucket", "tool-edit");
    if (["polygon", "rect", "lasso", "ink", "measure", "text"].includes(tool)) stage.classList.add("tool-draw");
    if (tool === "bucket") stage.classList.add("tool-bucket");
    if (tool === "edit") stage.classList.add("tool-edit");
    updateSelectionBar();
    updatePolyBar();
    updateCrosshairUi();
    updateUndoRedoBtns();
    renderUiSvg();
  }

  function updatePolyBar() {
    const bar = $("polyActionBar");
    const show = draftPoints.length > 0 && ["polygon", "rect", "measure"].includes(currentTool);
    bar.classList.toggle("is-open", show);
    if (show) {
      $("polyInfoText").textContent = currentTool === "rect"
        ? "Chờ góc 2"
        : (draftPoints.length + " điểm");
      $("btnPolyFinish").style.display = currentTool === "polygon" ? "inline-flex" : "none";
      $("btnPolyOrtho").classList.toggle("btn-primary", orthoLock);
    }
    if (isTouchCrosshairActive()) {
      $("aimActionBar").classList.toggle("is-open", true);
      bar.style.bottom = "84px";
    } else {
      bar.style.bottom = "36px";
    }
  }

  function updateSelectionBar() {
    const bar = $("selectionBar");
    if (!selectedId) { bar.classList.remove("is-open"); return; }
    if (selectedType === "region") {
      const reg = state.regions.find((r) => r.id === selectedId);
      if (!reg) { bar.classList.remove("is-open"); return; }
      const area = worldAreaToM2(polyAreaWorld(reg.points));
      const perim = worldLenToM(polyPerimeterWorld(reg.points));
      $("selName").textContent = reg.name;
      $("selMetrics").textContent = area.toFixed(1) + " m² · " + perim.toFixed(1) + " m";
      const selLay = $("selLayerQuick");
      selLay.innerHTML = state.layers.map((l) =>
        '<option value="' + escapeHtml(l.id) + '"' + (l.id === reg.layerId ? " selected" : "") + '>' + escapeHtml(l.name) + '</option>'
      ).join("");
      $("selPatternQuick").value = reg.pattern || "solid";
      bar.classList.add("is-open");
    } else {
      const pin = state.pins.find((p) => p.id === selectedId);
      if (!pin) { bar.classList.remove("is-open"); return; }
      $("selName").textContent = "Ghim chữ";
      $("selMetrics").textContent = pin.text.slice(0, 18);
      bar.classList.add("is-open");
    }
  }

  function renderColorRow() {
    const row = $("colorRow");
    const counts = {};
    for (const r of state.regions) counts[r.layerId] = (counts[r.layerId] || 0) + 1;

    let html = "";
    for (const l of state.layers) {
      const cnt = counts[l.id] || 0;
      const cls = "color-pill" +
        (l.id === state.activeLayerId ? " is-active" : "") +
        (!l.visible ? " is-hidden-layer" : "");
      html += '<button type="button" class="' + cls + '" data-layer-id="' + escapeHtml(l.id) + '">' +
        '<span class="swatch-dot" style="background:' + escapeHtml(l.color) + ';"></span>' +
        '<span>' + escapeHtml(l.name) + (cnt ? " (" + cnt + ")" : "") + '</span>' +
      '</button>';
    }
    html += '<button type="button" id="btnAddLayerQuick" class="color-pill">+ Lớp</button>';
    html += '<button type="button" id="btnOpenLayersMgr" class="color-pill">🎛️ Lớp &amp; Mẫu</button>';
    row.innerHTML = html;

    row.querySelectorAll("[data-layer-id]").forEach((btn) => {
      let lastTap = 0;
      btn.addEventListener("click", () => {
        const lid = btn.dataset.layerId;
        const now = Date.now();
        if (now - lastTap < 330 && lid === state.activeLayerId) {
          openNotesModal(lid);
        } else {
          state.activeLayerId = lid;
          renderColorRow();
          markDirty(true);
        }
        lastTap = now;
      });
    });
    $("btnAddLayerQuick").addEventListener("click", addNewLayer);
    $("btnOpenLayersMgr").addEventListener("click", () => { renderLayerManager(); openModal("modalLayers"); });
  }

  function addNewLayer() {
    const name = window.prompt("Tên lớp màu mới:", "Khu " + (state.layers.length + 1));
    if (!name || !name.trim()) return;
    pushHistory();
    const color = EXTRA_COLORS[state.layers.length % EXTRA_COLORS.length];
    const lay = {
      id: "lay_" + Date.now(),
      name: name.trim(),
      color,
      visible: true,
      opacity: 0.42,
      pattern: state.activePattern,
      note: { itemName: "", team: "", elevation: "", status: "Chưa làm", progress: 0, detail: "" }
    };
    state.layers.push(lay);
    state.activeLayerId = lay.id;
    renderAll();
    markDirty(true);
  }

  function renderLayerManager() {
    $("chkAutoFill").checked = state.autoFill;
    $("selBlendMode").value = state.blendMode;
    document.querySelectorAll("#defaultPatternGrid [data-pat]").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.pat === state.activePattern);
    });
    const list = $("layerMgrList");
    list.innerHTML = state.layers.map((l) =>
      '<div class="layer-mgr-item">' +
        '<div class="layer-mgr-top">' +
          '<div style="display:flex;align-items:center;gap:6px;">' +
            '<input type="color" data-lcolor="' + escapeHtml(l.id) + '" value="' + escapeHtml(l.color) + '" style="width:28px;height:26px;padding:1px;border-radius:6px;">' +
            '<input type="text" data-lname="' + escapeHtml(l.id) + '" value="' + escapeHtml(l.name) + '" style="width:110px;padding:4px 6px;">' +
          '</div>' +
          '<div style="display:flex;gap:4px;">' +
            '<button type="button" data-lvis="' + escapeHtml(l.id) + '">' + (l.visible ? "👁️" : "🙈") + '</button>' +
            '<button type="button" data-lsolo="' + escapeHtml(l.id) + '">Solo</button>' +
            '<button type="button" data-lnote="' + escapeHtml(l.id) + '">📝</button>' +
            (state.layers.length > 1 ? '<button type="button" class="btn-danger" data-ldel="' + escapeHtml(l.id) + '">✕</button>' : '') +
          '</div>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:8px;font-size:11px;">' +
          '<span>Độ mờ:</span>' +
          '<input type="range" min="10" max="90" value="' + Math.round(l.opacity * 100) + '" data-lopac="' + escapeHtml(l.id) + '" style="flex:1;padding:0;">' +
          '<span>' + Math.round(l.opacity * 100) + '%</span>' +
        '</div>' +
      '</div>'
    ).join("");

    list.querySelectorAll("[data-lcolor]").forEach((el) => {
      el.addEventListener("input", () => {
        const l = getLayer(el.dataset.lcolor);
        if (l) { l.color = el.value; renderOverlaySvg(); renderColorRow(); renderLegend(); markDirty(true); }
      });
    });
    list.querySelectorAll("[data-lname]").forEach((el) => {
      el.addEventListener("change", () => {
        const l = getLayer(el.dataset.lname);
        if (l) { l.name = el.value.trim() || l.name; renderColorRow(); renderLegend(); markDirty(true); }
      });
    });
    list.querySelectorAll("[data-lopac]").forEach((el) => {
      el.addEventListener("input", () => {
        const l = getLayer(el.dataset.lopac);
        if (l) {
          l.opacity = parseInt(el.value, 10) / 100;
          el.nextElementSibling.textContent = el.value + "%";
          renderOverlaySvg(); markDirty(true);
        }
      });
    });
    list.querySelectorAll("[data-lvis]").forEach((el) => {
      el.addEventListener("click", () => {
        const l = getLayer(el.dataset.lvis);
        if (l) { l.visible = !l.visible; renderLayerManager(); renderAll(); markDirty(true); }
      });
    });
    list.querySelectorAll("[data-lsolo]").forEach((el) => {
      el.addEventListener("click", () => {
        const target = el.dataset.lsolo;
        state.layers.forEach((l) => { l.visible = (l.id === target); });
        state.activeLayerId = target;
        renderLayerManager(); renderAll(); markDirty(true);
      });
    });
    list.querySelectorAll("[data-lnote]").forEach((el) => {
      el.addEventListener("click", () => { closeModal("modalLayers"); openNotesModal(el.dataset.lnote); });
    });
    list.querySelectorAll("[data-ldel]").forEach((el) => {
      el.addEventListener("click", () => {
        if (!window.confirm("Xóa lớp màu này cùng các vùng thuộc lớp?")) return;
        pushHistory();
        const lid = el.dataset.ldel;
        state.layers = state.layers.filter((l) => l.id !== lid);
        state.regions = state.regions.filter((r) => r.layerId !== lid);
        state.inks = state.inks.filter((k) => k.layerId !== lid);
        state.pins = state.pins.filter((p) => p.layerId !== lid);
        if (state.activeLayerId === lid) state.activeLayerId = state.layers[0].id;
        renderLayerManager(); renderAll(); markDirty(true);
      });
    });
  }

  function layerStats(layerId) {
    const regs = state.regions.filter((r) => r.layerId === layerId);
    const totalM2 = regs.reduce((sum, r) => sum + worldAreaToM2(polyAreaWorld(r.points)), 0);
    return { count: regs.length, totalM2 };
  }

  function renderLegend() {
    const box = $("legendContent");
    if (!box) return;
    box.innerHTML = state.layers.map((l) => {
      const st = layerStats(l.id);
      const n = l.note || {};
      return '<div class="legend-item">' +
        '<span class="legend-swatch" style="background:' + escapeHtml(l.color) + ';"></span>' +
        '<div>' +
          '<strong>' + escapeHtml(l.name) + '</strong> (' + st.count + ' vùng · ' + st.totalM2.toFixed(1) + ' m²)<br>' +
          '<span style="color:#94a3b8;">' + escapeHtml(n.itemName || "Chưa đặt hạng mục") +
          (n.team ? " · " + escapeHtml(n.team) : "") +
          (n.elevation ? " · CĐ: " + escapeHtml(n.elevation) : "") + '</span>' +
        '</div>' +
      '</div>';
    }).join("");
    $("legendFloat").classList.toggle("is-open", state.showLegend);
    $("btnLegendToggle").classList.toggle("is-active", state.showLegend);
  }

  function openNotesModal(focusLayerId) {
    const body = $("notesListBody");
    body.innerHTML = state.layers.map((l) => {
      const st = layerStats(l.id);
      const n = l.note || (l.note = { itemName: "", team: "", elevation: "", status: "Chưa làm", progress: 0, detail: "" });
      return '<div class="note-card" id="noteCard_' + escapeHtml(l.id) + '" style="border-left-color:' + escapeHtml(l.color) + ';">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;">' +
          '<strong>' + escapeHtml(l.name) + '</strong>' +
          '<span style="font-size:11px;color:#38bdf8;">' + st.count + ' vùng · ' + st.totalM2.toFixed(2) + ' m²</span>' +
        '</div>' +
        '<div class="form-grid-2">' +
          '<input type="text" placeholder="Tên hạng mục" data-nf="itemName" data-lid="' + escapeHtml(l.id) + '" value="' + escapeHtml(n.itemName) + '">' +
          '<input type="text" placeholder="Tổ đội / Phụ trách" data-nf="team" data-lid="' + escapeHtml(l.id) + '" value="' + escapeHtml(n.team) + '">' +
        '</div>' +
        '<div class="form-grid-2">' +
          '<input type="text" placeholder="Cao độ (VD: +4.4 → -0.6m)" data-nf="elevation" data-lid="' + escapeHtml(l.id) + '" value="' + escapeHtml(n.elevation) + '">' +
          '<select data-nf="status" data-lid="' + escapeHtml(l.id) + '">' +
            ["Chưa làm", "Đang làm", "Chờ nghiệm thu", "Hoàn thành"].map((s) =>
              '<option value="' + s + '"' + (n.status === s ? " selected" : "") + '>' + s + '</option>'
            ).join("") +
          '</select>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:8px;font-size:11px;">' +
          '<span>Tiến độ:</span>' +
          '<input type="range" min="0" max="100" step="5" data-nf="progress" data-lid="' + escapeHtml(l.id) + '" value="' + (n.progress || 0) + '" style="flex:1;padding:0;">' +
          '<span>' + (n.progress || 0) + '%</span>' +
        '</div>' +
        '<textarea rows="2" placeholder="Ghi chú chi tiết thi công..." data-nf="detail" data-lid="' + escapeHtml(l.id) + '">' + escapeHtml(n.detail) + '</textarea>' +
      '</div>';
    }).join("");

    body.querySelectorAll("[data-nf]").forEach((el) => {
      const ev = (el.tagName === "SELECT" || el.type === "range") ? "input" : "change";
      el.addEventListener(ev, () => {
        const l = getLayer(el.dataset.lid);
        if (!l) return;
        const f = el.dataset.nf;
        l.note[f] = f === "progress" ? parseInt(el.value, 10) : el.value;
        if (f === "progress") el.nextElementSibling.textContent = el.value + "%";
        renderLegend();
        markDirty(true);
      });
    });

    openModal("modalNotes");
    if (focusLayerId) {
      setTimeout(() => {
        const card = $("noteCard_" + focusLayerId);
        if (card && card.scrollIntoView) card.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 60);
    }
  }

  function buildZaloSummary() {
    const lines = ["📋 BÁO CÁO PHÂN KHU BẢN VẼ HORIZON"];
    if (state.pdfName) lines.push("📄 File: " + state.pdfName);
    lines.push("📏 Tỉ lệ: 1pt = " + state.mmPerWorldPx.toFixed(2) + " mm");
    lines.push("--------------------------------");
    for (const l of state.layers) {
      const st = layerStats(l.id);
      const n = l.note || {};
      if (st.count === 0 && !n.itemName && !n.detail) continue;
      lines.push("● " + l.name.toUpperCase() + " — " + st.totalM2.toFixed(2) + " m² (" + st.count + " vùng)");
      if (n.itemName) lines.push("  • Hạng mục: " + n.itemName);
      if (n.team) lines.push("  • Tổ đội: " + n.team);
      if (n.elevation) lines.push("  • Cao độ: " + n.elevation);
      lines.push("  • Tiến độ: " + (n.status || "Chưa làm") + " (" + (n.progress || 0) + "%)");
      if (n.detail) lines.push("  • Ghi chú: " + n.detail);
    }
    return lines.join("\n");
  }

  // =========================================================================
  // 8. SAVE / CHECKPOINTS / JSON / HZN1 BASE64 CODEC
  // =========================================================================
  function getCheckpoints() {
    try {
      const raw = safeLsGet(LS_CKPT_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (_) { return []; }
  }

  function renderCheckpoints() {
    const list = $("ckptList");
    const ckpts = getCheckpoints();
    if (ckpts.length === 0) {
      list.innerHTML = '<small style="color:#94a3b8;">Chưa có mốc lưu nào.</small>';
      return;
    }
    list.innerHTML = ckpts.map((c, idx) =>
      '<div class="ckpt-item">' +
        '<div><strong>' + escapeHtml(c.name) + '</strong><br>' +
          '<small style="color:#94a3b8;">' + escapeHtml(c.time) + ' · ' + c.regionCount + ' vùng</small></div>' +
        '<div style="display:flex;gap:5px;">' +
          '<button type="button" class="btn-primary" data-ck-load="' + idx + '">Mở</button>' +
          '<button type="button" class="btn-danger" data-ck-del="' + idx + '">✕</button>' +
        '</div>' +
      '</div>'
    ).join("");
    list.querySelectorAll("[data-ck-load]").forEach((b) => {
      b.addEventListener("click", () => {
        try {
          const ck = getCheckpoints()[parseInt(b.dataset.ckLoad, 10)];
          if (!ck || !ck.payload) {
            showToast("Mốc lưu bị trống hoặc đã hỏng", 3500);
            return;
          }
          pushHistory();
          importProjectObject(ck.payload);
          closeModal("modalSave");
          showToast("Đã mở mốc: " + ck.name + " (" + state.regions.length + " vùng)");
        } catch (err) {
          try { console.error("Checkpoint load error:", err); } catch (_) {}
          showToast("Lỗi mở mốc: " + (err && err.message ? err.message : "không xác định"), 5000);
        }
      });
    });
    list.querySelectorAll("[data-ck-del]").forEach((b) => {
      b.addEventListener("click", () => {
        const arr = getCheckpoints();
        arr.splice(parseInt(b.dataset.ckDel, 10), 1);
        safeLsSet(LS_CKPT_KEY, JSON.stringify(arr));
        renderCheckpoints();
      });
    });
  }

  function encodeBase64Utf8(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return "HZN1:" + btoa(bin);
  }

  function decodeBase64Utf8(code) {
    const clean = String(code || "").trim();
    if (!clean.startsWith("HZN1:")) throw new Error("Mã phải bắt đầu bằng HZN1:");
    const bin = atob(clean.slice(5));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function importProjectObject(obj) {
    if (!obj || typeof obj !== "object" || !Array.isArray(obj.layers) || obj.layers.length === 0) {
      throw new Error("Dữ liệu dự án không hợp lệ");
    }
    const base = createInitialState();
    state = Object.assign(base, obj);
    state.layers = obj.layers.map((l, idx) => ({
      id: (l && l.id) ? String(l.id) : ("lay_" + idx),
      name: (l && l.name) ? String(l.name) : ("Lớp " + (idx + 1)),
      color: (l && l.color) ? String(l.color) : EXTRA_COLORS[idx % EXTRA_COLORS.length],
      visible: l && l.visible !== undefined ? !!l.visible : true,
      opacity: (l && typeof l.opacity === "number" && isFinite(l.opacity)) ? l.opacity : 0.42,
      pattern: (l && l.pattern) ? String(l.pattern) : "solid",
      note: Object.assign({ itemName: "", team: "", elevation: "", status: "Chưa làm", progress: 0, detail: "" }, (l && l.note) || {})
    }));
    if (!state.layers.some((l) => l.id === state.activeLayerId)) {
      state.activeLayerId = state.layers[0].id;
    }
    state.spen = Object.assign(createInitialState().spen, obj.spen || {});
    if (!state.h2Bbox || !(state.h2Bbox.w > 0) || !(state.h2Bbox.h > 0)) {
      state.h2Bbox = { ...DEFAULT_H2_BBOX };
    }
    if (!state.view || typeof state.view.zoom !== "number" || !isFinite(state.view.zoom) || state.view.zoom <= 0 ||
        typeof state.view.panX !== "number" || !isFinite(state.view.panX) ||
        typeof state.view.panY !== "number" || !isFinite(state.view.panY)) {
      state.view = { ...createInitialState().view };
    }
    if (!(typeof state.worldW === "number" && isFinite(state.worldW) && state.worldW > 0)) state.worldW = DEFAULT_WORLD_W;
    if (!(typeof state.worldH === "number" && isFinite(state.worldH) && state.worldH > 0)) state.worldH = DEFAULT_WORLD_H;
    if (!(typeof state.mmPerWorldPx === "number" && isFinite(state.mmPerWorldPx) && state.mmPerWorldPx > 0)) state.mmPerWorldPx = DEFAULT_MM_PER_PT;
    state.regions = Array.isArray(obj.regions) ? obj.regions.filter((r) => r && Array.isArray(r.points) && r.points.length >= 3) : [];
    state.inks = Array.isArray(obj.inks) ? obj.inks.filter((k) => k && Array.isArray(k.points) && k.points.length >= 2) : [];
    state.pins = Array.isArray(obj.pins) ? obj.pins.filter((p) => p && typeof p.x === "number" && typeof p.y === "number").map((p) => ({ ...p, text: String(p.text || "") })) : [];
    selectedId = null; selectedType = null; draftPoints = []; rectStartWorld = null;
    document.body.classList.toggle("dark-cad", !!state.darkCad);
    if (!pdfPage) {
      const hadBanner = $("emptyBanner").classList.contains("is-open");
      drawFallbackCadGrid();
      if (!hadBanner) $("emptyBanner").classList.remove("is-open");
      $("pdfNameChip").textContent = state.pdfName ? (state.pdfName + " (chưa nạp PDF)") : "Lưới CAD mẫu";
    }
    updateSpenUiFromState();
    updateLabelBtn();
    updateScaleStrip();
    renderAll();
    applyViewTransform();
    markDirty(true);
  }

  // =========================================================================
  // 9. SEPARATED LAYERS VIEW & PNG EXPORT
  // =========================================================================
  function getExportCropBox() {
    if ($("splitCropMode").value === "h2") return state.h2Bbox;
    return { x: 0, y: 0, w: state.worldW, h: state.worldH };
  }

  function drawHatchOnCanvas(ctx, color, pattern, opacity, worldScale) {
    if (pattern === "none") return null;
    if (pattern === "solid") return color;
    const inv = 1 / Math.max(0.05, worldScale || 1);
    const tilePx = 18;
    const p = document.createElement("canvas");
    p.width = tilePx; p.height = tilePx;
    const pc = p.getContext("2d");
    pc.fillStyle = color;
    pc.globalAlpha = 0.16;
    pc.fillRect(0, 0, tilePx, tilePx);
    pc.globalAlpha = Math.min(1, opacity + 0.45);
    pc.strokeStyle = color;
    pc.fillStyle = color;
    if (pattern === "hatch45") {
      pc.lineWidth = 4;
      pc.beginPath(); pc.moveTo(-4, 18); pc.lineTo(18, -4); pc.moveTo(0, 22); pc.lineTo(22, 0); pc.stroke();
    } else if (pattern === "hatch135") {
      pc.lineWidth = 4;
      pc.beginPath(); pc.moveTo(-4, 0); pc.lineTo(18, 22); pc.moveTo(0, -4); pc.lineTo(22, 18); pc.stroke();
    } else if (pattern === "cross") {
      pc.lineWidth = 2.5;
      pc.beginPath(); pc.moveTo(0, 0); pc.lineTo(18, 18); pc.moveTo(18, 0); pc.lineTo(0, 18); pc.stroke();
    } else if (pattern === "dots") {
      pc.beginPath(); pc.arc(9, 9, 3.6, 0, Math.PI * 2); pc.fill();
    }
    const pat = ctx.createPattern(p, "repeat");
    if (pat && typeof DOMMatrix !== "undefined" && pat.setTransform) {
      pat.setTransform(new DOMMatrix().scale(inv, inv));
    }
    return pat;
  }

  function renderLayerToCanvas(canvas, layerOrNull, pdfOpacityPct, includeLegend, targetW) {
    const crop = getExportCropBox();
    const scale = targetW / crop.w;
    const mapH = Math.round(crop.h * scale);
    const legendH = (includeLegend && layerOrNull) ? Math.max(54, Math.round(targetW * 0.085)) : 0;
    canvas.width = targetW;
    canvas.height = mapH + legendH;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Draw PDF base crop
    if (pdfOpacityPct > 0) {
      ctx.save();
      ctx.globalAlpha = pdfOpacityPct / 100;
      const sx = crop.x * baseCanvasScale;
      const sy = crop.y * baseCanvasScale;
      const sw = crop.w * baseCanvasScale;
      const sh = crop.h * baseCanvasScale;
      ctx.drawImage($("pdfBaseCanvas"), sx, sy, sw, sh, 0, 0, targetW, mapH);
      ctx.restore();
    }

    // Draw isolated layer shapes
    if (layerOrNull) {
      const l = layerOrNull;
      ctx.save();
      ctx.translate(-crop.x * scale, -crop.y * scale);
      ctx.scale(scale, scale);

      for (const reg of state.regions) {
        if (reg.layerId !== l.id || reg.points.length < 3) continue;
        ctx.beginPath();
        reg.points.forEach((pt, i) => (i === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
        ctx.closePath();
        const pat = reg.pattern || l.pattern || "solid";
        if (pat !== "none") {
          ctx.save();
          ctx.globalAlpha = pat === "solid" ? l.opacity : 1;
          ctx.fillStyle = drawHatchOnCanvas(ctx, l.color, pat, l.opacity, scale);
          ctx.fill();
          ctx.restore();
        }
        ctx.strokeStyle = l.color;
        ctx.lineWidth = 2.5 / scale;
        ctx.stroke();
      }

      for (const ink of state.inks) {
        if (ink.layerId !== l.id || ink.points.length < 2) continue;
        ctx.beginPath();
        ink.points.forEach((pt, i) => (i === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
        ctx.strokeStyle = ink.color || l.color;
        ctx.lineWidth = (ink.width || 6);
        ctx.lineCap = "round"; ctx.lineJoin = "round";
        ctx.stroke();
      }

      for (const pin of state.pins) {
        if (pin.layerId !== l.id) continue;
        ctx.fillStyle = l.color;
        ctx.beginPath(); ctx.arc(pin.x, pin.y, 6 / scale, 0, Math.PI * 2); ctx.fill();
        ctx.font = "bold " + Math.round(13 / scale) + "px sans-serif";
        ctx.fillStyle = "#0f172a";
        ctx.fillText(pin.text, pin.x + 10 / scale, pin.y - 6 / scale);
      }
      ctx.restore();

      if (legendH > 0) {
        const st = layerStats(l.id);
        const n = l.note || {};
        ctx.fillStyle = "#0f172a";
        ctx.fillRect(0, mapH, targetW, legendH);
        ctx.fillStyle = l.color;
        ctx.fillRect(0, mapH, 10, legendH);
        ctx.fillStyle = "#ffffff";
        const f1 = Math.max(13, Math.round(legendH * 0.3));
        const f2 = Math.max(11, Math.round(legendH * 0.24));
        ctx.font = "bold " + f1 + "px sans-serif";
        ctx.fillText(l.name.toUpperCase() + " — " + st.totalM2.toFixed(2) + " m² (" + st.count + " vùng)" +
          (n.itemName ? " · " + n.itemName : ""), 22, mapH + f1 + 8);
        ctx.fillStyle = "#cbd5e1";
        ctx.font = f2 + "px sans-serif";
        ctx.fillText(
          "Tổ đội: " + (n.team || "—") +
          " | Cao độ: " + (n.elevation || "—") +
          " | " + (n.status || "Chưa làm") + " (" + (n.progress || 0) + "%)" +
          (n.detail ? " | " + n.detail : ""),
          22, mapH + f1 + f2 + 16
        );
      }
    }
  }

  function downloadCanvasPng(canvas, filename) {
    try {
      const a = document.createElement("a");
      a.download = filename;
      a.href = canvas.toDataURL("image/png");
      a.click();
    } catch (_) {
      showToast("Trình duyệt chặn tải PNG trực tiếp — hãy dùng Chrome/Safari");
    }
  }

  function renderSplitView() {
    const nonce = ++splitRenderNonce;
    const grid = $("splitGrid");
    const opac = parseInt($("splitPdfOpacity").value, 10);
    const incLeg = $("splitIncludeLegend").checked;
    $("splitPdfOpacityVal").textContent = opac + "%";

    const cards = [{ id: "__base__", name: "Bản nền PDF gốc", color: "#64748b", layer: null }]
      .concat(state.layers.map((l) => ({ id: l.id, name: "Lớp " + l.name, color: l.color, layer: l })));

    grid.innerHTML = cards.map((c) => {
      const st = c.layer ? layerStats(c.layer.id) : null;
      const n = c.layer ? (c.layer.note || {}) : null;
      return '<div class="split-card">' +
        '<div class="split-card-head">' +
          '<strong><span class="swatch-dot" style="background:' + escapeHtml(c.color) + ';"></span>' + escapeHtml(c.name) + '</strong>' +
          '<span style="font-size:11px;color:#38bdf8;">' + (st ? st.totalM2.toFixed(1) + " m²" : "100%") + '</span>' +
        '</div>' +
        '<div class="split-preview-wrap"><canvas id="splitC_' + escapeHtml(c.id) + '"></canvas></div>' +
        '<div class="split-card-body">' +
          (n ? '<div>' + escapeHtml(n.itemName || "Chưa có tên hạng mục") + (n.team ? " · " + escapeHtml(n.team) : "") + '</div>' : '<div>Chỉ hiển thị nền vector gốc</div>') +
          '<div class="split-card-actions">' +
            (c.layer ? '<button type="button" data-split-edit="' + escapeHtml(c.layer.id) + '">✏️ Sửa lớp</button>' : '') +
            '<button type="button" class="btn-primary" data-split-dl="' + escapeHtml(c.id) + '">⬇️ Tải PNG</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    }).join("");

    // Render previews
    setTimeout(() => {
      if (nonce !== splitRenderNonce) return;
      for (const c of cards) {
        const cv = $("splitC_" + c.id);
        if (cv) renderLayerToCanvas(cv, c.layer, c.layer ? opac : 100, incLeg, 640);
      }
    }, 20);

    grid.querySelectorAll("[data-split-edit]").forEach((b) => {
      b.addEventListener("click", () => {
        const lid = b.dataset.splitEdit;
        state.layers.forEach((l) => { l.visible = (l.id === lid); });
        state.activeLayerId = lid;
        switchTab("draw");
        renderAll();
      });
    });
    grid.querySelectorAll("[data-split-dl]").forEach((b) => {
      b.addEventListener("click", () => {
        const card = cards.find((x) => x.id === b.dataset.splitDl);
        if (!card) return;
        const off = document.createElement("canvas");
        renderLayerToCanvas(off, card.layer, card.layer ? opac : 100, incLeg, 1800);
        downloadCanvasPng(off, "horizon_" + sanitizeFilename(card.name) + ".png");
      });
    });
  }

  function switchTab(tab) {
    const isSplit = tab === "split";
    $("viewSplit").classList.toggle("is-open", isSplit);
    $("btnTabDraw").classList.toggle("btn-primary", !isSplit);
    $("btnTabSplit").classList.toggle("btn-primary", isSplit);
    if (isSplit) renderSplitView();
  }

  // =========================================================================
  // 10. S PEN SETTINGS & LIVE TEST BOX
  // =========================================================================
  function updateSpenBadge() {
    const dot = $("spenDot");
    const lbl = $("spenBtnLabel");
    if (state.spen.preset === "spen") {
      dot.className = "status-dot dot-spen";
      lbl.textContent = "✒️ S Pen BẬT";
    } else if (state.spen.preset === "touch_pc") {
      dot.className = "status-dot dot-touch";
      lbl.textContent = "📱 Tay/PC";
    } else {
      dot.className = detectedPen ? "status-dot dot-spen" : "status-dot dot-auto";
      lbl.textContent = detectedPen ? "✒️ Tự động (Bút)" : "✒️ Tự động";
    }
  }

  function updateSpenUiFromState() {
    document.querySelectorAll("[data-spen-preset]").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.spenPreset === state.spen.preset);
    });
    $("chkOnlyPen").checked = !!state.spen.onlyPenDraw;
    $("chkAirView").checked = !!state.spen.airView;
    $("chkPressureSmooth").checked = !!state.spen.pressureSmooth;
    $("selBarrelAction").value = state.spen.barrelAction || "ortho90";
    $("selAimMode").value = state.spen.aimMode || "auto";
    updateSpenBadge();
  }

  function initSpenTestPad() {
    const pad = $("spenTestPad");
    const ctx = pad.getContext("2d");
    let drawing = false;
    let last = null;

    const clearPad = () => {
      ctx.fillStyle = "#0b1220";
      ctx.fillRect(0, 0, pad.width, pad.height);
      ctx.fillStyle = "#64748b";
      ctx.font = "12px sans-serif";
      ctx.fillText("Rê hoặc chấm bút S Pen / ngón tay / chuột vào đây để kiểm tra cảm biến", 14, 24);
    };
    clearPad();
    $("btnClearTestPad").addEventListener("click", clearPad);

    const updateTelemetry = (e, coalCount) => {
      const pPct = Math.round((e.pressure || 0) * 100);
      $("testPtrType").textContent = e.pointerType || "unknown";
      $("testPressure").textContent = pPct + "%";
      $("testBarrel").textContent = (((e.buttons || 0) & 32) === 32 || e.button === 5) ? "ĐANG GIỮ" : "Không";
      $("testCoalesced").textContent = String(coalCount);
      $("testPressureBar").style.width = Math.max(0, Math.min(100, pPct)) + "%";
    };

    const padPt = (e) => {
      const r = pad.getBoundingClientRect();
      return { x: (e.clientX - r.left) * (pad.width / r.width), y: (e.clientY - r.top) * (pad.height / r.height) };
    };

    pad.addEventListener("pointerdown", (e) => {
      drawing = true;
      last = padPt(e);
      if (e.pointerType === "pen") { detectedPen = true; updateSpenBadge(); }
      updateTelemetry(e, 1);
    });
    pad.addEventListener("pointermove", (e) => {
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      updateTelemetry(e, evs.length);
      if (!drawing || !last) return;
      for (const ev of evs) {
        const pt = padPt(ev);
        ctx.strokeStyle = ev.pointerType === "pen" ? "#22c55e" : "#38bdf8";
        ctx.lineWidth = Math.max(1.5, (ev.pressure || 0.4) * 10);
        ctx.lineCap = "round";
        ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(pt.x, pt.y); ctx.stroke();
        last = pt;
      }
    });
    pad.addEventListener("pointerup", () => { drawing = false; last = null; });
    pad.addEventListener("pointercancel", () => { drawing = false; last = null; });
  }

  // =========================================================================
  // 11. MODALS, SEARCH, LABEL MODE & BOOT
  // =========================================================================
  function openModal(id) { $(id).classList.add("is-open"); }
  function closeModal(id) { $(id).classList.remove("is-open"); }

  function updateLabelBtn() {
    const map = { off: "Tắt", compact: "Nhỏ", full: "Đủ" };
    $("btnLabelMode").textContent = "🏷️ Nhãn: " + (map[state.labelMode] || "Tắt");
  }

  function runPdfSearch(query) {
    const q = String(query || "").trim().toUpperCase();
    if (!q) { searchHits = []; searchIndex = -1; $("searchCount").textContent = "0"; renderUiSvg(); return; }
    if (pdfTextCache.length === 0) {
      showToast("Nạp file PDF để tìm kiếm chữ mã cấu kiện");
      return;
    }
    searchHits = pdfTextCache.filter((t) => t.str.toUpperCase().includes(q));
    searchIndex = searchHits.length > 0 ? 0 : -1;
    $("searchCount").textContent = searchHits.length > 0 ? ("1/" + searchHits.length) : "0";
    if (searchIndex >= 0) focusSearchHit(searchIndex);
    else showToast("Không tìm thấy: " + q);
  }

  function focusSearchHit(idx) {
    const h = searchHits[idx];
    if (!h) return;
    $("searchCount").textContent = (idx + 1) + "/" + searchHits.length;
    const z = Math.max(state.view.zoom, 1.35);
    const r = $("stage").getBoundingClientRect();
    state.view.zoom = z;
    state.view.panX = r.width * 0.5 - h.x * z;
    state.view.panY = r.height * 0.5 - h.y * z;
    applyViewTransform();
  }

  function renderAll() {
    renderColorRow();
    renderOverlaySvg();
    renderUiSvg();
    renderLegend();
    updateSelectionBar();
    updateUndoRedoBtns();
  }

  function bindUi() {
    // PDF file input
    $("pdfFileInput").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) handlePdfFile(f);
      e.target.value = "";
    });
    $("btnDismissBanner").addEventListener("click", () => $("emptyBanner").classList.remove("is-open"));

    // Window drag-and-drop PDF
    window.addEventListener("dragover", (e) => { e.preventDefault(); $("dropOverlay").classList.add("is-open"); });
    window.addEventListener("dragleave", (e) => { if (e.target === $("dropOverlay") || !e.relatedTarget) $("dropOverlay").classList.remove("is-open"); });
    window.addEventListener("drop", (e) => {
      e.preventDefault();
      $("dropOverlay").classList.remove("is-open");
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f && (f.type === "application/pdf" || /\.pdf$/i.test(f.name))) handlePdfFile(f);
    });

    // Top bar
    $("btnTabDraw").addEventListener("click", () => switchTab("draw"));
    $("btnTabSplit").addEventListener("click", () => switchTab("split"));
    $("btnUndo").addEventListener("click", doUndo);
    $("btnRedo").addEventListener("click", doRedo);
    $("btnDeleteMenu").addEventListener("click", () => openModal("modalDelete"));
    $("btnSave").addEventListener("click", () => { renderCheckpoints(); openModal("modalSave"); });
    $("btnNotes").addEventListener("click", () => openNotesModal(null));
    $("btnSpen").addEventListener("click", () => { updateSpenUiFromState(); openModal("modalSpen"); });
    $("btnSearchToggle").addEventListener("click", () => {
      const open = $("searchBar").classList.toggle("is-open");
      $("loupeWrap").style.top = open ? "56px" : "8px";
      if (open) $("searchInput").focus();
    });
    $("btnZoomH2").addEventListener("click", zoomH2);

    // Search
    $("btnSearchGo").addEventListener("click", () => runPdfSearch($("searchInput").value));
    $("searchInput").addEventListener("keydown", (e) => { if (e.key === "Enter") runPdfSearch($("searchInput").value); });
    $("btnSearchNext").addEventListener("click", () => {
      if (!searchHits.length) return;
      searchIndex = (searchIndex + 1) % searchHits.length;
      focusSearchHit(searchIndex);
    });
    $("btnSearchClose").addEventListener("click", () => {
      $("searchBar").classList.remove("is-open");
      $("loupeWrap").style.top = "8px";
      searchHits = []; renderUiSvg();
    });

    // HUD
    $("btnLabelMode").addEventListener("click", () => {
      const order = ["off", "compact", "full"];
      state.labelMode = order[(order.indexOf(state.labelMode) + 1) % order.length];
      updateLabelBtn(); renderUiSvg(); markDirty(true);
    });
    $("btnLegendToggle").addEventListener("click", () => {
      state.showLegend = !state.showLegend; renderLegend(); markDirty(true);
    });
    $("btnLegendClose").addEventListener("click", () => {
      state.showLegend = false; renderLegend(); markDirty(true);
    });
    $("btnDarkToggle").addEventListener("click", () => {
      state.darkCad = !state.darkCad;
      state.blendMode = state.darkCad ? "screen" : "multiply";
      document.body.classList.toggle("dark-cad", state.darkCad);
      renderOverlaySvg(); updateLoupe(); markDirty(true);
    });
    $("btnZoomOut").addEventListener("click", () => {
      const r = $("stage").getBoundingClientRect(); zoomAt(r.width * 0.5, r.height * 0.5, 1 / 1.25);
    });
    $("btnZoomIn").addEventListener("click", () => {
      const r = $("stage").getBoundingClientRect(); zoomAt(r.width * 0.5, r.height * 0.5, 1.25);
    });
    $("btnZoomFit").addEventListener("click", zoomFit);
    $("scaleStrip").addEventListener("click", () => { renderAutoCalReport(); openModal("modalScale"); });

    // Bottom tools
    document.querySelectorAll(".tool-btn").forEach((btn) => {
      btn.addEventListener("click", () => { cal2PtMode = false; setTool(btn.dataset.tool); });
    });

    // Aim precision bar
    $("btnAimCommit").addEventListener("click", () => {
      updateHoverFromCenter();
      if (hoverWorld) commitPoint(hoverWorld);
    });
    const nudge = (dx, dy) => { state.view.panX -= dx; state.view.panY -= dy; updateHoverFromCenter(); applyViewTransform(); };
    $("btnNudgeL").addEventListener("click", () => nudge(-1, 0));
    $("btnNudgeR").addEventListener("click", () => nudge(1, 0));
    $("btnNudgeU").addEventListener("click", () => nudge(0, -1));
    $("btnNudgeD").addEventListener("click", () => nudge(0, 1));
    $("btnToggleOrtho").addEventListener("click", () => {
      orthoLock = !orthoLock;
      $("btnToggleOrtho").classList.toggle("btn-primary", orthoLock);
      $("btnPolyOrtho").classList.toggle("btn-primary", orthoLock);
    });
    $("btnToggleSnap").addEventListener("click", () => {
      snapEnabled = !snapEnabled;
      $("btnToggleSnap").classList.toggle("btn-primary", snapEnabled);
    });

    // Polygon action bar
    $("btnPolyFinish").addEventListener("click", finishPolygon);
    $("btnPolyBack").addEventListener("click", doUndo);
    $("btnPolyOrtho").addEventListener("click", () => {
      orthoLock = !orthoLock;
      $("btnPolyOrtho").classList.toggle("btn-primary", orthoLock);
      $("btnToggleOrtho").classList.toggle("btn-primary", orthoLock);
    });
    $("btnPolyCancel").addEventListener("click", () => {
      draftPoints = []; rectStartWorld = null; updatePolyBar(); renderUiSvg(); updateUndoRedoBtns();
    });

    // Selection bar
    $("selLayerQuick").addEventListener("change", (e) => {
      const reg = state.regions.find((r) => r.id === selectedId);
      if (reg) { pushHistory(); reg.layerId = e.target.value; renderAll(); markDirty(true); }
    });
    $("selPatternQuick").addEventListener("change", (e) => {
      const reg = state.regions.find((r) => r.id === selectedId);
      if (reg) { pushHistory(); reg.pattern = e.target.value; renderOverlaySvg(); markDirty(true); }
    });
    $("btnSelRename").addEventListener("click", () => {
      const reg = state.regions.find((r) => r.id === selectedId);
      if (reg) {
        const n = window.prompt("Tên mới cho vùng:", reg.name);
        if (n && n.trim()) { pushHistory(); reg.name = n.trim(); updateSelectionBar(); renderUiSvg(); markDirty(true); }
      }
    });
    $("btnSelDup").addEventListener("click", () => {
      const reg = state.regions.find((r) => r.id === selectedId);
      if (reg) {
        pushHistory();
        const copy = {
          id: "reg_" + Date.now(),
          name: "Vùng " + state.nextRegionSeq++,
          layerId: reg.layerId,
          pattern: reg.pattern,
          points: reg.points.map((p) => ({ x: p.x + 25, y: p.y + 25 }))
        };
        state.regions.push(copy);
        selectedId = copy.id;
        renderAll(); markDirty(true);
      }
    });
    $("btnSelDel").addEventListener("click", () => {
      if (!selectedId) return;
      pushHistory();
      if (selectedType === "region") state.regions = state.regions.filter((r) => r.id !== selectedId);
      if (selectedType === "pin") state.pins = state.pins.filter((p) => p.id !== selectedId);
      selectedId = null; selectedType = null;
      renderAll(); markDirty(true);
    });
    $("btnSelClose").addEventListener("click", () => { selectedId = null; selectedType = null; updateSelectionBar(); renderUiSvg(); });

    // Modal close buttons & backdrop click
    document.querySelectorAll("[data-close]").forEach((b) => {
      b.addEventListener("click", () => closeModal(b.dataset.close));
    });
    document.querySelectorAll(".modal-overlay").forEach((ov) => {
      ov.addEventListener("click", (e) => { if (e.target === ov) ov.classList.remove("is-open"); });
    });

    // Layer manager global controls
    document.querySelectorAll("#defaultPatternGrid [data-pat]").forEach((b) => {
      b.addEventListener("click", () => {
        state.activePattern = b.dataset.pat;
        document.querySelectorAll("#defaultPatternGrid [data-pat]").forEach((x) => x.classList.toggle("is-active", x === b));
        markDirty(true);
      });
    });
    $("chkAutoFill").addEventListener("change", (e) => { state.autoFill = e.target.checked; markDirty(true); });
    $("selBlendMode").addEventListener("change", (e) => { state.blendMode = e.target.value; renderOverlaySvg(); markDirty(true); });
    $("btnAddLayerInModal").addEventListener("click", () => { addNewLayer(); renderLayerManager(); });

    // Notes Zalo copy
    $("btnCopyZalo").addEventListener("click", async () => {
      const txt = buildZaloSummary();
      try {
        await navigator.clipboard.writeText(txt);
        showToast("Đã copy bảng tổng hợp Zalo!");
      } catch (_) {
        window.prompt("Copy đoạn văn bản sau:", txt);
      }
    });

    // Save / Checkpoints / JSON / HZN1
    $("btnForceSave").addEventListener("click", () => persistState(true));
    $("btnCreateCkpt").addEventListener("click", () => {
      try {
        const name = ($("ckptNameInput").value || "").trim() || ("Mốc " + new Date().toLocaleTimeString("vi-VN"));
        const arr = getCheckpoints();
        arr.unshift({
          name,
          time: new Date().toLocaleString("vi-VN"),
          regionCount: state.regions.length,
          payload: JSON.parse(JSON.stringify(state))
        });
        const ok = safeLsSet(LS_CKPT_KEY, JSON.stringify(arr.slice(0, 15)));
        if (!ok) {
          showToast("Bộ nhớ trình duyệt đầy — hãy xuất .horizon.json hoặc xóa mốc cũ", 4500);
          return;
        }
        $("ckptNameInput").value = "";
        renderCheckpoints();
        showToast("Đã lưu mốc: " + name);
      } catch (err) {
        showToast("Lỗi lưu mốc: " + (err && err.message ? err.message : "không xác định"), 4500);
      }
    });
    $("btnExportJson").addEventListener("click", () => {
      try {
        const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "horizon_project_" + new Date().toISOString().slice(0, 10) + ".horizon.json";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1500);
        showToast("Đã tải file .horizon.json");
      } catch (_) { showToast("Không xuất được file — hãy dùng nút Copy mã HZN1"); }
    });
    $("importJsonInput").addEventListener("change", async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      try {
        const obj = JSON.parse(await f.text());
        pushHistory();
        importProjectObject(obj);
        closeModal("modalSave");
        showToast("Đã nhập dự án: " + f.name);
      } catch (err) { showToast("Lỗi file JSON: " + err.message); }
      e.target.value = "";
    });
    $("btnGenCode").addEventListener("click", async () => {
      const code = encodeBase64Utf8(JSON.stringify(state));
      $("backupCodeBox").value = code;
      try { await navigator.clipboard.writeText(code); showToast("Đã tạo & copy mã HZN1 (" + code.length + " ký tự)"); }
      catch (_) { showToast("Đã tạo mã HZN1 trong ô bên dưới"); }
    });
    $("btnRestoreCode").addEventListener("click", () => {
      try {
        const jsonStr = decodeBase64Utf8($("backupCodeBox").value);
        pushHistory();
        importProjectObject(JSON.parse(jsonStr));
        closeModal("modalSave");
        showToast("Đã khôi phục dự án từ mã HZN1!");
      } catch (err) { showToast("Mã không hợp lệ: " + err.message); }
    });

    // S Pen controls
    document.querySelectorAll("[data-spen-preset]").forEach((b) => {
      b.addEventListener("click", () => {
        const p = b.dataset.spenPreset;
        state.spen.preset = p;
        if (p === "spen") { state.spen.onlyPenDraw = true; state.spen.airView = true; state.spen.pressureSmooth = true; state.spen.aimMode = "off"; }
        if (p === "touch_pc") { state.spen.onlyPenDraw = false; state.spen.aimMode = "auto"; }
        if (p === "auto") { state.spen.onlyPenDraw = false; state.spen.airView = true; state.spen.aimMode = "auto"; }
        updateSpenUiFromState(); updateCrosshairUi(); markDirty(true);
      });
    });
    $("chkOnlyPen").addEventListener("change", (e) => { state.spen.onlyPenDraw = e.target.checked; markDirty(true); });
    $("chkAirView").addEventListener("change", (e) => { state.spen.airView = e.target.checked; markDirty(true); });
    $("chkPressureSmooth").addEventListener("change", (e) => { state.spen.pressureSmooth = e.target.checked; markDirty(true); });
    $("selBarrelAction").addEventListener("change", (e) => { state.spen.barrelAction = e.target.value; markDirty(true); });
    $("selAimMode").addEventListener("change", (e) => { state.spen.aimMode = e.target.value; updateCrosshairUi(); markDirty(true); });

    // Delete modal actions
    $("btnDelSelected").addEventListener("click", () => {
      if (!selectedId) { showToast("Chưa chọn vùng nào"); return; }
      pushHistory();
      if (selectedType === "region") state.regions = state.regions.filter((r) => r.id !== selectedId);
      if (selectedType === "pin") state.pins = state.pins.filter((p) => p.id !== selectedId);
      selectedId = null; selectedType = null;
      closeModal("modalDelete"); renderAll(); markDirty(true);
    });
    $("btnDelActiveLayerItems").addEventListener("click", () => {
      const l = getLayer(state.activeLayerId);
      if (!window.confirm("Xóa toàn bộ vùng, nét viết và ghim thuộc lớp " + l.name + "?")) return;
      pushHistory();
      state.regions = state.regions.filter((r) => r.layerId !== l.id);
      state.inks = state.inks.filter((k) => k.layerId !== l.id);
      state.pins = state.pins.filter((p) => p.layerId !== l.id);
      closeModal("modalDelete"); renderAll(); markDirty(true);
    });
    $("btnDelAllInk").addEventListener("click", () => {
      pushHistory(); state.inks = []; closeModal("modalDelete"); renderAll(); markDirty(true); showToast("Đã xóa tất cả nét viết tay");
    });
    $("btnResetAll").addEventListener("click", () => {
      if (!window.confirm("Xóa toàn bộ vùng màu, nét viết và ghim để vẽ lại từ đầu? (Giữ nguyên file PDF)")) return;
      pushHistory();
      state.regions = []; state.inks = []; state.pins = []; state.nextRegionSeq = 1;
      selectedId = null; selectedType = null; draftPoints = [];
      closeModal("modalDelete"); renderAll(); markDirty(true); showToast("Đã làm sạch để vẽ lại từ đầu");
    });

    // Scale calibration modal
    document.querySelectorAll("#scalePresets [data-mm]").forEach((b) => {
      b.addEventListener("click", () => {
        calTargetMm = parseFloat(b.dataset.mm);
        document.querySelectorAll("#scalePresets [data-mm]").forEach((x) => x.classList.toggle("btn-primary", x === b));
      });
    });
    $("btnStartCal2Pt").addEventListener("click", () => {
      cal2PtMode = true; draftPoints = [];
      closeModal("modalScale");
      setTool("measure");
      showToast("Chấm 2 điểm cách nhau " + calTargetMm.toLocaleString("vi-VN") + " mm", 3000);
    });
    $("btnAutoCalAgain").addEventListener("click", async () => {
      if (!pdfPage) { showToast("Chưa nạp PDF"); return; }
      await extractPdfTextAndAutoCalibrate();
    });
    $("btnApplyScale").addEventListener("click", () => {
      const v = parseFloat($("manualMmInput").value);
      if (v > 0) {
        state.mmPerWorldPx = v;
        state.scaleSource = "Chỉnh tay";
        updateScaleStrip(); renderUiSvg(); markDirty(true);
        closeModal("modalScale");
        showToast("Đã cập nhật tỉ lệ: 1pt = " + v.toFixed(4) + " mm");
      }
    });

    // Separated layers view controls
    $("splitPdfOpacity").addEventListener("input", renderSplitView);
    $("splitCropMode").addEventListener("change", renderSplitView);
    $("splitIncludeLegend").addEventListener("change", renderSplitView);
    $("btnSplitExportAll").addEventListener("click", () => {
      const opac = parseInt($("splitPdfOpacity").value, 10);
      const incLeg = $("splitIncludeLegend").checked;
      state.layers.forEach((l, i) => {
        setTimeout(() => {
          const off = document.createElement("canvas");
          renderLayerToCanvas(off, l, opac, incLeg, 1800);
          downloadCanvasPng(off, "horizon_" + (i + 1) + "_" + sanitizeFilename(l.name) + ".png");
        }, i * 300);
      });
      showToast("Đang xuất " + state.layers.length + " bản PNG...");
    });
    $("btnSplitPrint").addEventListener("click", () => window.print());

    // Keyboard shortcuts (desktop)
    window.addEventListener("keydown", (e) => {
      if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT") return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); doRedo(); return; }
      if (e.key === "Escape") {
        draftPoints = []; rectStartWorld = null; selectedId = null; selectedType = null;
        document.querySelectorAll(".modal-overlay.is-open").forEach((m) => m.classList.remove("is-open"));
        updatePolyBar(); updateSelectionBar(); renderUiSvg(); return;
      }
      if (e.key === "Enter" && currentTool === "polygon" && draftPoints.length >= 3) { finishPolygon(); return; }
      const keyMap = { v: "edit", h: "pan", p: "polygon", r: "rect", l: "lasso", g: "bucket", m: "measure", t: "text", i: "ink" };
      const mapped = keyMap[e.key.toLowerCase()];
      if (mapped) setTool(mapped);
    });

    window.addEventListener("resize", () => {
      updateCrosshairUi();
      renderUiSvg();
      scheduleHiResRender();
    });
  }

  // Expose safe read/debug API for automated QA agents
  window.__HORIZON_DEBUG__ = {
    version: "2.0.2",
    getState: () => JSON.parse(JSON.stringify(state)),
    getMetrics: () => ({
      regionCount: state.regions.length,
      inkCount: state.inks.length,
      pinCount: state.pins.length,
      layerCount: state.layers.length,
      mmPerWorldPx: state.mmPerWorldPx,
      hasPdf: !!pdfPage,
      currentTool,
      labelMode: state.labelMode,
      isDirty
    }),
    getTransform: () => ({ ...state.view, baseCanvasScale }),
    setTool,
    zoomFit,
    zoomH2,
    importProjectObject,
    encodeBase64Utf8,
    decodeBase64Utf8,
    buildZaloSummary,
    setSpenSettings: (patch) => {
      Object.assign(state.spen, patch || {});
      updateSpenUiFromState(); updateCrosshairUi(); markDirty(true);
    },
    loadPdfArrayBuffer: async (arrayBuf, name) => {
      const okLib = await ensurePdfJs();
      if (!okLib) throw new Error("PDF.js unavailable");
      pdfDoc = await window.pdfjsLib.getDocument({ data: arrayBuf.slice(0) }).promise;
      pdfPage = await pdfDoc.getPage(1);
      state.pdfName = name || "loaded.pdf";
      $("pdfNameChip").textContent = state.pdfName;
      $("btnPdfText").textContent = "Đổi PDF";
      await renderPdfBase();
      await extractPdfTextAndAutoCalibrate();
      zoomFit(); renderAll();
    },
    resetAll: () => {
      state = createInitialState();
      historyStack = []; redoStack = [];
      selectedId = null; selectedType = null; draftPoints = [];
      renderAll(); drawFallbackCadGrid(); zoomFit();
    }
  };

  async function boot() {
    // Restore state from localStorage safely
    const saved = safeLsGet(LS_STATE_KEY);
    if (saved) {
      try {
        const obj = JSON.parse(saved);
        if (obj && Array.isArray(obj.layers)) {
          state = Object.assign(createInitialState(), obj);
          if (!state.spen) state.spen = createInitialState().spen;
          if (!state.h2Bbox) state.h2Bbox = { ...DEFAULT_H2_BBOX };
          const infoEl = $("autoSaveInfo");
          if (infoEl) {
            infoEl.textContent = "Đã khôi phục · " + (state.regions ? state.regions.length : 0) +
              " vùng, " + (state.inks ? state.inks.length : 0) + " nét";
          }
        }
      } catch (_) {}
    }

    document.body.classList.toggle("dark-cad", !!state.darkCad);
    bindStageEvents();
    bindUi();
    initSpenTestPad();
    updateSpenUiFromState();
    updateLabelBtn();
    updateScaleStrip();
    drawFallbackCadGrid();
    renderAll();
    zoomFit();

    // Restore saved PDF blob from IndexedDB if present
    try {
      const storedPdf = await loadPdfBlob();
      if (storedPdf && storedPdf.data) {
        const okLib = await ensurePdfJs();
        if (okLib) {
          pdfDoc = await window.pdfjsLib.getDocument({ data: storedPdf.data.slice(0) }).promise;
          pdfPage = await pdfDoc.getPage(1);
          state.pdfName = storedPdf.name || "saved.pdf";
          $("pdfNameChip").textContent = state.pdfName;
          $("btnPdfText").textContent = "Đổi PDF";
          await renderPdfBase();
          await extractPdfTextAndAutoCalibrate();
          applyViewTransform();
          renderAll();
        }
      }
    } catch (_) { /* Keep fallback grid cleanly */ }
  }

  try {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", boot);
    } else {
      boot();
    }
  } catch (err) {
    try { showToast("Lỗi khởi động: " + err.message, 5000); } catch (_) {}
  }
})();
