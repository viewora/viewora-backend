"""Private, review-first CLIP inference for Viewora floor-map intelligence."""

from __future__ import annotations

import base64
import json
import os
from collections import defaultdict
from io import BytesIO
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Request, status
from pydantic import BaseModel, Field
from PIL import Image, UnidentifiedImageError
from transformers import pipeline

APP_DIR = Path(__file__).parent
MODEL_ID = os.getenv("CLIP_MODEL_ID", "openai/clip-vit-base-patch32")
SERVICE_TOKEN = os.getenv("FLOOR_MAP_INTELLIGENCE_TOKEN", "")
MAX_VIEW_BYTES = 1_500_000
MAX_VIEWS = 6

with (APP_DIR / "labels.json").open(encoding="utf-8") as labels_file:
    LABELS = json.load(labels_file)

classifier = None


class PerspectiveView(BaseModel):
    yaw_degrees: int = Field(ge=-180, le=360)
    jpeg_base64: str = Field(min_length=20, max_length=MAX_VIEW_BYTES * 2)


class AnalyseSceneRequest(BaseModel):
    scene_id: str = Field(min_length=1, max_length=100)
    views: list[PerspectiveView] = Field(min_length=1, max_length=MAX_VIEWS)


class AnalyseSceneResponse(BaseModel):
    environment: Literal["indoor", "outdoor", "uncertain"]
    room_type: str
    venue_type: Literal["home", "hotel", "restaurant", "mall", "campus", "hospital", "office", "farm", "other", "uncertain"]
    confidence: float = Field(ge=0, le=1)
    evidence: list[str] = Field(max_length=6)
    needs_review: Literal[True] = True
    model_version: str


def require_token(request: Request) -> None:
    # Never expose this service to browsers. A missing token is a deployment
    # fault, rather than silently turning a private endpoint public.
    if not SERVICE_TOKEN:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Inference token is not configured")
    supplied = request.headers.get("authorization", "")
    if supplied != f"Bearer {SERVICE_TOKEN}":
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Unauthorised")


def get_classifier():
    global classifier
    if classifier is None:
        device = 0 if os.getenv("MODEL_DEVICE", "cpu").lower() == "cuda" else -1
        classifier = pipeline("zero-shot-image-classification", model=MODEL_ID, device=device)
    return classifier


def decode_view(value: str) -> Image.Image:
    try:
        binary = base64.b64decode(value, validate=True)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="A view is not valid base64") from exc
    if len(binary) > MAX_VIEW_BYTES:
        raise HTTPException(status_code=413, detail="A view is too large")
    try:
        image = Image.open(BytesIO(binary))
        image.verify()
        return Image.open(BytesIO(binary)).convert("RGB")
    except (UnidentifiedImageError, OSError) as exc:
        raise HTTPException(status_code=400, detail="A view is not a valid image") from exc


def score(images: list[Image.Image], candidates: list[dict]) -> tuple[str, float]:
    prompts = [candidate["prompt"] for candidate in candidates]
    by_prompt = defaultdict(float)
    model = get_classifier()
    for image in images:
        for prediction in model(image, candidate_labels=prompts):
            by_prompt[prediction["label"]] += float(prediction["score"])
    best = max(candidates, key=lambda candidate: by_prompt[candidate["prompt"]])
    return best["id"], by_prompt[best["prompt"]] / len(images)


app = FastAPI(title="Viewora Floor Map Intelligence", docs_url=None, redoc_url=None)


@app.get("/health")
def health() -> dict:
    return {"status": "ok", "model_loaded": classifier is not None}


@app.post("/v1/analyse-scene", response_model=AnalyseSceneResponse, dependencies=[Depends(require_token)])
def analyse_scene(payload: AnalyseSceneRequest) -> AnalyseSceneResponse:
    images = [decode_view(view.jpeg_base64) for view in payload.views]
    environment, environment_score = score(images, LABELS["environment"])
    room, room_score = score(images, LABELS["rooms"])
    venue, venue_score = score(images, LABELS["venues"])

    # An outdoor classification is useful immediately: Viewora can direct the
    # editor to its existing aerial-map tools instead of drawing a false room.
    if environment == "outdoor":
        room = "outdoor-area"
        room_score = environment_score

    confidence = round(min(environment_score, room_score, venue_score), 4)
    return AnalyseSceneResponse(
        environment=environment if environment_score >= 0.55 else "uncertain",
        room_type=room,
        venue_type=venue if venue_score >= 0.40 else "uncertain",
        confidence=confidence,
        evidence=[f"environment:{environment}", f"room:{room}", f"venue:{venue}"],
        needs_review=True,
        model_version=f"clip:{MODEL_ID}",
    )
