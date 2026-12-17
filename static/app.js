const TM_MODEL_URL = "https://teachablemachine.withgoogle.com/models/9OCSNFpJm/";

(() => {
  "use strict";

  const OUTDOOR_ALERT_RADIUS_M = 100;
  const INDOOR_ALERT_RADIUS_M = 20;
  const DEMO_INTERVAL_MS = 450;
  const BUMP_ACCEL_THRESHOLD = 15.0;
  const BUMP_COOLDOWN_MS = 4000;
  const TM_CONFIDENCE_THRESHOLD = 0.75;
  const TM_COOLDOWN_MS = 3500;

  const HAZARD_STYLES = {
    speed_breaker: {
      color: "#dc2626",
      label: "Speed Breaker",
      taType: "vegathadai",
      defaultSpeed: 25,
    },
    sharp_curve: {
      color: "#f97316",
      label: "Sharp Curve",
      taType: "kadumaiyana valaivu",
      defaultSpeed: 35,
    },
    damaged_road: {
      color: "#7c3aed",
      label: "Damaged Road",
      taType: "kuli / pazhudhaan saalai",
      defaultSpeed: 20,
    },
    school_zone: {
      color: "#d97706",
      label: "School Zone",
      taType: "palli pagudhi",
      defaultSpeed: 20,
    },
  };

  const state = {
    riderPhone: "+91 98765 43210",
    routesLoaded: false,
    routes: [],
    searchedRoutes: [], // [{ route, hazards }]
    currentRoute: null,
    currentHazards: [],
    alertedHazards: new Set(),
    passedHazards: new Set(),
    highestRouteProgressM: 0,
    lastPosition: null,
    map: null,
    routeLayer: null,
    hazardLayer: null,
    vehicleMarker: null,
    demoTimer: null,
    gpsWatchId: null,
    bumpDetectOn: false,
    lastBumpReportAt: 0,
    cameraOn: false,
    cameraStream: null,
    tmModel: null,
    rafId: null,
    lastTmAlertAt: 0,
    safePassCount: 0,
  };

  const dom = {
    loginScreen: document.getElementById("loginScreen"),
    loginForm: document.getElementById("loginForm"),
    riderPhoneInput: document.getElementById("riderPhoneInput"),
    enterAppBtn: document.getElementById("enterAppBtn"),
    appDashboard: document.getElementById("appDashboard"),
    changeNumberBtn: document.getElementById("changeNumberBtn"),
    nokiaCard: document.getElementById("nokiaCard"),
    alertBanner: document.getElementById("alertBanner"),
    alertBannerTag: document.getElementById("alertBannerTag"),
    alertBannerTitle: document.getElementById("alertBannerTitle"),
    alertBannerMeta: document.getElementById("alertBannerMeta"),
    safePassCount: document.getElementById("safePassCount"),
    nextHazardVal: document.getElementById("nextHazardVal"),
    distanceVal: document.getElementById("distanceVal"),
    safeSpeedVal: document.getElementById("safeSpeedVal"),
    fromInput: document.getElementById("fromInput"),
    toInput: document.getElementById("toInput"),
    searchRouteBtn: document.getElementById("searchRouteBtn"),
    searchStatus: document.getElementById("searchStatus"),
    driveModeStatus: document.getElementById("driveModeStatus"),
    routeSelect: document.getElementById("routeSelect"),
    demoBtn: document.getElementById("demoBtn"),
    gpsBtn: document.getElementById("gpsBtn"),
    bumpDetectBtn: document.getElementById("bumpDetectBtn"),
    nightModeBtn: document.getElementById("nightModeBtn"),
    loadCsvBtn: document.getElementById("loadCsvBtn"),
    cameraBtn: document.getElementById("cameraBtn"),
    indoorToggle: document.getElementById("indoorToggle"),
    bumpSensorReadout: document.getElementById("bumpSensorReadout"),
    gpsStatusPill: document.getElementById("gpsStatusPill"),
    cameraPanel: document.getElementById("cameraPanel"),
    webcam: document.getElementById("webcam"),
    cameraStatus: document.getElementById("cameraStatus"),
    driverPhoneInput: document.getElementById("driverPhoneInput"),
    nokiaSmsBody: document.getElementById("nokiaSmsBody"),
    nokiaIvrBody: document.getElementById("nokiaIvrBody"),
  };

  function getHazardStyle(type) {
    return HAZARD_STYLES[type] || HAZARD_STYLES.speed_breaker;
  }

  function getAlertRadiusMeters() {
    return dom.indoorToggle.checked ? INDOOR_ALERT_RADIUS_M : OUTDOOR_ALERT_RADIUS_M;
  }

  function getDriverPhone() {
    return (dom.driverPhoneInput?.value || "").trim() || "+91 98765 43210";
  }

  function getDistanceMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) *
        Math.cos(toRad(lat2)) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  function computeBearingDegrees(lat1, lon1, lat2, lon2) {
    const toRad = (d) => (d * Math.PI) / 180;
    const toDeg = (r) => (r * 180) / Math.PI;
    const phi1 = toRad(lat1);
    const phi2 = toRad(lat2);
    const dLam = toRad(lon2 - lon1);
    const y = Math.sin(dLam) * Math.cos(phi2);
    const x =
      Math.cos(phi1) * Math.sin(phi2) -
      Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLam);
    return (toDeg(Math.atan2(y, x)) + 360) % 360;
  }

  function projectPointOntoRoute(lat, lng, waypoints) {
    if (!waypoints || waypoints.length === 0) {
      return { progressM: 0, distanceToRouteM: Infinity };
    }
    if (waypoints.length === 1) {
      return {
        progressM: 0,
        distanceToRouteM: getDistanceMeters(lat, lng, waypoints[0][0], waypoints[0][1]),
      };
    }

    const cosLat = Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
    const mPerDegLat = 111320;
    const mPerDegLon = 111320 * cosLat;

    let cumulativeM = 0;
    let bestProgressM = 0;
    let bestDistM = Infinity;

    for (let i = 0; i < waypoints.length - 1; i++) {
      const [alat, alon] = waypoints[i];
      const [blat, blon] = waypoints[i + 1];
      const segLenM = getDistanceMeters(alat, alon, blat, blon);

      const ax = (alon - lng) * mPerDegLon;
      const ay = (alat - lat) * mPerDegLat;
      const bx = (blon - lng) * mPerDegLon;
      const by = (blat - lat) * mPerDegLat;

      const dx = bx - ax;
      const dy = by - ay;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));

      const px = ax + t * dx;
      const py = ay + t * dy;
      const distM = Math.hypot(px, py);

      if (distM < bestDistM) {
        bestDistM = distM;
        bestProgressM = cumulativeM + segLenM * t;
      }
      cumulativeM += segLenM;
    }

    return { progressM: bestProgressM, distanceToRouteM: bestDistM };
  }

  function annotateHazardRouteProgress(waypoints, hazards) {
    hazards.forEach((haz) => {
      const proj = projectPointOntoRoute(haz.lat, haz.lng, waypoints);
      haz._routeProgressM = proj.progressM;
    });
  }

  function setDriveModeStatus(label, isRunning = false) {
    dom.driveModeStatus.textContent = label;
    dom.driveModeStatus.classList.toggle("running", isRunning);
  }

  function showAlertBanner({ tag, title, meta, isDamaged = false }) {
    dom.alertBannerTag.textContent = tag;
    dom.alertBannerTitle.textContent = title;
    dom.alertBannerMeta.textContent = meta;
    dom.alertBanner.classList.toggle("damaged-alert", isDamaged);
    dom.alertBanner.classList.remove("hidden");
  }

  function hideAlertBanner() {
    dom.alertBanner.classList.add("hidden");
    dom.alertBanner.classList.remove("damaged-alert");
  }

  function speakText(englishText, tamilText = "") {
    if (!("speechSynthesis" in window)) return;
    try {
      window.speechSynthesis.cancel();
      const en = new SpeechSynthesisUtterance(englishText);
      en.lang = "en-IN";
      en.rate = 1.02;
      window.speechSynthesis.speak(en);

      if (tamilText) {
        const ta = new SpeechSynthesisUtterance(tamilText);
        ta.lang = "en-IN";
        ta.rate = 0.96;
        window.speechSynthesis.speak(ta);
      }
    } catch (err) {
      console.warn("Speech synthesis unavailable:", err);
    }
  }

  function initMap() {
    if (state.map) {
      state.map.invalidateSize();
      return;
    }
    state.map = L.map("map", { zoomControl: true }).setView([10.99, 76.95], 13);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: "&copy; OpenStreetMap contributors",
    }).addTo(state.map);

    state.routeLayer = L.layerGroup().addTo(state.map);
    state.hazardLayer = L.layerGroup().addTo(state.map);
  }

  function ensureVehicleMarker(lat, lng) {
    if (!state.map) return;
    if (!state.vehicleMarker) {
      state.vehicleMarker = L.circleMarker([lat, lng], {
        radius: 9,
        color: "#ffffff",
        weight: 2,
        fillColor: "#22c55e",
        fillOpacity: 1,
      }).addTo(state.map);
      state.vehicleMarker.bindPopup("Your Vehicle");
    } else {
      state.vehicleMarker.setLatLng([lat, lng]);
    }
  }

  function refreshRouteSelect(selectedId) {
    dom.routeSelect.innerHTML = "";
    const seenLabels = new Set();

    state.searchedRoutes.forEach(({ route }) => {
      const label = `[OSRM] ${route.name}`;
      if (seenLabels.has(label)) return;
      seenLabels.add(label);
      const opt = document.createElement("option");
      opt.value = route.id;
      opt.textContent = label;
      dom.routeSelect.appendChild(opt);
    });
    state.routes.forEach((route) => {
      if (seenLabels.has(route.name)) return;
      seenLabels.add(route.name);
      const opt = document.createElement("option");
      opt.value = route.id;
      opt.textContent = route.name;
      dom.routeSelect.appendChild(opt);
    });
    if (selectedId) {
      dom.routeSelect.value = selectedId;
    }
  }

  async function loadRoutes() {
    try {
      const res = await fetch("/api/routes");
      if (!res.ok) throw new Error("Failed to load routes");
      state.routes = await res.json();
      refreshRouteSelect(state.routes[0]?.id);
      if (state.routes.length > 0) {
        await selectRoute(state.routes[0].id);
      }
    } catch (err) {
      console.error("Error loading routes:", err);
    }
  }

  function clearMapLayers() {
    if (state.routeLayer) state.routeLayer.clearLayers();
    if (state.hazardLayer) state.hazardLayer.clearLayers();
    if (state.vehicleMarker && state.map) {
      state.map.removeLayer(state.vehicleMarker);
      state.vehicleMarker = null;
    }
  }

  async function selectRoute(routeId) {
    stopDemoDrive();
    stopLiveGps();

    clearMapLayers();
    state.alertedHazards.clear();
    state.passedHazards.clear();
    state.highestRouteProgressM = 0;
    hideAlertBanner();

    dom.loadCsvBtn.classList.remove("active");
    dom.loadCsvBtn.textContent = "Load CSV Dataset";

    let route = null;
    let hazards = [];

    const searched = state.searchedRoutes.find((item) => item.route.id === routeId);
    if (searched) {
      route = searched.route;
      hazards = [...searched.hazards];
    } else {
      route = state.routes.find((r) => r.id === routeId);
      if (!route) return;
      const hazRes = await fetch(`/api/hazards/${encodeURIComponent(routeId)}`);
      hazards = hazRes.ok ? await hazRes.json() : [];
    }

    state.currentRoute = route;
    state.currentHazards = hazards;
    annotateHazardRouteProgress(route.waypoints, state.currentHazards);

    renderRouteOnMap(route, state.currentHazards, {
      fitBounds: true,
      resetVehicleToStart: true,
    });

    if (route.waypoints.length > 0) {
      const [startLat, startLng] = route.waypoints[0];
      checkNearestHazard(startLat, startLng, { checkAlerts: false, routeProgressM: 0 });
    } else {
      checkNearestHazard(null, null, { checkAlerts: false });
    }

    setDriveModeStatus("Route Ready", false);
  }

  function renderRouteOnMap(
    route,
    hazards,
    options = { fitBounds: true, resetVehicleToStart: true }
  ) {
    if (state.routeLayer) state.routeLayer.clearLayers();
    if (state.hazardLayer) state.hazardLayer.clearLayers();

    if (options.resetVehicleToStart && state.vehicleMarker && state.map) {
      state.map.removeLayer(state.vehicleMarker);
      state.vehicleMarker = null;
    }

    let polyline = null;
    if (route?.waypoints?.length >= 2) {
      polyline = L.polyline(route.waypoints, {
        color: "#f97316",
        weight: 5,
        opacity: 0.92,
      }).addTo(state.routeLayer);
    }

    const circleRadius = dom.indoorToggle.checked ? 20 : 45;
    hazards.forEach((haz) => {
      const style = getHazardStyle(haz.type);
      const circle = L.circle([haz.lat, haz.lng], {
        radius: circleRadius,
        color: style.color,
        fillColor: style.color,
        fillOpacity: 0.35,
        weight: 2.5,
      }).addTo(state.hazardLayer);

      circle.bindPopup(
        `<strong>${style.label}: ${haz.name}</strong><br/>` +
          `Safe Speed: ${haz.safe_speed_kmh} km/h`
      );
    });

    if (options.resetVehicleToStart && route?.waypoints?.length > 0) {
      ensureVehicleMarker(route.waypoints[0][0], route.waypoints[0][1]);
    }

    if (options.fitBounds && state.map) {
      if (polyline) {
        state.map.fitBounds(polyline.getBounds(), { padding: [26, 26] });
      } else if (hazards.length > 0) {
        const bounds = L.latLngBounds(hazards.map((h) => [h.lat, h.lng]));
        state.map.fitBounds(bounds, { padding: [30, 30], maxZoom: 15 });
      }
    }
  }

  function checkNearestHazard(lat, lng, options = { checkAlerts: true }) {
    if (lat === null || lng === null || Number.isNaN(lat) || Number.isNaN(lng)) {
      dom.nextHazardVal.textContent = "--";
      dom.distanceVal.textContent = "--";
      dom.safeSpeedVal.textContent = "--";
      return;
    }

    state.lastPosition = { lat, lng };
    ensureVehicleMarker(lat, lng);

    if (state.currentHazards.length === 0) {
      dom.nextHazardVal.textContent = "No Hazards";
      dom.distanceVal.textContent = "--";
      dom.safeSpeedVal.textContent = "--";
      return;
    }

    if (typeof options.routeProgressM === "number") {
      if (options.routeProgressM > state.highestRouteProgressM) {
        state.highestRouteProgressM = options.routeProgressM;
      }
    } else if (state.currentRoute?.waypoints?.length >= 2) {
      const proj = projectPointOntoRoute(lat, lng, state.currentRoute.waypoints);
      if (proj.distanceToRouteM <= 120 && proj.progressM > state.highestRouteProgressM) {
        state.highestRouteProgressM = proj.progressM;
      }
    }

    state.currentHazards.forEach((haz) => {
      if (
        typeof haz._routeProgressM === "number" &&
        haz._routeProgressM < state.highestRouteProgressM - 20
      ) {
        state.passedHazards.add(haz.id);
      }
    });

    const upcoming = state.currentHazards.filter(
      (haz) => !state.alertedHazards.has(haz.id) && !state.passedHazards.has(haz.id)
    );

    if (upcoming.length === 0) {
      dom.nextHazardVal.textContent = "Route Clear";
      dom.distanceVal.textContent = "0 m";
      dom.safeSpeedVal.textContent = "--";
      return;
    }

    const distances = upcoming
      .map((haz) => ({
        hazard: haz,
        distM: Math.round(getDistanceMeters(lat, lng, haz.lat, haz.lng)),
      }))
      .sort((a, b) => a.distM - b.distM);

    const nearest = distances[0];
    dom.nextHazardVal.textContent = nearest.hazard.name;
    dom.distanceVal.textContent = `${nearest.distM} m`;
    dom.safeSpeedVal.textContent = `${nearest.hazard.safe_speed_kmh} km/h`;

    if (!options.checkAlerts) return;

    const triggerRadius = getAlertRadiusMeters();
    distances.forEach(({ hazard, distM }) => {
      if (distM <= triggerRadius && !state.alertedHazards.has(hazard.id)) {
        triggerPredictiveAlert(hazard, distM);
      }
    });
  }

  async function triggerPredictiveAlert(hazard, distM) {
    state.alertedHazards.add(hazard.id);
    state.passedHazards.add(hazard.id);

    const style = getHazardStyle(hazard.type);
    const liveDistM = Math.max(0, Math.round(distM));

    const enMessage = `${hazard.name} in ${liveDistM} meters. Slow down to ${hazard.safe_speed_kmh} km/h.`;
    const taMessage = `Munnadi ${liveDistM} meter-la ${style.taType} ulladhu. Vegathai ${hazard.safe_speed_kmh} kuraikkavum.`;

    showAlertBanner({
      tag: `${getAlertRadiusMeters()}M ALERT • ${style.label.toUpperCase()}`,
      title: `${hazard.name} in ${liveDistM}m`,
      meta: enMessage,
      isDamaged: hazard.type === "damaged_road",
    });

    speakText(enMessage, taMessage);

    try {
      const smsRes = await fetch("/api/alert-button-phone", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          phone: getDriverPhone(),
          hazard_name: hazard.name,
          message_ta: taMessage,
          message_en: enMessage,
          distance_m: liveDistM,
        }),
      });
      if (smsRes.ok) {
        const smsData = await smsRes.json();
        dom.nokiaSmsBody.textContent = smsData.sms_payload.body;
        dom.nokiaIvrBody.textContent = `IVR (ta-IN): "${smsData.tamil_voice_script.ivr_prompt}"`;
        if (dom.nokiaCard) {
          dom.nokiaCard.classList.add("flash-alert");
          setTimeout(() => dom.nokiaCard.classList.remove("flash-alert"), 900);
        }
      }
    } catch (err) {
      console.error("Button phone alert failed:", err);
    }

    try {
      const passRes = await fetch("/api/safe-pass", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          phone: getDriverPhone(),
          hazard_id: hazard.id,
        }),
      });
      if (passRes.ok) {
        const passData = await passRes.json();
        state.safePassCount = passData.safe_pass;
        dom.safePassCount.textContent = String(passData.safe_pass);
      }
    } catch (err) {
      console.error("Safe pass logging failed:", err);
    }
  }

  function interpolateAtRouteDistance(waypoints, targetDistM) {
    let traveled = 0;
    for (let i = 0; i < waypoints.length - 1; i++) {
      const [lat1, lng1] = waypoints[i];
      const [lat2, lng2] = waypoints[i + 1];
      const segLen = getDistanceMeters(lat1, lng1, lat2, lng2);
      if (segLen <= 0) continue;
      if (traveled + segLen >= targetDistM) {
        const ratio = (targetDistM - traveled) / segLen;
        return [lat1 + (lat2 - lat1) * ratio, lng1 + (lng2 - lng1) * ratio];
      }
      traveled += segLen;
    }
    return waypoints[waypoints.length - 1];
  }

  function buildDemoPath(waypoints, hazards) {
    let totalDistM = 0;
    for (let i = 0; i < waypoints.length - 1; i++) {
      totalDistM += getDistanceMeters(
        waypoints[i][0],
        waypoints[i][1],
        waypoints[i + 1][0],
        waypoints[i + 1][1]
      );
    }
    if (totalDistM <= 0) {
      return waypoints.map((p, i) => ({ lat: p[0], lng: p[1], progressM: i }));
    }

    const hazardProgress = hazards
      .map((h) => h._routeProgressM)
      .filter((v) => typeof v === "number");

    const path = [];
    let cursor = 0;
    while (cursor < totalDistM) {
      const pt = interpolateAtRouteDistance(waypoints, cursor);
      path.push({ lat: pt[0], lng: pt[1], progressM: cursor });
      const nearHazard = hazardProgress.some((hp) => Math.abs(hp - cursor) <= 180);
      const stepM = nearHazard ? 30 : Math.min(150, Math.max(35, totalDistM / 35));
      cursor += stepM;
    }

    const last = waypoints[waypoints.length - 1];
    path.push({ lat: last[0], lng: last[1], progressM: totalDistM });
    return path;
  }

  function stopDemoDrive() {
    if (state.demoTimer !== null) {
      clearInterval(state.demoTimer);
      state.demoTimer = null;
    }
    dom.demoBtn.classList.remove("active");
    dom.demoBtn.textContent = "Start Demo Drive";
  }

  function startDemoDrive() {
    if (state.demoTimer !== null) {
      stopDemoDrive();
      setDriveModeStatus("Demo Stopped", false);
      return;
    }

    const waypoints = state.currentRoute?.waypoints || [];
    if (waypoints.length < 2) {
      setDriveModeStatus("Select or load a route first", false);
      return;
    }

    stopLiveGps();
    state.alertedHazards.clear();
    state.passedHazards.clear();
    state.highestRouteProgressM = 0;
    hideAlertBanner();

    const path = buildDemoPath(waypoints, state.currentHazards);
    let idx = 0;

    dom.demoBtn.classList.add("active");
    dom.demoBtn.textContent = "Stop Demo";
    setDriveModeStatus("Demo Drive Active", true);

    checkNearestHazard(path[0].lat, path[0].lng, {
      checkAlerts: true,
      routeProgressM: path[0].progressM,
    });
    idx = 1;

    state.demoTimer = setInterval(() => {
      if (idx >= path.length) {
        stopDemoDrive();
        setDriveModeStatus("Demo Complete", false);
        return;
      }
      const step = path[idx];
      checkNearestHazard(step.lat, step.lng, {
        checkAlerts: true,
        routeProgressM: step.progressM,
      });
      if (state.map) {
        state.map.panTo([step.lat, step.lng], { animate: true });
      }
      idx += 1;
    }, DEMO_INTERVAL_MS);
  }

  function stopLiveGps() {
    if (state.gpsWatchId !== null && "geolocation" in navigator) {
      navigator.geolocation.clearWatch(state.gpsWatchId);
      state.gpsWatchId = null;
    }
    dom.gpsBtn.classList.remove("active");
    dom.gpsBtn.textContent = "Live GPS: OFF";
    dom.gpsStatusPill.textContent = "GPS Idle";
    dom.gpsStatusPill.classList.remove("active");
  }

  function toggleLiveGps() {
    if (state.gpsWatchId !== null) {
      stopLiveGps();
      setDriveModeStatus("Live GPS Stopped", false);
      return;
    }

    if (!("geolocation" in navigator)) {
      dom.gpsStatusPill.textContent = "GPS Unsupported";
      return;
    }

    stopDemoDrive();
    state.alertedHazards.clear();
    state.passedHazards.clear();
    state.highestRouteProgressM = 0;
    hideAlertBanner();

    dom.gpsBtn.classList.add("active");
    dom.gpsBtn.textContent = "Live GPS: ON";
    dom.gpsStatusPill.textContent = "GPS Searching...";
    setDriveModeStatus("Live GPS Active", true);

    state.gpsWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        const { latitude, longitude, accuracy } = pos.coords;
        ensureVehicleMarker(latitude, longitude);
        if (state.map) {
          state.map.panTo([latitude, longitude], { animate: true });
        }
        checkNearestHazard(latitude, longitude, { checkAlerts: true });
        dom.gpsStatusPill.textContent = `GPS Live (±${Math.round(accuracy || 0)}m)`;
        dom.gpsStatusPill.classList.add("active");
      },
      (err) => {
        if (err.code === 3) {
          dom.gpsStatusPill.textContent = "GPS Searching...";
          return;
        }
        dom.gpsStatusPill.textContent = `GPS Error: ${err.message}`;
        stopLiveGps();
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 5000 }
    );
  }

  // 2. Live OSRM Route & Curve Detection (Nominatim + OSRM directly)
  async function geocodeNominatim(query) {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(
      query
    )}`;
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`Geocoding failed (${res.status})`);
    const items = await res.json();
    if (!items || items.length === 0) {
      throw new Error(`Location not found: ${query}`);
    }
    return {
      lat: parseFloat(items[0].lat),
      lng: parseFloat(items[0].lon),
      label: items[0].display_name.split(",")[0],
    };
  }

  function detectSharpCurvesFromPolyline(waypoints, routeId) {
    const curves = [];
    for (let i = 1; i < waypoints.length - 1; i++) {
      const [lat1, lng1] = waypoints[i - 1];
      const [lat2, lng2] = waypoints[i];
      const [lat3, lng3] = waypoints[i + 1];

      if (
        getDistanceMeters(lat1, lng1, lat2, lng2) < 10 ||
        getDistanceMeters(lat2, lng2, lat3, lng3) < 10
      ) {
        continue;
      }

      const b1 = computeBearingDegrees(lat1, lng1, lat2, lng2);
      const b2 = computeBearingDegrees(lat2, lng2, lat3, lng3);
      let delta = Math.abs(b2 - b1);
      if (delta > 180) delta = 360 - delta;

      if (delta > 32) {
        const tooClose = curves.some(
          (c) => getDistanceMeters(lat2, lng2, c.lat, c.lng) < 120
        );
        if (tooClose) continue;

        const num = curves.length + 1;
        curves.push({
          id: `${routeId}_curve_${num}`,
          route_id: routeId,
          type: "sharp_curve",
          name: `Sharp Curve #${num} (${Math.round(delta)}°)`,
          lat: lat2,
          lng: lng2,
          safe_speed_kmh: 35,
          alert_ta: "Munnadi kadumaiyana valaivu ulladhu. Vegathai 35 kuraikkavum.",
          alert_en: `Sharp Curve #${num} ahead. Slow down to 35 km/h.`,
        });
      }
    }
    return curves;
  }

  function distributeRouteHazards(waypoints, routeId, existingCurves) {
    let totalDistM = 0;
    for (let i = 0; i < waypoints.length - 1; i++) {
      totalDistM += getDistanceMeters(
        waypoints[i][0],
        waypoints[i][1],
        waypoints[i + 1][0],
        waypoints[i + 1][1]
      );
    }

    // Space speed_breaker & damaged_road every ~380-480m (capped to avoid clutter on long routes)
    const spacingM = Math.max(380, totalDistM / 12);
    const added = [];
    let bumpCount = 0;
    let damagedCount = 0;
    let cursor = spacingM * 0.6;
    let toggle = 0;

    while (cursor < totalDistM - 80 && added.length < 14) {
      const pt = interpolateAtRouteDistance(waypoints, cursor);
      cursor += spacingM;

      const crowded = [...existingCurves, ...added].some(
        (h) => getDistanceMeters(pt[0], pt[1], h.lat, h.lng) < 120
      );
      if (crowded) {
        toggle += 1;
        continue;
      }

      if (toggle % 2 === 0) {
        bumpCount += 1;
        added.push({
          id: `${routeId}_bump_${bumpCount}`,
          route_id: routeId,
          type: "speed_breaker",
          name: `Speed Breaker #${bumpCount}`,
          lat: pt[0],
          lng: pt[1],
          safe_speed_kmh: 25,
          alert_ta: "Munnadi vegathadai ulladhu. Vegathai 25 kuraikkavum.",
          alert_en: `Speed Breaker #${bumpCount} ahead. Slow down to 25 km/h.`,
        });
      } else {
        damagedCount += 1;
        added.push({
          id: `${routeId}_damaged_${damagedCount}`,
          route_id: routeId,
          type: "damaged_road",
          name: `Damaged Road Patch #${damagedCount}`,
          lat: pt[0],
          lng: pt[1],
          safe_speed_kmh: 20,
          alert_ta: "Munnadi kuli / pazhudhaan saalai ulladhu. Vegathai 20 kuraikkavum.",
          alert_en: `Damaged Road Patch #${damagedCount} ahead. Slow down to 20 km/h.`,
        });
      }
      toggle += 1;
    }

    return [...existingCurves, ...added];
  }

  async function searchCoimbatoreRoute() {
    const fromText = dom.fromInput.value.trim();
    const toText = dom.toInput.value.trim();
    if (!fromText || !toText) {
      dom.searchStatus.textContent = "Enter both From and To locations.";
      dom.searchStatus.classList.remove("hidden");
      return;
    }

    dom.searchRouteBtn.disabled = true;
    dom.searchRouteBtn.textContent = "Loading Road Path...";
    dom.searchStatus.textContent = "Geocoding via Nominatim and fetching OSRM road path...";
    dom.searchStatus.classList.remove("hidden");

    try {
      const [startGeo, endGeo] = await Promise.all([
        geocodeNominatim(fromText),
        geocodeNominatim(toText),
      ]);

      const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${startGeo.lng},${startGeo.lat};${endGeo.lng},${endGeo.lat}?overview=full&geometries=geojson`;
      const osrmRes = await fetch(osrmUrl);
      if (!osrmRes.ok) throw new Error(`OSRM error (${osrmRes.status})`);
      const osrmData = await osrmRes.json();
      if (!osrmData.routes || osrmData.routes.length === 0) {
        throw new Error("No driving route found between locations.");
      }

      const primary = osrmData.routes[0];
      const waypoints = primary.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
      const routeName = `${startGeo.label} → ${endGeo.label}`;
      const osrmLabel = `[OSRM] ${routeName}`;

      const existingIdx = state.searchedRoutes.findIndex(
        (item) => item.route.name === routeName
      );
      const existingOption = Array.from(dom.routeSelect.options).find(
        (opt) => opt.textContent === osrmLabel
      );

      const routeId =
        existingIdx >= 0
          ? state.searchedRoutes[existingIdx].route.id
          : existingOption
          ? existingOption.value
          : `osrm_${Date.now()}`;

      const routeObj = {
        id: routeId,
        name: routeName,
        description: `OSRM route (${Math.round(primary.distance)}m)`,
        waypoints,
      };

      const curves = detectSharpCurvesFromPolyline(waypoints, routeId);
      const hazards = distributeRouteHazards(waypoints, routeId, curves);

      if (existingIdx >= 0) {
        state.searchedRoutes[existingIdx] = { route: routeObj, hazards };
      } else {
        state.searchedRoutes.unshift({ route: routeObj, hazards });
      }
      refreshRouteSelect(routeId);
      dom.routeSelect.value = routeId;
      await selectRoute(routeId);

      const bumpN = hazards.filter((h) => h.type === "speed_breaker").length;
      const curveN = hazards.filter((h) => h.type === "sharp_curve").length;
      const dmgN = hazards.filter((h) => h.type === "damaged_road").length;
      dom.searchStatus.textContent = `Loaded ${Math.round(
        primary.distance
      )}m OSRM road path: ${curveN} Sharp Curves (>32°), ${bumpN} Speed Breakers, ${dmgN} Damaged Patches.`;
    } catch (err) {
      console.error("Route search error:", err);
      dom.searchStatus.textContent = `Route lookup failed: ${err.message}`;
    } finally {
      dom.searchRouteBtn.disabled = false;
      dom.searchRouteBtn.textContent = "Load Road Path & Hazards";
    }
  }

  // 3. Zero-Click Auto Speed Breaker Detector (DeviceMotionEvent)
  async function handleMotionEvent(event) {
    if (!state.bumpDetectOn) return;
    const acc = event.accelerationIncludingGravity || event.acceleration;
    if (!acc) return;

    const ax = acc.x || 0;
    const ay = acc.y || 0;
    const az = acc.z || 0;
    const magnitude = Math.sqrt(ax * ax + ay * ay + az * az);

    dom.bumpSensorReadout.textContent = `Bump Sensor: ${magnitude.toFixed(1)} m/s²`;

    const now = Date.now();
    if (magnitude > BUMP_ACCEL_THRESHOLD && now - state.lastBumpReportAt >= BUMP_COOLDOWN_MS) {
      state.lastBumpReportAt = now;
      await autoReportDetectedSpeedBreaker();
    }
  }

  async function autoReportDetectedSpeedBreaker() {
    const pos =
      state.lastPosition ||
      (state.currentRoute?.waypoints?.[0]
        ? { lat: state.currentRoute.waypoints[0][0], lng: state.currentRoute.waypoints[0][1] }
        : { lat: 10.99, lng: 76.95 });

    try {
      const res = await fetch("/api/report-hazard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lat: pos.lat,
          lng: pos.lng,
          type: "speed_breaker",
          name: "Auto-Detected Speed Breaker",
          safe_speed_kmh: 25,
          route_id: state.currentRoute?.id || "reported_live",
        }),
      });
      if (!res.ok) return;
      const saved = await res.json();

      state.currentHazards.push(saved);
      state.alertedHazards.add(saved.id);
      if (state.currentRoute?.waypoints?.length >= 2) {
        annotateHazardRouteProgress(state.currentRoute.waypoints, state.currentHazards);
      }

      renderRouteOnMap(state.currentRoute, state.currentHazards, {
        fitBounds: false,
        resetVehicleToStart: false,
      });

      showAlertBanner({
        tag: "AUTO BUMP DETECTED",
        title: "Speed breaker detected and mapped",
        meta: `Logged at (${saved.lat.toFixed(5)}, ${saved.lng.toFixed(5)})`,
      });
      speakText("Speed breaker detected and mapped.");
    } catch (err) {
      console.error("Failed to report auto-detected speed breaker:", err);
    }
  }

  async function toggleAutoBumpDetect() {
    if (state.bumpDetectOn) {
      state.bumpDetectOn = false;
      window.removeEventListener("devicemotion", handleMotionEvent);
      dom.bumpDetectBtn.classList.remove("active");
      dom.bumpDetectBtn.textContent = "Auto Bump Detect: OFF";
      dom.bumpSensorReadout.classList.remove("active");
      return;
    }

    if (
      typeof DeviceMotionEvent !== "undefined" &&
      typeof DeviceMotionEvent.requestPermission === "function"
    ) {
      try {
        const perm = await DeviceMotionEvent.requestPermission();
        if (perm !== "granted") {
          dom.bumpSensorReadout.textContent = "Bump Sensor: Permission Denied";
          return;
        }
      } catch (err) {
        console.warn("DeviceMotion permission error:", err);
        dom.bumpSensorReadout.textContent = "Bump Sensor: Denied";
        return;
      }
    }

    state.bumpDetectOn = true;
    window.addEventListener("devicemotion", handleMotionEvent);
    dom.bumpDetectBtn.classList.add("active");
    dom.bumpDetectBtn.textContent = "Auto Bump Detect: ON";
    dom.bumpSensorReadout.classList.add("active");
  }

  // 4. Custom Teachable Machine Camera AI
  function stopCameraAI() {
    state.cameraOn = false;
    if (state.rafId !== null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    if (state.cameraStream) {
      state.cameraStream.getTracks().forEach((t) => t.stop());
      state.cameraStream = null;
    }
    dom.webcam.srcObject = null;
    dom.cameraPanel.classList.add("hidden");
    dom.cameraBtn.classList.remove("active");
    dom.cameraBtn.textContent = "Enable Camera AI";
  }

  async function toggleCameraAI() {
    if (state.cameraOn) {
      stopCameraAI();
      return;
    }

    dom.cameraPanel.classList.remove("hidden");
    dom.cameraBtn.classList.add("active");
    dom.cameraBtn.textContent = "Disable Camera AI";
    state.cameraOn = true;

    if (TM_MODEL_URL.includes("YOUR_MODEL_ID")) {
      dom.cameraStatus.textContent = "Paste your Teachable Machine model URL in app.js";
      return;
    }

    dom.cameraStatus.textContent = "Loading Teachable Machine model.json & metadata.json...";

    try {
      if (!state.tmModel) {
        const modelURL = `${TM_MODEL_URL}model.json`;
        const metadataURL = `${TM_MODEL_URL}metadata.json`;
        state.tmModel = await tmImage.load(modelURL, metadataURL);
      }

      if (!state.cameraOn) return;

      dom.cameraStatus.textContent = "Model loaded. Opening camera...";
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment" },
          audio: false,
        });
      } catch (_envErr) {
        stream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: false,
        });
      }

      if (!state.cameraOn) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      state.cameraStream = stream;
      dom.webcam.srcObject = stream;
      await dom.webcam.play();

      dom.cameraStatus.textContent = "Camera AI active: scanning road surface...";
      runTeachableMachineLoop();
    } catch (err) {
      const classes = state.tmModel?.getClassLabels?.()?.join(", ");
      const prefix = classes ? `Model loaded (${classes}). ` : "";
      dom.cameraStatus.textContent = `${prefix}Camera unavailable: ${err.message}`;
    }
  }

  async function runTeachableMachineLoop() {
    if (!state.cameraOn || !state.tmModel) return;

    if (dom.webcam.readyState >= 2) {
      try {
        const predictions = await state.tmModel.predict(dom.webcam);
        const sorted = [...predictions].sort((a, b) => b.probability - a.probability);
        const top = sorted[0];

        dom.cameraStatus.textContent = sorted
          .map((p) => `${p.className}: ${(p.probability * 100).toFixed(0)}%`)
          .join(" | ");

        const now = Date.now();
        if (top && top.probability > TM_CONFIDENCE_THRESHOLD && now - state.lastTmAlertAt >= TM_COOLDOWN_MS) {
          const cls = top.className.toLowerCase();
          if (cls.includes("speed") || cls.includes("breaker")) {
            state.lastTmAlertAt = now;
            const enMsg = "Camera AI detected Speed Breaker ahead. Slow down to 25 km/h.";
            const taMsg = "Munnadi camera-la vegathadai therigiradhu. Vegathai 25 kuraikkavum.";
            showAlertBanner({
              tag: "CAMERA AI • SPEED BREAKER",
              title: `${top.className} (${Math.round(top.probability * 100)}%)`,
              meta: enMsg,
              isDamaged: false,
            });
            speakText(enMsg, taMsg);
          } else if (cls.includes("pothole") || cls.includes("damaged")) {
            state.lastTmAlertAt = now;
            const enMsg = "Camera AI detected Damaged Road / Pothole. Slow down to 20 km/h.";
            const taMsg = "Munnadi camera-la kuli / pazhudhaan saalai therigiradhu. Vegathai 20 kuraikkavum.";
            showAlertBanner({
              tag: "CAMERA AI • DAMAGED ROAD",
              title: `${top.className} (${Math.round(top.probability * 100)}%)`,
              meta: enMsg,
              isDamaged: true,
            });
            speakText(enMsg, taMsg);
          }
        }
      } catch (err) {
        console.warn("Teachable Machine prediction error:", err);
      }
    }

    if (state.cameraOn) {
      state.rafId = requestAnimationFrame(runTeachableMachineLoop);
    }
  }

  // Load CSV Dataset
  async function loadCsvDataset() {
    dom.loadCsvBtn.disabled = true;
    dom.loadCsvBtn.textContent = "Loading CSV...";

    try {
      const res = await fetch("/api/dataset-hazards");
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "CSV fetch failed");

      const csvHazards = data.hazards || [];
      const existingIds = new Set(state.currentHazards.map((h) => h.id));
      let added = 0;
      csvHazards.forEach((h) => {
        if (!existingIds.has(h.id)) {
          state.currentHazards.push(h);
          existingIds.add(h.id);
          added += 1;
        }
      });

      if (state.currentRoute?.waypoints?.length >= 2) {
        annotateHazardRouteProgress(state.currentRoute.waypoints, state.currentHazards);
      }

      renderRouteOnMap(state.currentRoute, state.currentHazards, {
        fitBounds: false,
        resetVehicleToStart: false,
      });

      if (state.map && state.currentHazards.length > 0) {
        const bounds = L.latLngBounds(state.currentHazards.map((h) => [h.lat, h.lng]));
        state.map.fitBounds(bounds, { padding: [26, 26], maxZoom: 14 });
      }

      if (state.lastPosition) {
        checkNearestHazard(state.lastPosition.lat, state.lastPosition.lng, {
          checkAlerts: state.gpsWatchId !== null || state.demoTimer !== null,
        });
      }

      dom.loadCsvBtn.classList.add("active");
      dom.loadCsvBtn.textContent = `CSV Loaded (${data.count})`;
      setDriveModeStatus(`CSV Merged (+${added})`, false);
    } catch (err) {
      console.error("CSV load failed:", err);
      dom.loadCsvBtn.textContent = "Load CSV Dataset";
    } finally {
      dom.loadCsvBtn.disabled = false;
    }
  }

  // 5. Night Visibility Mode (manual toggle + 18:30 to 05:30 auto-enable)
  function applyNightMode(enabled) {
    document.body.classList.toggle("night-mode", enabled);
    dom.nightModeBtn.classList.toggle("active", enabled);
    dom.nightModeBtn.textContent = enabled
      ? "Night Visibility Mode: ON"
      : "Night Visibility Mode: OFF";
  }

  function toggleNightMode() {
    const next = !document.body.classList.contains("night-mode");
    applyNightMode(next);
  }

  function checkAutoNightMode() {
    const now = new Date();
    const minutes = now.getHours() * 60 + now.getMinutes();
    const isNightWindow = minutes >= 18 * 60 + 30 || minutes <= 5 * 60 + 30;
    if (isNightWindow) {
      applyNightMode(true);
    }
  }

  function enterDashboard(e) {
    if (e) e.preventDefault();
    const entered = (dom.riderPhoneInput?.value || "").trim() || "+91 98765 43210";
    state.riderPhone = entered;
    if (dom.driverPhoneInput) {
      dom.driverPhoneInput.value = entered;
    }

    dom.loginScreen.classList.add("hidden");
    dom.appDashboard.classList.remove("hidden");

    initMap();
    if (!state.routesLoaded) {
      state.routesLoaded = true;
      loadRoutes();
    } else if (state.map) {
      setTimeout(() => {
        state.map.invalidateSize();
      }, 60);
    }
  }

  function returnToLoginScreen() {
    stopDemoDrive();
    stopLiveGps();
    stopCameraAI();
    if (dom.riderPhoneInput) {
      dom.riderPhoneInput.value = getDriverPhone();
    }
    dom.appDashboard.classList.add("hidden");
    dom.loginScreen.classList.remove("hidden");
  }

  // Wire UI Events
  dom.loginForm.addEventListener("submit", enterDashboard);
  dom.changeNumberBtn.addEventListener("click", returnToLoginScreen);

  dom.routeSelect.addEventListener("change", (e) => {
    selectRoute(e.target.value);
  });

  dom.demoBtn.addEventListener("click", startDemoDrive);
  dom.gpsBtn.addEventListener("click", toggleLiveGps);
  dom.bumpDetectBtn.addEventListener("click", toggleAutoBumpDetect);
  dom.nightModeBtn.addEventListener("click", toggleNightMode);
  dom.loadCsvBtn.addEventListener("click", loadCsvDataset);
  dom.cameraBtn.addEventListener("click", toggleCameraAI);
  dom.searchRouteBtn.addEventListener("click", searchCoimbatoreRoute);

  dom.indoorToggle.addEventListener("change", () => {
    if (state.currentRoute) {
      renderRouteOnMap(state.currentRoute, state.currentHazards, {
        fitBounds: false,
        resetVehicleToStart: false,
      });
    }
    if (state.lastPosition) {
      checkNearestHazard(state.lastPosition.lat, state.lastPosition.lng, {
        checkAlerts: state.gpsWatchId !== null || state.demoTimer !== null,
      });
    }
  });

  // Boot: show Screen 1 (Login Gate) first; Dashboard initializes on Enter
  dom.indoorToggle.checked = false;
  checkAutoNightMode();
})();
