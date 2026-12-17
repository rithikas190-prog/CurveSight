import csv
import json
import logging
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Literal, Optional

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("curvesight")

BASE_DIR = Path(__file__).resolve().parent
DATA_FILE = BASE_DIR / "data" / "hazards.json"
COIMBATORE_CSV = BASE_DIR / "data" / "coimbatore_2k_final.csv"
ROUTING_CSV = BASE_DIR / "data" / "sustainable_vehicle_routing.csv"
STATIC_DIR = BASE_DIR / "static"

app = FastAPI(
    title="CurveSight API",
    description="Safer Speeds on Rural Roads and Highways — 100m Predictive Road Safety Co-Pilot.",
    version="2.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

# In-memory hazard cache, safe-pass counters, and button-phone alert logs.
REPORTED_HAZARDS: List[dict] = []
BUTTON_PHONE_LOGS: List[dict] = []
SAFE_PASS_COUNTS: Dict[str, int] = {}


def load_hazard_data() -> dict:
    """Read routes and hazards from data/hazards.json."""
    with DATA_FILE.open("r", encoding="utf-8") as f:
        return json.load(f)


def save_hazard_data(data: dict) -> None:
    """Persist updated routes and hazards back to data/hazards.json when writable."""
    try:
        with DATA_FILE.open("w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
    except OSError as exc:
        # Vercel serverless functions have a read-only filesystem; keep hazard in memory.
        logger.warning("Skipping disk persist (%s); hazard retained in memory.", exc)


def detect_csv_columns(fieldnames: Optional[List[str]]) -> dict:
    """Auto-detect latitude, longitude, and road/vehicle attribute columns."""
    cols = list(fieldnames or [])
    lower_map = {c.strip().lower(): c for c in cols}

    def pick(exact: List[str], contains: List[str]) -> Optional[str]:
        for key in exact:
            if key in lower_map:
                return lower_map[key]
        for col_lower, orig in lower_map.items():
            if any(token in col_lower for token in contains):
                return orig
        return None

    return {
        "lat": pick(["latitude", "lat"], ["lat"]),
        "lng": pick(["longitude", "lng", "lon"], ["lon", "lng"]),
        "speed": pick(["speed"], ["speed"]),
        "road_condition": pick(["road_condition", "hazard"], ["road", "hazard"]),
        "traffic_density": pick(["traffic_density"], ["traffic"]),
        "weather_condition": pick(["weather_condition"], ["weather"]),
        "route_id": pick(["route_id"], ["route"]),
        "name": pick(["name", "location", "vehicle_id"], ["name", "location", "vehicle"]),
    }


def read_csv_rows(csv_path: Path) -> tuple[List[str], List[dict]]:
    """Read CSV header columns and rows safely if file exists."""
    if not csv_path.exists():
        return [], []
    with csv_path.open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        return list(reader.fieldnames or []), list(reader)


def inspect_csv_summary(csv_path: Path) -> dict:
    """Return row count, column names, detected schema, and 5 sample rows."""
    if not csv_path.exists():
        return {
            "file": csv_path.name,
            "exists": False,
            "row_count": 0,
            "columns": [],
            "detected_columns": {},
            "sample_rows": [],
        }
    fieldnames, rows = read_csv_rows(csv_path)
    return {
        "file": csv_path.name,
        "exists": True,
        "row_count": len(rows),
        "columns": fieldnames,
        "detected_columns": detect_csv_columns(fieldnames),
        "sample_rows": rows[:5],
    }


class ReportHazardRequest(BaseModel):
    lat: float = Field(..., ge=-90, le=90)
    lng: float = Field(..., ge=-180, le=180)
    type: Literal["speed_breaker", "sharp_curve", "damaged_road", "school_zone"] = "speed_breaker"
    name: str = Field(..., min_length=1, max_length=120)
    safe_speed_kmh: int = Field(default=25, ge=5, le=100)
    route_id: Optional[str] = None


class ButtonPhoneAlertRequest(BaseModel):
    phone: str = Field(default="+91 98765 43210", min_length=3, max_length=25)
    hazard_name: str = Field(..., min_length=1)
    message_ta: str = Field(..., min_length=1)
    message_en: str = Field(..., min_length=1)
    distance_m: float = Field(..., ge=0)


class SafePassRequest(BaseModel):
    phone: str = Field(default="+91 98765 43210", min_length=3, max_length=25)
    hazard_id: str = Field(..., min_length=1)


@app.get("/")
def serve_index():
    """Serve the CurveSight single-page frontend."""
    return FileResponse(str(STATIC_DIR / "index.html"))


@app.get("/api/routes")
def get_routes():
    """Return all Coimbatore routes from data/hazards.json."""
    data = load_hazard_data()
    return data.get("routes", [])


@app.get("/api/hazards/{route_id}")
def get_hazards_by_route(route_id: str):
    """Return hazards belonging to the requested route_id."""
    data = load_hazard_data()
    routes = data.get("routes", [])
    if not any(r["id"] == route_id for r in routes):
        raise HTTPException(status_code=404, detail=f"Route '{route_id}' not found")

    file_hazards = [h for h in data.get("hazards", []) if h.get("route_id") == route_id]
    mem_hazards = [
        h for h in REPORTED_HAZARDS
        if h.get("route_id") == route_id and not any(fh["id"] == h["id"] for fh in file_hazards)
    ]
    return file_hazards + mem_hazards


@app.get("/api/dataset-summary")
def get_dataset_summary():
    """Inspect CSV datasets (if present) and return row counts and column names."""
    return {
        "datasets": {
            "coimbatore_2k_final": inspect_csv_summary(COIMBATORE_CSV),
            "sustainable_vehicle_routing": inspect_csv_summary(ROUTING_CSV),
        }
    }


@app.get("/api/dataset-hazards")
def get_dataset_hazards(limit: int = 90):
    """
    Read coimbatore_2k_final.csv dynamically, classify points into
    speed_breaker (25 km/h), sharp_curve (35 km/h), and damaged_road (20 km/h),
    and return { count, hazards }.
    """
    clamped_limit = max(10, min(limit, 500))
    cb_cols, cb_rows = read_csv_rows(COIMBATORE_CSV)
    if not cb_rows:
        return {"count": 0, "total_coimbatore_points": 0, "hazards": []}

    cb_schema = detect_csv_columns(cb_cols)
    lat_col = cb_schema["lat"]
    lng_col = cb_schema["lng"]
    if not lat_col or not lng_col:
        raise HTTPException(
            status_code=400,
            detail=f"Could not detect lat/lng columns in {COIMBATORE_CSV.name}",
        )

    valid_points: List[tuple[float, float]] = []
    for row in cb_rows:
        try:
            lat = float(row[lat_col])
            lng = float(row[lng_col])
        except (TypeError, ValueError, KeyError):
            continue
        if 10.80 <= lat <= 11.26 and 76.70 <= lng <= 77.26:
            valid_points.append((lat, lng))

    if not valid_points:
        return {"count": 0, "total_coimbatore_points": 0, "hazards": []}

    rt_cols, rt_rows = read_csv_rows(ROUTING_CSV)
    rt_schema = detect_csv_columns(rt_cols)

    step = max(1, len(valid_points) // clamped_limit)
    sampled = valid_points[::step][:clamped_limit]

    hazards: List[dict] = []
    for idx, (lat, lng) in enumerate(sampled):
        rt_row = rt_rows[(idx * 17) % len(rt_rows)] if rt_rows else {}
        road_cond = (rt_row.get(rt_schema["road_condition"]) or "Dry") if rt_schema["road_condition"] else "Dry"
        traffic = (rt_row.get(rt_schema["traffic_density"]) or "Medium") if rt_schema["traffic_density"] else "Medium"

        if road_cond in ("Wet", "Icy") or idx % 3 == 2:
            h_type = "damaged_road"
            safe_speed = 20
            h_name = f"Coimbatore CSV Damaged Patch #{idx + 1}"
            ta_type = "kuli / pazhudhaan saalai"
        elif traffic == "High" or idx % 3 == 0:
            h_type = "speed_breaker"
            safe_speed = 25
            h_name = f"Coimbatore CSV Speed Breaker #{idx + 1}"
            ta_type = "vegathadai"
        else:
            h_type = "sharp_curve"
            safe_speed = 35
            h_name = f"Coimbatore CSV Sharp Curve #{idx + 1}"
            ta_type = "kadumaiyana valaivu"

        hazards.append(
            {
                "id": f"csv_haz_{idx + 1}",
                "route_id": "csv_dataset",
                "type": h_type,
                "name": h_name,
                "lat": lat,
                "lng": lng,
                "safe_speed_kmh": safe_speed,
                "source": "CSV Dataset",
                "alert_ta": f"Munnadi {ta_type} ulladhu. Vegathai {safe_speed} kuraikkavum.",
                "alert_en": f"{h_name} ahead. Slow down to {safe_speed} km/h.",
            }
        )

    return {
        "count": len(hazards),
        "total_coimbatore_points": len(valid_points),
        "hazards": hazards,
    }


@app.post("/api/report-hazard")
def report_hazard(payload: ReportHazardRequest):
    """
    Create a unique hazard ID, append to in-memory store and data/hazards.json,
    and return the saved hazard object.
    """
    ta_map = {
        "speed_breaker": "vegathadai",
        "sharp_curve": "kadumaiyana valaivu",
        "damaged_road": "kuli / pazhudhaan saalai",
        "school_zone": "palli pagudhi",
    }
    ta_type = ta_map.get(payload.type, "aabaththu")
    clean_name = payload.name.strip()

    hazard = {
        "id": f"rep_{uuid.uuid4().hex[:8]}",
        "route_id": payload.route_id or "reported_live",
        "type": payload.type,
        "name": clean_name,
        "lat": round(payload.lat, 6),
        "lng": round(payload.lng, 6),
        "safe_speed_kmh": payload.safe_speed_kmh,
        "source": "Crowd / Auto-Bump Report",
        "alert_ta": f"Munnadi {ta_type} ulladhu. Vegathai {payload.safe_speed_kmh} kuraikkavum.",
        "alert_en": f"{clean_name} ahead. Slow down to {payload.safe_speed_kmh} km/h.",
    }

    REPORTED_HAZARDS.append(hazard)

    data = load_hazard_data()
    data.setdefault("hazards", []).append(hazard)
    save_hazard_data(data)

    logger.info("Reported hazard saved: %s (%s) at %.6f, %.6f", hazard["id"], hazard["type"], hazard["lat"], hazard["lng"])
    return hazard


@app.post("/api/alert-button-phone")
def alert_button_phone(payload: ButtonPhoneAlertRequest):
    """
    Simulate sending an SMS and automated Tamil+English voice alert
    to a rural feature-phone rider and log the alert payload.
    (Production connects to Twilio / Exotel SMS & IVR gateways.)
    """
    rounded_dist = round(payload.distance_m)
    sms_text = f"CURVESIGHT ({rounded_dist}m): {payload.message_en}"
    ivr_script_ta = f"Vanakkam. CurveSight echcharikkai. {payload.message_ta}"

    record = {
        "status": "simulated_dispatched",
        "gateway": "SIMULATED_TWILIO_EXOTEL_GATEWAY",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "to_phone": payload.phone.strip(),
        "hazard_name": payload.hazard_name,
        "distance_m": rounded_dist,
        "sms_payload": {
            "sender_id": "CRVSGT",
            "body": sms_text,
            "english_summary": payload.message_en,
        },
        "tamil_voice_script": {
            "language": "ta-IN",
            "ivr_prompt": ivr_script_ta,
        },
    }
    BUTTON_PHONE_LOGS.append(record)
    logger.info("Button-phone alert dispatched to %s: %s", record["to_phone"], sms_text)
    return record


@app.post("/api/safe-pass")
def increment_safe_pass(payload: SafePassRequest):
    """Log a safe hazard pass event and return updated Safe Pass streak."""
    clean_phone = payload.phone.strip()
    SAFE_PASS_COUNTS[clean_phone] = SAFE_PASS_COUNTS.get(clean_phone, 0) + 1
    new_count = SAFE_PASS_COUNTS[clean_phone]
    logger.info("Safe Pass logged for %s on %s -> total=%d", clean_phone, payload.hazard_id, new_count)
    return {
        "status": "ok",
        "phone": clean_phone,
        "hazard_id": payload.hazard_id,
        "safe_pass": new_count,
    }
