"""Automated API, security, configuration, and TTS contract tests.

Runs completely offline with an isolated temporary SQLite database and LLM config
file — no API keys, no internet, and no model downloads required.

Compatible with both ``python -m unittest`` and ``pytest``.
"""

from __future__ import annotations

import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

# Isolate the test SQLite database before importing backend_app.
_TMP_DIR = tempfile.TemporaryDirectory(prefix="ai_interview_coach_test_")
os.environ["DATABASE_URL"] = f"sqlite:///{(Path(_TMP_DIR.name) / 'test.db').as_posix()}"

import httpx  # noqa: E402

from backend_app.api.routes import tts as tts_route  # noqa: E402
from backend_app.database import database as db_mod  # noqa: E402
from backend_app.main import app  # noqa: E402
from backend_app.services import llm_config  # noqa: E402
from backend_app.services import providers as providers_registry  # noqa: E402


def tearDownModule() -> None:
    db_mod.engine.dispose()
    _TMP_DIR.cleanup()


def _request(method: str, path: str, **kwargs) -> httpx.Response:
    """Issue a request directly against the FastAPI ASGI app.

    Uses ``ASGITransport`` so tests stay compatible across both ``httpx < 0.28``
    and ``httpx >= 0.28`` without relying on Starlette's ``TestClient(app=...)``.
    """

    async def _run() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as client:
            return await client.request(method, path, **kwargs)

    return asyncio.run(_run())


class HealthAndIdentityTests(unittest.TestCase):
    def test_root_reports_healthy(self) -> None:
        res = _request("GET", "/")
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["status"], "healthy")
        self.assertIn("version", body)

    def test_health_reports_backend_app_identity(self) -> None:
        res = _request("GET", "/api/health")
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["status"], "healthy")
        self.assertEqual(body["service"], "ai-interview-coach")
        self.assertEqual(body["api"], "backend_app")
        self.assertGreater(body["route_count"], 20)
        self.assertIn("services", body)


class SecurityMiddlewareTests(unittest.TestCase):
    def test_rejects_cross_origin_post(self) -> None:
        res = _request(
            "POST",
            "/api/interviews/start",
            json={"interview_type": "behavioral"},
            headers={"Origin": "https://evil.example"},
        )
        self.assertEqual(res.status_code, 403)

    def test_rejects_cross_origin_delete(self) -> None:
        res = _request(
            "DELETE",
            "/api/interviews/1",
            headers={"Origin": "https://evil.example"},
        )
        self.assertEqual(res.status_code, 403)

    def test_rejects_unknown_host_header(self) -> None:
        res = _request("GET", "/api/health", headers={"Host": "attacker.example"})
        self.assertEqual(res.status_code, 400)

    def test_allows_loopback_origin_write(self) -> None:
        res = _request(
            "POST",
            "/api/interviews/start",
            json={"interview_type": "technical", "job_role": "Backend Engineer"},
            headers={"Origin": "http://localhost:5173"},
        )
        self.assertIn(res.status_code, (200, 201))
        sid = res.json()["id"]
        del_res = _request(
            "DELETE",
            f"/api/interviews/{sid}",
            headers={"Origin": "http://localhost:5173"},
        )
        self.assertEqual(del_res.status_code, 200)


class ProviderUrlAndConfigTests(unittest.TestCase):
    def test_normalize_base_url(self) -> None:
        self.assertEqual(
            providers_registry.normalize_base_url("https://api.openai.com/v1/chat/completions/"),
            "https://api.openai.com/v1",
        )
        self.assertEqual(
            providers_registry.normalize_base_url("  http://localhost:11434/v1/  "),
            "http://localhost:11434/v1",
        )
        self.assertEqual(providers_registry.normalize_base_url(""), "")

    def test_validate_base_url_accepts_http_and_https(self) -> None:
        self.assertEqual(
            providers_registry.validate_base_url("https://example.com/v1/chat/completions"),
            "https://example.com/v1",
        )
        self.assertEqual(
            providers_registry.validate_base_url("http://127.0.0.1:11434/v1"),
            "http://127.0.0.1:11434/v1",
        )

    def test_validate_base_url_rejects_bad_schemes_and_hosts(self) -> None:
        for bad in (
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ftp://example.com/v1",
            "http:///no-host",
            "https://example.com/v1\nX-Injected: 1",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    providers_registry.validate_base_url(bad)

    def test_custom_provider_rejects_non_http_scheme(self) -> None:
        res = _request(
            "POST",
            "/api/llm/custom-providers",
            json={"label": "Bad Provider", "base_url": "file:///etc/passwd"},
        )
        self.assertEqual(res.status_code, 400)

    def test_configure_provider_rejects_non_http_scheme(self) -> None:
        res = _request(
            "POST",
            "/api/llm/providers/openai/configure",
            json={"base_url": "javascript:alert(1)"},
        )
        self.assertEqual(res.status_code, 400)

    def test_unknown_provider_returns_404(self) -> None:
        res = _request("POST", "/api/llm/providers/does-not-exist-xyz/configure", json={})
        self.assertEqual(res.status_code, 404)

    def test_providers_endpoint_never_leaks_api_keys(self) -> None:
        secret = "sk-test-super-secret-value-never-leak-987654"
        with tempfile.TemporaryDirectory() as td:
            cfg_path = Path(td) / "llm_config.json"
            with mock.patch.object(llm_config, "CONFIG_PATH", cfg_path):
                cfg = llm_config.default_config()
                cfg["providers"]["openai"]["api_key"] = secret
                llm_config.save_config(cfg)
                loaded = llm_config.load_config()
                self.assertEqual(loaded["providers"]["openai"]["api_key"], secret)

                res = _request("GET", "/api/llm/providers")
                self.assertEqual(res.status_code, 200)
                self.assertNotIn(secret, res.text)
                openai_entry = next(p for p in res.json()["providers"] if p["id"] == "openai")
                self.assertTrue(openai_entry["key_configured"])
                self.assertTrue(openai_entry["has_stored_key"])


class SessionAndReportLifecycleTests(unittest.TestCase):
    def test_session_create_get_delete_round_trip(self) -> None:
        create = _request(
            "POST",
            "/api/interviews/start",
            json={"interview_type": "technical", "job_role": "Go Backend Engineer", "language": "en"},
        )
        self.assertIn(create.status_code, (200, 201))
        sid = create.json()["id"]

        fetched = _request("GET", f"/api/interviews/{sid}")
        self.assertEqual(fetched.status_code, 200)
        self.assertEqual(fetched.json()["job_role"], "Go Backend Engineer")

        deleted = _request("DELETE", f"/api/interviews/{sid}")
        self.assertEqual(deleted.status_code, 200)

        missing = _request("GET", f"/api/interviews/{sid}")
        self.assertEqual(missing.status_code, 404)

    def test_recreating_after_delete_clears_tombstone(self) -> None:
        first = _request("POST", "/api/interviews/start", json={"interview_type": "behavioral"})
        self.assertIn(first.status_code, (200, 201))
        sid1 = first.json()["id"]
        self.assertEqual(_request("DELETE", f"/api/interviews/{sid1}").status_code, 200)

        second = _request("POST", "/api/interviews/start", json={"interview_type": "technical"})
        self.assertIn(second.status_code, (200, 201))
        sid2 = second.json()["id"]
        # Reusing the deleted row id in SQLite must NOT leave the new session tombstoned.
        fetched = _request("GET", f"/api/interviews/{sid2}")
        self.assertEqual(fetched.status_code, 200)
        self.assertEqual(_request("DELETE", f"/api/interviews/{sid2}").status_code, 200)

    def test_missing_report_returns_404(self) -> None:
        res = _request("GET", "/api/reports/999999?auto_analyze=false")
        self.assertEqual(res.status_code, 404)


class TtsAndDatabaseHelpersTests(unittest.TestCase):
    def test_clean_text_for_tts_strips_markup_and_collapses_punctuation(self) -> None:
        raw = "**Tell me** [pause] about your API (REST)!!! Really?! `foo`"
        cleaned = tts_route.clean_text_for_tts(raw)
        self.assertNotIn("**", cleaned)
        self.assertNotIn("[pause]", cleaned)
        self.assertNotIn("(REST)", cleaned)
        self.assertNotIn("`", cleaned)
        self.assertNotIn("!!!", cleaned)
        self.assertIn("Tell me", cleaned)

    def test_resolve_edge_voice_id_preserves_valid_english_voice(self) -> None:
        # Regression test: valid English voices must never silently revert to Mandarin.
        self.assertEqual(
            tts_route._resolve_edge_voice_id("en-US-BrianNeural"),
            "en-US-BrianNeural",
        )
        self.assertEqual(
            tts_route._resolve_edge_voice_id("en-US-AvaMultilingualNeural"),
            "en-US-AvaMultilingualNeural",
        )
        self.assertEqual(
            tts_route._resolve_edge_voice_id("zh-CN-YunxiNeural"),
            "zh-CN-YunxiNeural",
        )

    def test_resolve_edge_voice_id_falls_back_on_malformed_input(self) -> None:
        self.assertEqual(tts_route._resolve_edge_voice_id(""), "zh-CN-XiaoyiNeural")
        self.assertEqual(tts_route._resolve_edge_voice_id("../../etc/passwd"), "zh-CN-XiaoyiNeural")

    def test_resolve_database_url_normalizes_async_and_relative_sqlite(self) -> None:
        with mock.patch.dict(os.environ, {"DATABASE_URL": "sqlite+aiosqlite:///./data/custom.db"}):
            url = db_mod.resolve_database_url()
            self.assertTrue(url.startswith("sqlite:///"))
            self.assertNotIn("aiosqlite", url)
            self.assertTrue(url.endswith("/data/custom.db"))
            self.assertTrue(Path(url.split(":///", 1)[1]).is_absolute())


if __name__ == "__main__":
    unittest.main()
