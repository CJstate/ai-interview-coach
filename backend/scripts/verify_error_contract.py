"""Every analysis failure must arrive as a CODE in a well-formed dict - never as an exception.

This is the contract the report page depends on:

  * a failure returns the same shape a success does, with the scores `None`
  * the reason is a short code (`video_decode_failed`), not a traceback or a file path
  * nothing raised deeper in the pipeline escapes to the caller

The regression it guards is concrete: vision used to be able to raise out of
`analyze_video_enhanced` (its setup ran outside the frame loop's try), the exception travelled
up through `analyze_answer`, and an OpenCV message with absolute paths in it was persisted on
the answer row and rendered on the report - in red, under a name no part of the UI could
translate. The user-visible report was "OPENCV_DECODE_FAILED" on a page that had done nothing
wrong.

Run from backend/:  python scripts/verify_error_contract.py
"""

import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend_app.services import ai_bridge  # noqa: E402

FAILURES: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    print(f"  {'PASS' if ok else 'FAIL'}  {name}{f'  ({detail})' if detail else ''}")
    if not ok:
        FAILURES.append(name)


def _is_code(value: object) -> bool:
    """A code is a short lowercase identifier. A path or a traceback never looks like this."""
    text = str(value)
    return bool(text) and len(text) <= 40 and all(c.islower() or c == "_" for c in text)


async def main() -> int:
    print("  -- the failure shape --")
    empty = ai_bridge._empty_vision_result("video_decode_failed")
    check(
        "empty result carries no scores",
        all(
            empty[k] is None
            for k in ("eye_contact_score", "head_stability_score", "facial_engagement_score",
                      "composure_score", "vision_score")
        ),
    )
    check(
        "empty result counts zero frames rather than inventing any",
        empty["frames_analyzed"] == 0 and empty["frames_with_face"] == 0,
    )
    check("empty result still reports a warning", empty["vision_warning"] is True)
    check(
        "empty result has every key a success has",
        set(empty) == {
            "eye_contact_score", "head_stability_score", "facial_engagement_score",
            "composure_score", "vision_score", "duration_seconds", "frames_analyzed",
            "frames_with_face", "vision_warning", "vision_error", "details",
        },
    )

    print("  -- a missing file is a code, not a path --")
    missing = await ai_bridge.analyze_vision_enhanced("does/not/exist.mp4")
    check("missing file returns a dict", isinstance(missing, dict))
    check("missing file code", missing.get("vision_error") == "video_missing",
          repr(missing.get("vision_error")))
    check("missing file leaks no path", _is_code(missing.get("vision_error")))

    print("  -- an exception anywhere in the pipeline becomes the same dict --")
    original = ai_bridge.analyze_video_enhanced

    def _explode(*_args, **_kwargs):
        raise RuntimeError("OpenCV(4.9.0) D:/some/absolute/path.mp4: can't decode")

    ai_bridge.analyze_video_enhanced = _explode
    try:
        result = await ai_bridge.analyze_vision_enhanced("whatever.mp4")
    finally:
        ai_bridge.analyze_video_enhanced = original
    check("raised exception did not escape", isinstance(result, dict))
    check("exception reported as a code", _is_code(result.get("vision_error")),
          repr(result.get("vision_error")))
    check("no scores invented", result.get("vision_score") is None)

    print("  -- model-absent vs clip-undecodable --")
    check(
        "a huggingface/offline failure reads as a model failure",
        ai_bridge.looks_like_model_failure(
            "LocalEntryNotFoundError: couldn't connect to huggingface.co"
        ),
    )
    check(
        "a code is not mistaken for a model failure",
        not ai_bridge.looks_like_model_failure("audio_decode_failed"),
    )
    check("audio code is short and leak-free", _is_code("audio_decode_failed"))

    print()
    if FAILURES:
        print(f"ERROR CONTRACT CHECK FAILED: {FAILURES}")
        return 1
    print("ERROR CONTRACT OK - failures arrive as codes in a complete result dict")
    return 0


raise SystemExit(asyncio.run(main()))
