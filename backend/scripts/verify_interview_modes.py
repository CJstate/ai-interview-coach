"""Contract test for the Direction-4 wiring: interview_type must survive the round trip.

The interview screen reads the mode from ``POST /{id}/bootstrap``. Before this test that
response omitted ``interview_type`` entirely, so the page always rendered the "Behavioral"
badge and the STAR coaching hint even for a Technical session - the whole mode
differentiation was invisible in the UI.

Verifies, for both modes, that:
* start() stores the mode,
* bootstrap() echoes it back,
* GET /{id} reports it,
* the generated question prompt actually differs per mode,
* the overall score weighting differs per mode.

Run from the backend/ directory:
    .\\venv\\Scripts\\python.exe scripts\\verify_interview_modes.py
"""

import asyncio
import sys
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend_app.database.database import SessionLocal
from backend_app.database.models import InterviewSession
from backend_app.main import app
from backend_app.services import ai_bridge, session_analysis

FAILURES: list[str] = []


def check(label: str, ok: bool, detail: str = "") -> None:
    if not ok:
        FAILURES.append(label)
    print(f"  {'PASS' if ok else 'FAIL'}  {label}{'  -> ' + detail if detail else ''}")


async def main() -> None:
    transport = httpx.ASGITransport(app=app)
    created: list[int] = []

    try:
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            for mode, persona in (("technical", "technical"), ("behavioral", "friendly")):
                response = await client.post(
                    "/api/interviews/start",
                    json={
                        "interview_type": mode,
                        "target_role": "Backend Engineer",
                        "persona": persona,
                        "total_questions": 10,
                    },
                )
                assert response.status_code == 200, response.text
                session_id = response.json()["id"]
                created.append(session_id)
                check(f"start({mode}) returns the mode", response.json()["interview_type"] == mode,
                      str(response.json()["interview_type"]))

                boot = await client.post(
                    f"/api/interviews/{session_id}/bootstrap", params={"total_questions": 10}
                )
                assert boot.status_code == 200, boot.text
                payload = boot.json()
                check(
                    f"bootstrap({mode}) echoes interview_type",
                    payload.get("interview_type") == mode,
                    str(payload.get("interview_type")),
                )

                detail = await client.get(f"/api/interviews/{session_id}")
                assert detail.status_code == 200, detail.text
                check(f"GET /{mode} reports the mode",
                      detail.json()["interview_type"] == mode,
                      str(detail.json()["interview_type"]))

            # A session with no mode set must still produce a usable value.
            plain = await client.post("/api/interviews/start", json={"total_questions": 10})
            session_id = plain.json()["id"]
            created.append(session_id)
            boot = await client.post(
                f"/api/interviews/{session_id}/bootstrap", params={"total_questions": 10}
            )
            check("bootstrap on a mode-less session returns a default",
                  bool(boot.json().get("interview_type")),
                  str(boot.json().get("interview_type")))
    finally:
        # Clean up: this suite creates throwaway sessions.
        db = SessionLocal()
        try:
            for session_id in created:
                db.query(InterviewSession).filter(InterviewSession.id == session_id).delete(
                    synchronize_session=False
                )
            db.commit()
        finally:
            db.close()

    print("\n== prompts differ per mode ==")
    base = dict(target_role="Backend Engineer", self_intro="Five years of backend work.", count=9)
    technical = ai_bridge.build_remaining_questions_prompt(interview_type="technical", **base)
    behavioral = ai_bridge.build_remaining_questions_prompt(interview_type="behavioral", **base)
    check("technical prompt covers system design", "system design" in technical)
    check("technical prompt digs into projects/trade-offs", "trade-offs" in technical and "project" in technical)
    check("technical prompt asks for troubleshooting", "troubleshooting" in technical)
    check("behavioral prompt names STAR", "STAR" in behavioral)
    check("behavioral prompt names failure", "failure" in behavioral)
    check("prompts are genuinely different", technical != behavioral)

    print("\n== scoring rubric differs per mode ==")
    check("technical rubric leads with technical correctness",
          "technical correctness" in ai_bridge.scoring_focus("technical"))
    check("behavioral rubric leads with STAR",
          "STAR structure" in ai_bridge.scoring_focus("behavioral"))

    print("\n== overall weighting differs per mode ==")
    technical_w = session_analysis.overall_weights("technical")
    behavioral_w = session_analysis.overall_weights("behavioral")
    check("technical = 60/20/20", (technical_w["content"], technical_w["vision"], technical_w["audio"]) == (0.6, 0.2, 0.2),
          str(technical_w))
    check("behavioral = 50/30/20",
          (behavioral_w["content"], behavioral_w["vision"], behavioral_w["audio"]) == (0.5, 0.3, 0.2),
          str(behavioral_w))

    print("\n" + ("FAILURES: " + ", ".join(FAILURES) if FAILURES else "ALL INTERVIEW-MODE CHECKS PASSED"))
    raise SystemExit(1 if FAILURES else 0)


asyncio.run(main())