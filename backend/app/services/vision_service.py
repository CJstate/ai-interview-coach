"""Body-language analysis service (SRS FR-17, SI-1, SI-2, CON-1/2/3).

Pipeline per clip:
  1. OpenCV (SI-2) opens the clip and decodes frames.
  2. Each sampled frame is passed to the MediaPipe Face Landmarker (SI-1) in VIDEO
     mode, producing a 478-point landmark set, per-face blendshapes, and a 4x4 facial
     transformation matrix.
  3. From those we derive, per frame:
       * head pose (pitch/yaw/roll) from the transformation matrix -> "forward" or
         "tilted";
       * gaze direction from the eye-look blendshapes -> eyes centred (toward camera)
         or averted.
  4. Aggregated across the clip into an eye-contact percentage and a head-pose
     forward ratio.

If a face is detected in <=50% of frames, scores are returned as ``None`` with
``vision_warning=True`` and the pipeline continues (FR-17). Everything runs locally on
CPU (CON-1); no media leaves the machine.

A fresh FaceLandmarker is created per clip on purpose: VIDEO mode is stateful and
expects monotonically increasing timestamps for a single stream, so sharing one
instance across concurrent jobs (NFR-7) would corrupt tracking.
"""

from __future__ import annotations

import math
import urllib.request
from dataclasses import dataclass

import cv2
import mediapipe as mp
import numpy as np
from mediapipe.tasks.python import vision
from mediapipe.tasks.python.core.base_options import BaseOptions

from app.config import settings
from app.errors import AppError
from app.logging_config import get_logger

logger = get_logger(__name__)

# Pre-trained model bundle (downloaded once, then cached locally — OR-3 style).
_MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/face_landmarker/"
    "face_landmarker/float16/1/face_landmarker.task"
)

# --- Classification thresholds (FR-17, "configurable angular threshold") ---
NO_FACE_MAX_RATIO = 0.5          # >50% frames without a face -> null score (FR-17)
HEAD_FORWARD_YAW_DEG = 20.0      # |yaw| within this is "facing forward"
HEAD_FORWARD_PITCH_DEG = 15.0    # |pitch| within this is "facing forward"
EYE_CONTACT_GAZE_MAX = 0.35      # eye-look blendshape activation below this = centred
EYE_CONTACT_YAW_DEG = 25.0       # head not turned too far to count as eye contact
EYE_CONTACT_PITCH_DEG = 20.0

# Eye-look blendshape names used to estimate gaze deviation.
_GAZE_BLENDSHAPES = {
    "left": ["eyeLookInLeft", "eyeLookOutLeft", "eyeLookUpLeft", "eyeLookDownLeft"],
    "right": ["eyeLookInRight", "eyeLookOutRight", "eyeLookUpRight", "eyeLookDownRight"],
}


@dataclass(slots=True)
class BodyLanguageResult:
    """Output of body-language analysis for one clip (persisted onto InterviewAnswer).

    ``eye_contact_score`` (0-100) / ``head_pose_forward_ratio`` (0-1) are ``None`` when
    too few frames contained a face; ``vision_warning`` is then ``True`` (FR-17).
    """

    eye_contact_score: float | None
    head_pose_forward_ratio: float | None
    duration_seconds: float
    frames_analyzed: int
    frames_with_face: int
    vision_warning: bool


@dataclass(slots=True)
class _FrameMetrics:
    yaw_dev: float      # |yaw| in degrees from facing-forward
    pitch_dev: float    # |pitch| in degrees from facing-forward
    gaze_offset: float  # 0..1, higher = eyes more averted


def _ensure_model() -> str:
    """Return the local model path, downloading the bundle on first use (OR-3)."""
    path = settings.mediapipe_model_path
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        logger.info("Downloading MediaPipe Face Landmarker model to %s ...", path)
        try:
            urllib.request.urlretrieve(_MODEL_URL, path)
        except OSError as exc:
            raise AppError(
                "Could not download the MediaPipe face model; an internet connection is "
                "required on first run.",
                code="model_unavailable",
                status_code=503,
            ) from exc
        logger.info("MediaPipe model downloaded.")
    return str(path)


def _euler_angles_deg(matrix: np.ndarray) -> tuple[float, float, float]:
    """Decompose a 4x4 facial transformation matrix into (pitch, yaw, roll) degrees."""
    r = matrix[:3, :3]
    sy = math.sqrt(r[0, 0] ** 2 + r[1, 0] ** 2)
    if sy >= 1e-6:
        pitch = math.atan2(r[2, 1], r[2, 2])
        yaw = math.atan2(-r[2, 0], sy)
        roll = math.atan2(r[1, 0], r[0, 0])
    else:  # gimbal-lock fallback
        pitch = math.atan2(-r[1, 2], r[1, 1])
        yaw = math.atan2(-r[2, 0], sy)
        roll = 0.0
    return math.degrees(pitch), math.degrees(yaw), math.degrees(roll)


def _gaze_offset(blendshapes: list) -> float:
    """Average eye-aversion from the eye-look blendshapes (0 centred .. 1 averted)."""
    scores = {c.category_name: c.score for c in blendshapes}
    per_eye = []
    for names in _GAZE_BLENDSHAPES.values():
        per_eye.append(max((scores.get(name, 0.0) for name in names), default=0.0))
    return sum(per_eye) / len(per_eye) if per_eye else 0.0


def _frame_metrics(result) -> _FrameMetrics | None:
    """Extract per-frame head-pose deviation + gaze offset, or ``None`` if no face."""
    if not result.face_landmarks or not result.facial_transformation_matrixes:
        return None
    matrix = np.asarray(result.facial_transformation_matrixes[0])
    pitch, yaw, _roll = _euler_angles_deg(matrix)
    gaze = (
        _gaze_offset(result.face_blendshapes[0]) if result.face_blendshapes else 0.0
    )
    return _FrameMetrics(yaw_dev=abs(yaw), pitch_dev=abs(pitch), gaze_offset=gaze)


def analyze_video(
    video_path: str,
    *,
    frame_sample_interval: int | None = None,
) -> BodyLanguageResult:
    """Analyse a recorded clip and return body-language metrics (FR-17)."""
    interval = frame_sample_interval or settings.cv_frame_sample_interval
    model_path = _ensure_model()

    capture = cv2.VideoCapture(video_path)
    if not capture.isOpened():
        raise AppError(
            f"OpenCV could not open the video clip: {video_path}",
            code="video_decode_error",
            status_code=400,
        )
    fps = capture.get(cv2.CAP_PROP_FPS) or 30.0

    options = vision.FaceLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=model_path),
        running_mode=vision.RunningMode.VIDEO,
        num_faces=1,
        output_face_blendshapes=True,
        output_facial_transformation_matrixes=True,
    )

    frames_analyzed = 0
    frames_with_face = 0
    eye_contact_frames = 0
    head_forward_frames = 0
    frame_index = 0

    try:
        with vision.FaceLandmarker.create_from_options(options) as landmarker:
            while True:
                ok, frame_bgr = capture.read()
                if not ok:
                    break
                if frame_index % interval == 0:
                    frames_analyzed += 1
                    rgb = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
                    mp_image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
                    timestamp_ms = int(frame_index / fps * 1000)
                    result = landmarker.detect_for_video(mp_image, timestamp_ms)

                    metrics = _frame_metrics(result)
                    if metrics is not None:
                        frames_with_face += 1
                        if (
                            metrics.yaw_dev <= HEAD_FORWARD_YAW_DEG
                            and metrics.pitch_dev <= HEAD_FORWARD_PITCH_DEG
                        ):
                            head_forward_frames += 1
                        if (
                            metrics.gaze_offset <= EYE_CONTACT_GAZE_MAX
                            and metrics.yaw_dev <= EYE_CONTACT_YAW_DEG
                            and metrics.pitch_dev <= EYE_CONTACT_PITCH_DEG
                        ):
                            eye_contact_frames += 1
                frame_index += 1
    finally:
        capture.release()

    duration_seconds = round(frame_index / fps, 2) if fps else 0.0

    # Too few frames had a face: report nulls + warning, but do not fail (FR-17).
    face_ratio = (frames_with_face / frames_analyzed) if frames_analyzed else 0.0
    if frames_analyzed == 0 or face_ratio <= NO_FACE_MAX_RATIO:
        logger.info(
            "Vision: face in %d/%d frames (<=%.0f%%) -> warning",
            frames_with_face,
            frames_analyzed,
            NO_FACE_MAX_RATIO * 100,
        )
        return BodyLanguageResult(
            eye_contact_score=None,
            head_pose_forward_ratio=None,
            duration_seconds=duration_seconds,
            frames_analyzed=frames_analyzed,
            frames_with_face=frames_with_face,
            vision_warning=True,
        )

    return BodyLanguageResult(
        eye_contact_score=round(100.0 * eye_contact_frames / frames_with_face, 1),
        head_pose_forward_ratio=round(head_forward_frames / frames_with_face, 3),
        duration_seconds=duration_seconds,
        frames_analyzed=frames_analyzed,
        frames_with_face=frames_with_face,
        vision_warning=False,
    )
