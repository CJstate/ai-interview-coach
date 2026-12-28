"""End-to-end check of Direction 2.3: EAR in the real analysis pipeline.

Builds two synthetic clips (eyes open / eyes shut) with OpenCV, monkeypatches only the
MediaPipe landmarker so it returns a face with controlled EAR, and runs the genuine
``analyze_video_enhanced``. Verifies that:

* closed frames are excluded from the eye-contact sample set,
* ``details.eyes_closed_ratio`` is written and correct,
* a partially-closed clip is scored from its open frames only, not diluted to zero.

The MediaPipe model itself is untouched - only the face it "detects" is synthetic.

Run from the backend/ directory:
    .\\venv\\Scripts\\python.exe scripts\\verify_ear_pipeline.py
"""

import math
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

import numpy as np

# Allow running as a script from the backend/ directory.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend_app.services import ai_bridge

FAILURES: list[str] = []


def check(label: str, ok: bool, detail: str = "") -> None:
    if not ok:
        FAILURES.append(label)
    print(f"  {'PASS' if ok else 'FAIL'}  {label}{'  -> ' + detail if detail else ''}")


class Pt:
    __slots__ = ("x", "y", "z")

    def __init__(self, x: float, y: float, z: float = 0.0) -> None:
        self.x, self.y, self.z = x, y, z


def synthetic_face(openness: float) -> list:
    """478 landmarks whose EAR equals ``openness`` (eye width is 0.10)."""
    pts = [Pt(0.5, 0.5) for _ in range(478)]
    pts[33] = Pt(0.40, 0.50)   # left outer corner
    pts[133] = Pt(0.50, 0.50)  # left inner corner  -> centre 0.45
    pts[263] = Pt(0.60, 0.50)  # right outer corner
    pts[362] = Pt(0.50, 0.50)  # right inner corner -> centre 0.55
    # Irises dead centre in x so the iris factor is 100 regardless of closure.
    pts[468] = Pt(0.45, 0.50)
    pts[473] = Pt(0.55, 0.50)
    gap = openness * 0.10
    for top, bottom, eye_x in (
        (159, 145, 0.45), (158, 153, 0.45),
        (386, 374, 0.55), (385, 380, 0.55),
    ):
        pts[top] = Pt(eye_x, 0.50 - gap / 2)
        pts[bottom] = Pt(eye_x, 0.50 + gap / 2)
    # Nose dead centre: yaw contribution stays at 100.
    pts[1] = Pt(0.50, 0.60)
    return pts


IDENTITY = np.eye(4)


@contextmanager
def fake_landmarker(openness: float):
    class _Result:
        def __init__(self) -> None:
            self.face_landmarks = [synthetic_face(openness)]
            self.facial_transformation_matrixes = [IDENTITY]

    class _Landmarker:
        def detect_for_video(self, image, timestamp_ms):
            return _Result()

        def close(self):
            return None

    yield _Landmarker()


def write_clip(path, frames: int, fps: int = 30) -> str:
    import cv2

    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(str(path), fourcc, fps, (160, 120))
    for index in range(frames):
        writer.write(np.full((120, 160, 3), index % 255, dtype=np.uint8))
    writer.release()
    return str(path)


TMP = Path(tempfile.mkdtemp(prefix="aip_ear_"))
real_landmarker = ai_bridge.create_face_landmarker


def analyze(openness: float, frames: int, tag: str) -> dict:
    clip = write_clip(TMP / f"{tag}.mp4", frames)
    ai_bridge.create_face_landmarker = lambda options: fake_landmarker(openness)
    try:
        return ai_bridge.analyze_video_enhanced(clip)
    finally:
        ai_bridge.create_face_landmarker = real_landmarker


print("== open clip (EAR 0.30, above the 0.18 threshold) ==")
open_result = analyze(0.30, frames=60, tag="open")

# THE SAMPLER DOES NOT READ EVERY FRAME.
#
# `cv_frame_sample_interval` (settings) decides how many frames are actually analysed - every
# 3rd, on this install - so a 60-frame clip yields 20 analysed frames by design, not 60. This
# harness hardcoded 60 in six places and therefore reported six failures the moment the interval
# was configured above 1: all of them the script being stale, none of them the pipeline. The
# expectations below are derived from the interval the run actually used.
SAMPLE_INTERVAL = max(1, int(open_result["details"].get("frame_sample_interval") or 1))
SAMPLED = list(range(0, 60, SAMPLE_INTERVAL))
print(f"  (sample interval = {SAMPLE_INTERVAL} -> {len(SAMPLED)} of 60 frames analysed)")

check("no vision error", open_result.get("vision_error") is None, str(open_result.get("vision_error")))
check("frames analysed", open_result["frames_analyzed"] == len(SAMPLED), str(open_result["frames_analyzed"]))
check("face found in every analysed frame", open_result["frames_with_face"] == len(SAMPLED), str(open_result["frames_with_face"]))
check("eye_contact_score is a number", isinstance(open_result["eye_contact_score"], float),
      str(open_result["eye_contact_score"]))
check("vision_score computed", open_result["vision_score"] is not None, str(open_result["vision_score"]))
open_details = open_result["details"]
check("details.eyes_closed_ratio present", "eyes_closed_ratio" in open_details)
check("open clip ratio == 0.0", open_details.get("eyes_closed_ratio") == 0.0,
      str(open_details.get("eyes_closed_ratio")))
check("open clip closed_frames == 0", open_details.get("eyes_closed_frames") == 0,
      str(open_details.get("eyes_closed_frames")))
check("mean_ear reported ~0.30", abs((open_details.get("mean_ear") or 0) - 0.30) < 0.01,
      str(open_details.get("mean_ear")))
check("ear_threshold exposed == 0.18", open_details.get("ear_threshold") == 0.18)
check("eye_contact_factors exposed", open_details.get("eye_contact_factors") == {
    "iris": 0.5, "head_pose": 0.3, "continuity": 0.2})
check("open clip scored high (iris+pose aligned)", (open_result["eye_contact_score"] or 0) > 60,
      str(open_result["eye_contact_score"]))

print("\n== closed clip (EAR 0.05, below the threshold) ==")
shut_result = analyze(0.05, frames=60, tag="shut")
check("no vision error", shut_result.get("vision_error") is None, str(shut_result.get("vision_error")))
shut_details = shut_result["details"]
check("details.eyes_closed_ratio present", "eyes_closed_ratio" in shut_details)
check("closed clip ratio == 1.0", shut_details.get("eyes_closed_ratio") == 1.0,
      str(shut_details.get("eyes_closed_ratio")))
check(f"closed clip closed_frames == {len(SAMPLED)}",
      shut_details.get("eyes_closed_frames") == len(SAMPLED),
      str(shut_details.get("eyes_closed_frames")))
check("mean_ear reported ~0.05", abs((shut_details.get("mean_ear") or 0) - 0.05) < 0.01,
      str(shut_details.get("mean_ear")))

print("\n== exclusion: closed frames never count as contact ==")
open_score = open_result["eye_contact_score"] or 0.0
shut_score = shut_result["eye_contact_score"]
check("closed clip has no measurable eye contact (None, not 0)",
      shut_score is None, str(shut_score))
check("open clip has a real score", open_score > 0, str(open_score))
check("open clip band is Mastery/Proficient",
      open_details.get("eye_contact_band") in {"Mastery", "Proficient"},
      str(open_details.get("eye_contact_band")))
check("closed clip band is Not measured",
      shut_details.get("eye_contact_band") == "Not measured",
      str(shut_details.get("eye_contact_band")))

print("\n== partially closed clip: 25 open + 35 closed frames ==")
mixed = None
clip = write_clip(TMP / "mixed.mp4", 60)


@contextmanager
def alternating(openness_open: float, openness_shut: float, shut_after_frame: int, fps: int = 30):
    """Open until frame `shut_after_frame`, shut from there on.

    The switch is on TIMESTAMP, not on a call counter: the landmarker is only consulted for the
    frames the sampler picks, so counting calls measures "the 25th analysed frame" rather than
    "frame 25" and the clip never actually mixes when the interval is above 1.
    """

    class _Result:
        def __init__(self, o: float) -> None:
            self.face_landmarks = [synthetic_face(o)]
            self.facial_transformation_matrixes = [IDENTITY]

    class _Landmarker:
        def detect_for_video(self, image, timestamp_ms):
            shut = timestamp_ms >= int(shut_after_frame / fps * 1000)
            return _Result(openness_shut if shut else openness_open)

    yield _Landmarker()


ai_bridge.create_face_landmarker = lambda options: alternating(0.30, 0.05, shut_after_frame=25)
try:
    mixed = ai_bridge.analyze_video_enhanced(clip)
finally:
    ai_bridge.create_face_landmarker = real_landmarker

mixed_details = mixed["details"]
ratio = mixed_details.get("eyes_closed_ratio")
mixed_score = mixed["eye_contact_score"]
# The ratio is closed frames over ANALYSED frames, and the analysed frames are the sampled ones.
expected_closed = sum(1 for index in SAMPLED if index >= 25)
expected_ratio = round(expected_closed / len(SAMPLED), 3)
check(f"mixed ratio == {expected_closed}/{len(SAMPLED)} = {expected_ratio}",
      abs(ratio - expected_ratio) < 0.002, str(ratio))
check("mixed eye contact still measured from the open frames",
      mixed_score is not None and mixed_score > 0, str(mixed_score))
check(
    "closed frames excluded, not averaged in as zero",
    # The 25 open frames all score 100. If the 35 closed frames were folded in as 0 the
    # mean would collapse to ~42; exclusion leaves the open frames' score intact.
    mixed_score is not None and mixed_score >= 95,
    f"mixed={mixed_score} (open-only=100, zero-folding would give ~{100 * 25 / 60:.1f})",
)
check("mixed band reflects only the open stretch",
      mixed_details.get("eye_contact_band") in {"Mastery", "Proficient"},
      str(mixed_details.get("eye_contact_band")))

# The other half of the rule, and the half that is easy to break while fixing the first:
# closed frames must not be counted as "eyes off camera" TWICE (ratio + attention cap + closure
# penalty), but they must still cost something. If this ever fails, the penalty has been
# removed rather than de-duplicated.
open_vision = open_result["vision_score"]
check("closed eyes still cost: mixed vision_score trails the open clip by >20",
      mixed["vision_score"] is not None and mixed["vision_score"] < open_vision - 20,
      f"mixed={mixed['vision_score']} vs open={open_vision}")
check("eyes-closed finding is reported to the candidate",
      any("eyes closed" in finding for finding in mixed.get("attention_findings", [])),
      str(mixed.get("attention_findings")))

print("\n" + ("FAILURES: " + ", ".join(FAILURES) if FAILURES else "ALL PIPELINE EAR CHECKS PASSED"))
raise SystemExit(1 if FAILURES else 0)