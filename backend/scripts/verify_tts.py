"""Offline contract check for the Edge-only TTS route (no network calls required).

Verifies:
1. Status/health report Edge as the single engine and preserve wire compatibility fields.
2. Text cleaning strips markdown/emoji and collapses markup before synthesis.
3. Language/voice resolution honours explicit Edge voices and falls back by language.
4. Empty text raises HTTP 400 before touching the network.
"""

import asyncio
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi import HTTPException  # noqa: E402
from fastapi.responses import Response  # noqa: E402

from backend_app.api.routes import tts  # noqa: E402


async def main() -> int:
    failures: list[str] = []

    def check(name: str, ok: bool, info: str = "") -> None:
        print(f"  {'PASS' if ok else 'FAIL'}  {name}{f' -> {info}' if info else ''}")
        if not ok:
            failures.append(name)

    st = tts._status()
    hl = tts.tts_health()
    check("status default_engine is edge", st.default_engine == "edge", st.default_engine)
    check("status kokoro disabled", st.kokoro is False and st.model_available is False)
    check("health shape valid", isinstance(hl.available, bool))

    cleaned = tts.clean_text_for_tts("**Hello** (aside) [link](https://x) world?!")
    check("clean_text_for_tts strips markup", "*" not in cleaned and "[" not in cleaned, repr(cleaned))

    check("zh voice kept verbatim",
          tts._resolve_edge_voice_id("zh-CN-XiaoxiaoNeural") == "zh-CN-XiaoxiaoNeural")
    check("en voice kept verbatim",
          tts._resolve_edge_voice_id("en-US-BrianNeural") == "en-US-BrianNeural")

    try:
        await tts.synthesize(tts.TTSRequest(text="  **  ", language="en"))
        check("empty cleaned text raises 400", False)
    except HTTPException as exc:
        check("empty cleaned text raises 400", exc.status_code == 400, str(exc.status_code))

    sentinel = Response(content=b"fake-audio", media_type="audio/mpeg")
    with patch.object(tts, "synthesize_edge", new=AsyncMock(return_value=sentinel)) as m:
        r = await tts.synthesize(tts.TTSRequest(text="Hello there", language="en"))
        req_sent = m.call_args[0][0]
        check("en request routes to en voice", req_sent.voice.startswith("en-"), req_sent.voice)
        check("synthesize returns audio response", r is sentinel)

        await tts.synthesize(tts.TTSRequest(text="你好世界", language="zh", voice="en-US-AriaNeural"))
        req_zh = m.call_args[0][0]
        check("zh language overrides mismatched en voice", req_zh.voice.startswith("zh-"), req_zh.voice)

    print()
    if failures:
        print(f"TTS CONTRACT CHECK FAILED: {failures}")
        return 1
    print("TTS CONTRACT OK")
    return 0


raise SystemExit(asyncio.run(main()))
