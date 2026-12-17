# CurveSight — Predictive Road & Blind-Spot Co-Pilot

CurveSight is a zero-hardware, pure-software road safety co-pilot built for rural roads and highways in India. It warns drivers and two-wheeler riders ahead of unlit speed breakers, sharp blind curves, village blind spots, and school zones, while also providing an inclusive SMS and Tamil automated voice fallback for non-smartphone (button phone) commuters.

## Problem & Architecture

On rural corridors and night-time highways, drivers frequently overshoot unmarked hazards or fail to notice pedestrians and vehicles emerging from blind spots. CurveSight addresses this with a **two-layer protective architecture** plus a **feature phone fallback**:

1. **Far-Field Prediction (GPS + Synthetic Road Hazard Data)**
   - Tracks real-time GPS (`navigator.geolocation.watchPosition`) or an indoor simulated route (`Start Demo Drive`) along Coimbatore rural/highway corridors.
   - Uses the Haversine formula to compute exact meter distance to upcoming hazards and triggers bilingual (English + Tamil/Tanglish) voice alerts via the Web Speech API when within `220m`.

2. **Near-Field Blind-Spot Reflex (On-Device Camera AI)**
   - Runs TensorFlow.js (`@tensorflow-models/coco-ssd`) directly in the browser on the rear camera feed to detect `person`, `car`, `motorcycle`, and `bicycle`.
   - When an obstacle's bounding-box height exceeds `30%` of the frame, it overrides far-field alerts and plays directional left/right stereo audio beeps (`880Hz` triangle wave via `StereoPannerNode`).

3. **Feature Phone (Button Phone) Fallback**
   - Every far-field hazard trigger calls `POST /api/alert-button-phone` to generate an SMS payload and Tamil IVR voice script, displayed live in the Nokia-style feature phone LCD panel.

## Folder Structure

```text
curvesight/
├── requirements.txt
├── main.py
├── data/
│   └── hazards.json
├── static/
│   ├── index.html
│   ├── style.css
│   └── app.js
└── README.md
```

## Local Setup

From inside the `curvesight/` directory:

```bash
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8000 --reload
```

Then open `http://localhost:8000` in your browser.

## Render Deployment

- **Root Directory:** `curvesight`
- **Build Command:** `pip install -r requirements.txt`
- **Start Command:** `uvicorn main:app --host 0.0.0.0 --port $PORT`

## Prototype Disclaimer

- **Simulated SMS / IVR Gateway:** The `/api/alert-button-phone` endpoint simulates SMS and Tamil automated voice (IVR) dispatch for this hackathon prototype. In production, it connects to Twilio or Exotel SMS & IVR gateways.
- **Synthetic Hazard Data:** The Coimbatore routes and hazard coordinates in `data/hazards.json` are synthetic datasets created for demonstration and testing.
