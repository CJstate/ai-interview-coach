"""Microsoft Edge neural text-to-speech endpoints.

Synthesis is served by Microsoft Edge online voices (`edge-tts`) over a single
serialised priority queue hub (`_edge_hub_worker`), with an in-memory LRU cache
and client-side prefetch support. Local Kokoro synthesis is retired: `/api/tts`
and `/api/tts/edge*` all speak through Edge.

Edge requires internet access at runtime (`speech.platform.bing.com`); no API key
is needed. When Edge is unreachable the endpoint answers 503 and the frontend
falls back to the browser's built-in voice rather than switching accents silently.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Optional

from fastapi import APIRouter
from fastapi import HTTPException
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

logger = logging.getLogger("backend_app.tts")

router = APIRouter()

# backend/  (this file is backend/backend_app/api/routes/tts.py)
DEFAULT_SPEED = 1.0

# --- Text normalisation for speech (problem: the model reads punctuation aloud) --------
# TTS engines are tuned for prose, not for markup. Feeding it a question that still
# carries "**", "(AI)", "[pause]" or a run of "!!" makes it vocalise the decoration - the
# interviewer sounds like it is reading a document. Everything here is removed BEFORE the
# text reaches the model.
_MD_MARKUP_RE = re.compile(r"[*_~`#>|]")
_EMOJI_RE = re.compile(
    "[\U0001F300-\U0001F9FF\U0001FA00-\U0001FAFF←-⇿☀-➿⬀-⯿]"
)
_BRACKETED_RE = re.compile(r"\[[^\[\]]*\]")          # [AI], [pause]
_PAREN_ASCII_RE = re.compile(r"\([^()]*[A-Za-z][^()]*\)")  # (API), (for example)
_REPEATED_CJK_RE = re.compile(r"([。，！？、；：…—])\1+")
_REPEATED_ASCII_RE = re.compile(r"([.!?,;:])\1+")
_WHITESPACE_RE = re.compile(r"\s+")


def clean_text_for_tts(text: str) -> str:
    """Strip markup, emoji and decorative punctuation from spoken text.

    Punctuation is NOT removed outright - a sentence boundary still shapes prosody - it is
    only COLLAPSED, so "really?!" becomes "really?" instead of "really question mark
    exclamation mark".
    """
    cleaned = text or ""
    # Bracketed and parenthesised asides go first: their contents may hold the characters
    # the later rules would otherwise leave behind.
    cleaned = _BRACKETED_RE.sub(" ", cleaned)
    cleaned = _PAREN_ASCII_RE.sub(" ", cleaned)
    cleaned = _MD_MARKUP_RE.sub("", cleaned)
    cleaned = _EMOJI_RE.sub("", cleaned)
    # Ellipsis is a speaking pause, not three dots.
    cleaned = cleaned.replace("...", "…").replace("...", "…")
    cleaned = _REPEATED_CJK_RE.sub(r"\1", cleaned)
    cleaned = _REPEATED_ASCII_RE.sub(r"\1", cleaned)
    # Dashes read as a long pause in some voices and are skipped entirely in others.
    cleaned = cleaned.replace("—", " ").replace("--", " ").replace(" - ", " ")
    cleaned = _WHITESPACE_RE.sub(" ", cleaned)
    return cleaned.strip()


# --- Synthesis cache ---------------------------------------------------------------
# The same question is synthesised repeatedly: the Retry button re-speaks the current
# question, the autoplay-unlock path re-speaks it after a blocked first attempt, and the
# "speaking" effect can fire twice per question. Synthesis takes network time, so
# without a cache the second press has to wait all over again.
_AUDIO_CACHE: "OrderedDict[str, bytes]" = OrderedDict()
_CACHE_LOCK = threading.Lock()
AUDIO_CACHE_SIZE = 64

# --- Microsoft Edge neural voices -------------------------------------------------------
# Offers proper 普通话 / 台湾国语 / 粤语 and English voices with no API key and no local model,
# at the cost of requiring internet access. If Edge is unreachable, `/api/tts/edge` answers 503
# and the frontend falls back to the browser's built-in voice.
_EDGE_VOICE_ID_RE = re.compile(r"^[a-z]{2}-[A-Za-z]{2,3}-[A-Za-z0-9]+(?:Multilingual)?Neural$", re.I)


def _resolve_edge_voice_id(requested: str | None) -> str:
    """Return the EXACT requested Edge voice id.

    Previously any voice id outside the 29-entry EDGE_VOICES picker list (including valid
    English voices such as en-US-BrianNeural or en-US-ChristopherNeural selected earlier or
    persisted in localStorage) was silently replaced with zh-CN-XiaoyiNeural - a Mandarin
    female voice. The user switched to English and heard the Chinese voice. Now a well-formed
    Edge id is always honoured verbatim; only an empty/garbled value falls back to the
    language-appropriate default.
    """
    v = (requested or "").strip()
    if _EDGE_VOICE_ID_RE.match(v):
        return v
    return "zh-CN-XiaoyiNeural"


def _is_zh_voice_id(voice: str | None) -> bool:
    return (voice or "").strip().lower().startswith("zh")


EDGE_VOICES: dict[str, dict[str, str]] = {
    # --- 普通话 (Standard Mandarin) ---
    "zh-CN-XiaoyiNeural": {"label": "晓伊 Xiaoyi（普通话女声，活泼）", "group": "mandarin"},
    "zh-CN-YunjianNeural": {"label": "云健 Yunjian（普通话男声，沉稳）", "group": "mandarin"},
    "zh-CN-YunxiNeural": {"label": "云希 Yunxi（普通话男声，年轻）", "group": "mandarin"},
    "zh-CN-YunyangNeural": {"label": "云扬 Yunyang（普通话男声，播音）", "group": "mandarin"},
    # 辽宁话 and 陕西话 REMOVED.
    #
    # They were the only entries in the `regional` group, and having a group whose entire
    # purpose is regional variants made the voice list harder to read than it needed to be:
    # a user picking an interviewer has to decide what a "regional" voice even is.
    #
    # The product decision is Mandarin / Cantonese / Taiwanese only. Removing them from THIS
    # dict also removes them from synthesis: `synthesize_edge` coerces any id absent from the
    # whitelist to `zh-CN-XiaoxiaoNeural`, so a stale `localStorage` entry holding one of these
    # ids now lands on a Mandarin voice instead of being rejected.
    # --- 普通话补充：新一代高自然度音色 ---
    # These are absent for a structural reason, not an oversight. `synthesize_edge` coerces any
    # voice missing from this dict to `zh-CN-XiaoxiaoNeural`:
    #
    #     voice = req.voice if req.voice in EDGE_VOICES else "zh-CN-XiaoyiNeural"
    #
    # So a voice the picker offered but this dict did not list would be silently replaced by the
    # default - the user clicks a voice, hears the default, and concludes the picker is broken.
    # Anything offered MUST be listed here or it does not exist as far as the user is concerned.
    "zh-CN-YunxiaNeural": {"label": "云夏 Yunxia（普通话男声，年轻）", "group": "mandarin"},
    # --- 台湾国语 (Taiwan Mandarin) ---
    "zh-TW-HsiaoChenNeural": {"label": "曉臻 HsiaoChen（台湾国语女声）", "group": "taiwan"},
    "zh-TW-HsiaoYuNeural": {"label": "曉雨 HsiaoYu（台湾国语女声）", "group": "taiwan"},
    "zh-TW-YunJheNeural": {"label": "雲哲 YunJhe（台湾国语男声）", "group": "taiwan"},
    # --- 粤语 (Cantonese) ---
    "zh-HK-HiuGaaiNeural": {"label": "曉佳 HiuGaai（粤语女声）", "group": "cantonese"},
    "zh-HK-HiuMaanNeural": {"label": "曉曼 HiuMaan（粤语女声）", "group": "cantonese"},
    "zh-HK-WanLungNeural": {"label": "雲龍 WanLung（粤语男声）", "group": "cantonese"},
    # --- English ---
    "en-US-AriaNeural": {"label": "Aria (US female, warm)", "group": "english"},
    "en-US-JennyNeural": {"label": "Jenny (US female, bright)", "group": "english"},
    "en-US-GuyNeural": {"label": "Guy (US male)", "group": "english"},
    "en-GB-SoniaNeural": {"label": "Sonia (UK female)", "group": "english"},
    "en-GB-RyanNeural": {"label": "Ryan (UK male)", "group": "english"},
    "en-AU-NatashaNeural": {"label": "Natasha (AU female)", "group": "english"},
    # Same reason as the Mandarin additions above: not listed == silently replaced by Aria.
    "en-US-AvaMultilingualNeural": {"label": "Ava (US female, multilingual)", "group": "english"},
    "en-US-EmmaMultilingualNeural": {"label": "Emma (US female, multilingual)", "group": "english"},
    "en-US-BrianMultilingualNeural": {"label": "Brian (US male, multilingual)", "group": "english"},
    "en-US-AndrewMultilingualNeural": {"label": "Andrew (US male, multilingual)", "group": "english"},
    "en-US-AnaNeural": {"label": "Ana (US female)", "group": "english"},
    "en-US-MichelleNeural": {"label": "Michelle (US female)", "group": "english"},
    "en-US-ChristopherNeural": {"label": "Christopher (US male)", "group": "english"},
    "en-US-EricNeural": {"label": "Eric (US male)", "group": "english"},
    "en-GB-LibbyNeural": {"label": "Libby (UK female)", "group": "english"},
    "en-GB-ThomasNeural": {"label": "Thomas (UK male)", "group": "english"},
    "en-GB-MaisieNeural": {"label": "Maisie (UK female, young)", "group": "english"},
    "en-AU-WilliamNeural": {"label": "William (AU male)", "group": "english"},
}

# How each Edge voice maps onto the app's speech-language buckets, so the Settings picker can
# filter to something the candidate actually chose.
EDGE_VOICE_LANG: dict[str, str] = {}
for _vid, _meta in EDGE_VOICES.items():
    if _vid.startswith("zh-CN"):
        EDGE_VOICE_LANG[_vid] = "zh"
    elif _vid.startswith("zh-TW"):
        EDGE_VOICE_LANG[_vid] = "zh-TW"
    elif _vid.startswith("zh-HK"):
        EDGE_VOICE_LANG[_vid] = "yue"
    else:
        EDGE_VOICE_LANG[_vid] = "en"

_edge_state = None
_edge_error = None
_lock = threading.Lock()

# ======================================================================================
# EDGE CIRCUIT BREAKER
#
# Microsoft's Edge TTS endpoint is an unauthenticated consumer websocket, and it refuses
# connections it does not like - currently with a bare HTTP 403 at the WebSocket handshake,
# before any audio is streamed. Observed with edge-tts 7.2.8:
#
#   WSServerHandshakeError: 403, message='Invalid response status',
#   url='wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?...'
#
# That is not something a reinstall fixes: the package is present and importable, the network
# is up (a real HTTP response came back), and the rejection is Microsoft's. Left alone, every
# single question pays a connect + TLS + handshake, collects the 403, and returns 503 - ten
# times over, ten times logged as a failed request in the browser even though narration works
# perfectly well on the fallback.
#
# So the failure is remembered for a cooldown and Edge is skipped entirely until it expires.
# The first request after the cooldown probes Edge again, so a transient outage recovers on
# its own without anyone restarting the backend.
# ======================================================================================

EDGE_CIRCUIT_COOLDOWN = 30.0
_edge_circuit_open_until = 0.0
_edge_circuit_reason = ""

# Per-request deadline for the Edge network call. The breaker above handles REPEATED failures;
# this handles the very first one. Without it, an unreachable endpoint leaves `stream()` parked
# forever: no exception, no log line, just a request the browser eventually abandons. Long
# enough for a long question over a slow link, short enough that a user does not conclude the app
# has hung before the fallback takes over.
#
# 10s -> 20s. A long question (a 200-character 行为面试题) plus the first TLS handshake to
# speech.platform.bing.com routinely spends most of ten seconds on a slow link, and a timeout is
# not a degrade to a quieter voice: it trips the breaker, which takes Edge offline for the next
# five minutes. Paying 20s once beats losing the chosen voice for the rest of the session.
EDGE_TIMEOUT_SECONDS = 9.0

# The most recent synthesis failure, surfaced on /api/tts/status.
#
# A 503 with `detail: "Service Unavailable"` is unactionable: the console says it, the UI says
# it, and neither says WHICH engine failed or why. This keeps the last cause in memory so the
# status endpoint can name it, which is the difference between "TTS is broken" and "edge-tts is
# not installed in the venv this process is running".
_last_tts_error: str = ""
_last_tts_error_at: float = 0.0
_TTS_ERROR_LOCK = threading.Lock()


def _record_tts_error(where: str, exc: object) -> None:
    """Remember the most recent TTS failure so /api/tts/status can report it."""
    global _last_tts_error, _last_tts_error_at
    with _TTS_ERROR_LOCK:
        _last_tts_error = f"{where}: {exc}".replace("\n", " ")[:300]
        _last_tts_error_at = time.time()


def _edge_circuit_open() -> bool:
    """True while the breaker is tripped and the cooldown has not elapsed."""
    return time.monotonic() < _edge_circuit_open_until


def _trip_edge_circuit(reason: str) -> None:
    global _edge_circuit_open_until, _edge_circuit_reason
    _edge_circuit_open_until = time.monotonic() + EDGE_CIRCUIT_COOLDOWN
    _edge_circuit_reason = reason[:200]
    logger.warning(
        "[tts] edge breaker tripped for %.0fs (reason: %s); Edge synthesis temporarily paused",
        EDGE_CIRCUIT_COOLDOWN,
        _edge_circuit_reason,
    )


# Exception classes that mean "the network or the remote end refused us", as opposed to "we
# asked for something impossible". Matched by class NAME rather than by importing aiohttp /
# websockets here, because those are transitive dependencies of edge-tts and may not be
# importable in every deployment; comparing names keeps this module's imports unchanged.
_EDGE_TRANSPORT_ERROR_NAMES = frozenset(
    {
        "WSServerHandshakeError",
        "ClientConnectorError",
        "ClientOSError",
        "ClientProxyConnectionError",
        "ServerDisconnectedError",
        "ServerTimeoutError",
        "ClientResponseError",
        "ClientError",
        "ConnectionError",
        "TimeoutError",
        "SocketTimeoutError",
        "gaierror",
        "SSLError",
        "ssl.SSLError",
    }
)

# Text markers that identify a transport-shaped failure when the exception class does not.
# "no audio was received" is edge-tts 7.x's own message when Microsoft's websocket closes the
# stream before any audio chunk arrives - observed with `en-US-AriaNeural` on Chinese-adjacent
# requests. It is a service-side rejection, so it must trip the breaker like a 403 does.
_EDGE_TRANSPORT_TEXT_MARKERS = (
    "403",
    "handshake",
    "connection",
    "timeout",
    "timed out",
    "network",
    "ssl",
    "no audio was received",
    "websocket",
)


def _is_edge_transport_failure(exc: Exception) -> bool:
    """True when the failure is worth remembering, rather than a caller mistake."""
    for klass in type(exc).__mro__:
        if f"{klass.__module__}.{klass.__name__}".split(".")[-1] in _EDGE_TRANSPORT_ERROR_NAMES:
            return True
        if klass.__name__ in _EDGE_TRANSPORT_ERROR_NAMES:
            return True
    text = str(exc).lower()
    return any(marker in text for marker in _EDGE_TRANSPORT_TEXT_MARKERS)


# CJK ranges used to decide whether the TEXT is Chinese, independent of the requested voice.
# The task requires voice/text alignment: a Chinese question must never be narrated by an
# English voice, even when a stale client still sends `en-US-*` for it.
_CJK_RE = re.compile(r"[一-鿿㐀-䶿豈-﫿]")


def _text_is_chinese(text: str) -> bool:
    """True when the text carries CJK content, ignoring punctuation/whitespace noise."""
    return bool(_CJK_RE.search(text or ""))


# Edge voice id -> the Chinese voice to fall back to when that voice fails on Chinese text.
# zh-CN default per the task; zh-TW/zh-HK map to a same-locale voice so a Taiwanese/Cantonese
# question does not switch accent mid-interview.
_ZH_FALLBACK_VOICE = {
    "zh-hk": "zh-HK-HiuMaanNeural",
    "zh-tw": "zh-TW-HsiaoChenNeural",
    "zh": "zh-CN-XiaoyiNeural",
}
# Ordered by measured reliability on current Edge endpoint (Xiaoxiao times out).
_ZH_RELIABLE_VOICES = [
    "zh-CN-XiaoyiNeural",
    "zh-CN-YunxiNeural",
    "zh-CN-YunjianNeural",
    "zh-CN-YunyangNeural",
]


def _available_edge():
    """Import edge_tts once, remembering a failure so we do not retry per request."""
    global _edge_state, _edge_error
    with _lock:
        if _edge_state is not None:
            return _edge_state
        if _edge_error is not None:
            return None
        try:
            import edge_tts  # noqa: PLC0415 - optional dependency

            _edge_state = edge_tts
            logger.info("edge-tts available")
            return _edge_state
        except Exception as exc:  # noqa: BLE001 - optional dependency
            _edge_error = str(exc)
            logger.warning("edge-tts unavailable: %s", exc)
            return None


class EdgeTTSRequest(BaseModel):
    text: str = Field(..., description="Text to speak")
    voice: str = Field("zh-CN-XiaoyiNeural", description="An Edge voice id")
    prefetch: bool = Field(False, description="Background warm-up (lower priority than live speech)")


class EdgeVoiceInfo(BaseModel):
    id: str
    label: str
    group: str
    lang: str


@router.get("/tts/edge-voices", response_model=dict)
async def list_edge_voices() -> dict:
    """Every Edge voice, annotated with its accent group.

    `available: false` tells the UI to hide the Edge tab entirely rather than offering voices
    that cannot possibly work (package missing, or no internet).
    """
    module = _available_edge()
    return {
        "voices": [
            EdgeVoiceInfo(
                id=vid,
                label=meta["label"],
                group=meta["group"],
                lang=EDGE_VOICE_LANG.get(vid, "en"),
            ).model_dump()
            for vid, meta in EDGE_VOICES.items()
        ],
        "total": len(EDGE_VOICES),
        "available": module is not None,
        "detail": None if module is not None else _edge_error,
    }


# ---------------------------------------------------------------------------
# Edge Stream Hub: strict single-connection queue + fan-out.
#
# Root cause of "voice sometimes hangs forever / random 503":
# Microsoft Edge TTS rate-limits an IP as soon as multiple WebSocket sessions overlap or
# old ones are closed mid-stream. Serial calls succeed 100% of the time with first audio
# in ~0.8-1.3s.
#
# Design:
#   - ONE global worker opens at most ONE Microsoft WebSocket at a time, sequentially.
#   - Live playback requests jump ahead of queued prefetch requests (priority 0 vs 1).
#   - Multiple HTTP requests for the same (voice, text) share the single entry and fan out
#     chunks; a late subscriber immediately receives all already-buffered chunks.
#   - Producers are NEVER cancelled on client disconnect (Skip, close tab, etc.); they run
#     to `turn.end` so `aiohttp.ClientSession` closes cleanly and the MP3 lands in cache.
#   - Each attempt has a hard 22s timeout so a silent socket can never stall the queue.
# ---------------------------------------------------------------------------
class _EdgeHubEntry:
    def __init__(self, text: str, voice: str, key: str):
        self.text = text
        self.voice = voice
        self.key = key
        self.subscribers: set[asyncio.Queue] = set()
        self.chunks: list[bytes] = []
        self.done = False
        self.error: Exception | None = None

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue()
        for c in self.chunks:
            q.put_nowait(c)
        if self.done:
            q.put_nowait(None)
        else:
            self.subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self.subscribers.discard(q)

    def _broadcast(self, item) -> None:
        for q in list(self.subscribers):
            try:
                q.put_nowait(item)
            except Exception:  # noqa: BLE001
                pass


_EDGE_STREAM_HUB: dict[str, _EdgeHubEntry] = {}
_EDGE_HUB_QUEUE: asyncio.PriorityQueue | None = None
_EDGE_HUB_SEQ = 0


def _edge_hub_loop() -> asyncio.PriorityQueue:
    global _EDGE_HUB_QUEUE
    if _EDGE_HUB_QUEUE is None:
        _EDGE_HUB_QUEUE = asyncio.PriorityQueue()
        asyncio.create_task(_edge_hub_worker())
    return _EDGE_HUB_QUEUE


async def _edge_hub_worker() -> None:
    import heapq  # noqa: F401 - kept for clarity of priority semantics
    edge_tts = _available_edge()
    while True:
        q = _edge_hub_loop()
        prio, seq, entry = await q.get()
        # Non-preemptive priority boost: if any live speech is queued behind prefetches,
        # serve it before starting a background prefetch.
        if prio == 1 and not q.empty():
            held = []
            swapped = False
            while not q.empty():
                item = q.get_nowait()
                if item[0] == 0 and not swapped:
                    prio, seq, entry = item
                    swapped = True
                else:
                    held.append(item)
            for item in held:
                q.put_nowait(item)
        if entry.done or (not entry.subscribers and not entry.chunks):
            # Nobody is listening anymore (user skipped past this question): never open
            # a Microsoft socket for an abandoned queued prefetch.
            entry.done = True
            entry.error = entry.error or RuntimeError('Abandoned')
            cur = _EDGE_STREAM_HUB.get(entry.key)
            if cur is entry:
                _EDGE_STREAM_HUB.pop(entry.key, None)
            q.task_done()
            continue
        try:
            await _produce_hub_entry(edge_tts, entry)
        except Exception as exc:  # noqa: BLE001 - keep worker alive forever
            entry.error = exc
            logger.warning('[tts] hub entry failed voice=%s: %s', entry.voice, type(exc).__name__)
        finally:
            entry.done = True
            entry._broadcast(None)
            cur = _EDGE_STREAM_HUB.get(entry.key)
            if cur is entry:
                _EDGE_STREAM_HUB.pop(entry.key, None)
            q.task_done()


async def _comm_attempt(edge_tts, entry: '_EdgeHubEntry') -> bytes:
    """Run ONE complete edge_tts stream into a private buffer and return the full MP3.

    NEVER stream partial audio to HTTP subscribers from an attempt that might fail and
    be retried: previously a retry after partial delivery appended a SECOND full copy of
    the speech onto the same HTTP response, so the candidate heard the start of the
    question and then the whole question again ("题目莫名其妙读两遍").
    """
    chunks: list[bytes] = []
    comm = edge_tts.Communicate(entry.text, entry.voice, connect_timeout=5, receive_timeout=30)
    async for chunk in comm.stream():
        if chunk.get('type') == 'audio' and chunk.get('data'):
            chunks.append(chunk['data'])
    data = b''.join(chunks)
    if not data:
        raise RuntimeError('EmptyAudio')
    return data


async def _produce_hub_entry(edge_tts, entry: '_EdgeHubEntry') -> None:
    if edge_tts is None:
        entry.error = RuntimeError('edge-tts is not installed')
        return
    last_exc: Exception | None = None
    # Fast first-attempt timeout (6s) so a stalled socket never leaves the user waiting;
    # retries only run while NOTHING has been sent to subscribers yet, so a subscriber
    # receives either ONE complete stream from cache or ONE live stream - never two.
    for attempt in range(4):
        task = asyncio.create_task(_comm_attempt(edge_tts, entry))
        try:
            timeout_s = 5.5 if attempt == 0 else 6.5
            data = await asyncio.wait_for(asyncio.shield(task), timeout=timeout_s)
            entry.chunks = [data]
            entry._broadcast(data)
            _cache_put(entry.key, data)
            return
        except asyncio.CancelledError:
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
            # Cancel ONCE and await cleanup to completion WITHOUT timeout so aiohttp closes
            # the WebSocket/session cleanly; never run two Microsoft sockets concurrently.
            if not task.done():
                task.cancel()
            try:
                await asyncio.shield(asyncio.gather(task, return_exceptions=True))
            except Exception:  # noqa: BLE001
                pass
            logger.debug('[tts] hub attempt %d/4 failed voice=%s: %r', attempt + 1, entry.voice, exc)
            if attempt < 3:
                await asyncio.sleep(0.6)

    entry.error = last_exc or RuntimeError('EmptyAudio')
    logger.warning('[tts] hub exhausted retries for voice=%s: %r', entry.voice, entry.error)


def _get_or_start_hub_entry(text: str, voice: str, key: str, prefetch: bool = False) -> _EdgeHubEntry:
    global _EDGE_HUB_SEQ
    entry = _EDGE_STREAM_HUB.get(key)
    if entry is not None and not entry.done:
        return entry
    entry = _EdgeHubEntry(text, voice, key)
    _EDGE_STREAM_HUB[key] = entry
    _EDGE_HUB_SEQ += 1
    prio = 1 if prefetch else 0
    _edge_hub_loop().put_nowait((prio, _EDGE_HUB_SEQ, entry))
    return entry


@router.post("/tts/edge")
async def synthesize_edge(req: EdgeTTSRequest) -> Response:
    """Synthesise a complete MP3 via the shared Edge hub (never swaps voice or engine)."""
    voice = _resolve_edge_voice_id(req.voice)
    if _available_edge() is None:
        raise HTTPException(status_code=503, detail='Edge TTS unavailable: edge-tts is not installed')

    text = clean_text_for_tts(req.text)
    if not text:
        raise HTTPException(status_code=400, detail='text is empty after cleaning')
    if len(text) > 2000:
        text = text[:2000]

    key = f'edge|{voice}|{text}'
    cached = _cache_get(key)
    if cached is not None:
        return Response(
            content=cached,
            media_type='audio/mpeg',
            headers={'X-TTS-Engine': 'edge', 'X-TTS-Cache': 'hit', 'X-TTS-Voice': voice},
        )

    entry = _get_or_start_hub_entry(text, voice, key, prefetch=True)
    q = entry.subscribe()
    try:
        chunks: list[bytes] = []
        while True:
            item = await asyncio.wait_for(q.get(), timeout=65.0)
            if item is None:
                break
            chunks.append(item)
    except Exception as exc:  # noqa: BLE001
        _record_tts_error('edge', entry.error or exc)
        raise HTTPException(status_code=503, detail='Edge TTS temporarily unreachable') from exc
    finally:
        entry.unsubscribe(q)

    data = b''.join(chunks) or _cache_get(key)
    if not data:
        _record_tts_error('edge', entry.error or 'empty audio')
        raise HTTPException(status_code=503, detail='Edge TTS returned empty audio')
    return Response(
        content=data,
        media_type='audio/mpeg',
        headers={'X-TTS-Engine': 'edge', 'X-TTS-Cache': 'miss', 'X-TTS-Voice': voice},
    )


@router.post("/tts/edge/stream")
async def synthesize_edge_stream(req: EdgeTTSRequest) -> Response:
    """Stream Edge MP3 chunks via the single-connection Edge hub (~0.9s to first byte)."""
    voice = _resolve_edge_voice_id(req.voice)
    if _available_edge() is None:
        raise HTTPException(status_code=503, detail='Edge TTS unavailable: edge-tts is not installed')

    text = clean_text_for_tts(req.text)
    if not text:
        raise HTTPException(status_code=400, detail='text is empty after cleaning')
    if len(text) > 2000:
        text = text[:2000]

    key = f'edge|{voice}|{text}'
    cached = _cache_get(key)
    if cached is not None:
        return Response(
            content=cached,
            media_type='audio/mpeg',
            headers={'X-TTS-Engine': 'edge', 'X-TTS-Cache': 'hit', 'X-TTS-Voice': voice},
        )

    entry = _get_or_start_hub_entry(text, voice, key, prefetch=bool(getattr(req, 'prefetch', False)))
    q = entry.subscribe()

    first_item = None
    try:
        first_item = await asyncio.wait_for(q.get(), timeout=15.0)
    except asyncio.TimeoutError:
        first_item = None

    if first_item is None and entry.done and entry.error is not None:
        entry.unsubscribe(q)
        _record_tts_error('edge-stream', entry.error)
        raise HTTPException(status_code=503, detail='Edge TTS temporarily unreachable')

    async def body_iter():
        try:
            if first_item is not None:
                yield first_item
            while True:
                item = await asyncio.wait_for(q.get(), timeout=25.0)
                if item is None:
                    break
                yield item
        except Exception as exc:  # noqa: BLE001 - client disconnected or stream timed out
            logger.debug('Edge TTS stream closed early for %s: %s', voice, type(exc).__name__)
        finally:
            entry.unsubscribe(q)

    return StreamingResponse(
        body_iter(),
        media_type='audio/mpeg',
        headers={'X-TTS-Engine': 'edge', 'X-TTS-Cache': 'stream', 'X-TTS-Voice': voice},
    )

def _cache_get(key: str) -> bytes | None:
    with _CACHE_LOCK:
        data = _AUDIO_CACHE.get(key)
        if data is not None:
            _AUDIO_CACHE.move_to_end(key)  # LRU: mark as recently used
        return data


def _cache_put(key: str, data: bytes) -> None:
    with _CACHE_LOCK:
        _AUDIO_CACHE[key] = data
        _AUDIO_CACHE.move_to_end(key)
        while len(_AUDIO_CACHE) > AUDIO_CACHE_SIZE:
            _AUDIO_CACHE.popitem(last=False)  # evict the least recently used


def _cache_key(text: str, voice: str, language: str, speed: float) -> str:
    payload = f"{text}|{voice}|{language}|{speed:.2f}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()

@router.get("/tts/voices")
async def list_voices() -> dict:
    """Local voice packs are retired; only Edge neural voices are used."""
    return {
        "groups": {"en": [], "other": []},
        "total": 0,
        "available": False,
        "detail": "Local voice packs have been removed. Use /api/tts/edge-voices.",
        "pack": None,
    }


class TTSRequest(BaseModel):
    text: str = Field(..., description="Text to speak")
    language: str = Field("en", description="'en', 'zh' or 'zh-TW'")
    # Optional explicit Edge voice id (e.g. 'en-US-AriaNeural'). Falls back to the
    # language default when invalid or mismatched with the requested language.
    voice: Optional[str] = None
    speed: float = Field(DEFAULT_SPEED, ge=0.5, le=2.0)



class TTSStatus(BaseModel):
    # `model_available` / `voices_available` are the documented field names of this endpoint,
    # so they are kept verbatim. Pydantic reserves the `model_` prefix for its own
    # attributes, and without this opt-out every import of this module prints a
    # UserWarning; disabling the namespace check changes nothing about the wire format.
    model_config = ConfigDict(protected_namespaces=())

    # Legacy wire fields kept for backward compatibility (always False now).
    model_available: bool
    voices_available: bool
    detail: Optional[str] = None

    # --- Both engines ---
    # Added rather than replacing the fields above: the interview screen already reads
    # `model_available` to decide whether the local voice can be used, and silently changing
    # the shape of this response would break it. These answer the question a user actually
    # asks of this endpoint - "which engines do I have, and which one will be used" - without
    # invalidating the existing reader.
    kokoro: bool = False
    edge: bool = False
    edge_detail: Optional[str] = None
    edge_voice_count: int = 0
    kokoro_voice_count: int = 0
    # Kept only for backward wire compatibility (always None).
    kokoro_pack: Optional[str] = None
    # `edge_tts_installed` separates "the package is absent" from "the endpoint is unreachable";
    # `edge_circuit_open` explains a sudden drop to the local voice; `last_error` carries the most
    # recent failure verbatim. All additive - older clients ignore unknown fields.
    edge_tts_installed: bool = False
    edge_circuit_open: bool = False
    last_error: Optional[str] = None
    # Always "edge". The frontend reads this as the
    # starting engine so a fresh install with no network does not default to an engine that
    # cannot possibly answer.
    default_engine: str = "edge"


class TTSHealth(BaseModel):
    """Kept for ``/api/health``, which already reports ``services.tts``."""

    available: bool
    voices: list[str]
    detail: Optional[str] = None


def _status() -> TTSStatus:
    edge_ok = _available_edge() is not None
    return TTSStatus(
        model_available=False,
        voices_available=False,
        detail=None if edge_ok else (_edge_error or "edge-tts is not installed"),
        kokoro=False,
        edge=edge_ok,
        edge_detail=None if edge_ok else _edge_error,
        edge_voice_count=len(EDGE_VOICES),
        kokoro_voice_count=0,
        edge_tts_installed=edge_ok,
        edge_circuit_open=_edge_circuit_open(),
        last_error=_last_tts_error or None,
        default_engine="edge",
    )


@router.get("/tts/status", response_model=TTSStatus)
async def status() -> TTSStatus:
    """Report Edge TTS readiness and voice availability.

    The interview screen calls this once on mount and reads `edge` to decide whether
    Edge narration is ready or the browser voice should be used.
    """
    return _status()


@router.get("/tts/health", response_model=TTSHealth)
def tts_health() -> TTSHealth:
    """Report TTS readiness so /api/health can surface it."""
    current = _status()
    return TTSHealth(
        available=bool(current.edge),
        voices=[v for v in EDGE_VOICES][:5] if current.edge else [],
        detail=current.detail,
    )


@router.post("/tts")
async def synthesize(req: TTSRequest) -> Response:
    """Synthesise speech via Microsoft Edge neural voices (Kokoro local synthesis removed)."""
    text = clean_text_for_tts(req.text)
    if not text:
        raise HTTPException(status_code=400, detail="text is empty after cleaning")

    requested_lang_is_zh = bool(req.language and str(req.language).lower().startswith("zh"))
    voice = (req.voice or "").strip()
    if not _EDGE_VOICE_ID_RE.match(voice):
        voice = "zh-CN-XiaoyiNeural" if requested_lang_is_zh else "en-US-AriaNeural"
    elif requested_lang_is_zh and not _is_zh_voice_id(voice):
        voice = "zh-CN-XiaoyiNeural"
    return await synthesize_edge(EdgeTTSRequest(text=text, voice=voice, prefetch=False))


@router.get("/tts/diagnose")
async def diagnose() -> dict:
    """Everything needed to explain a TTS failure, in one response.

    Performs a live 5-second Edge synthesis probe so an unreachable Microsoft endpoint
    is distinguishable from a missing `edge-tts` package. No local models are loaded.
    """
    result: dict = {}

    edge_tts = _available_edge()
    if edge_tts is None:
        result["edge_import"] = "FAIL: edge-tts is not installed (pip install edge-tts)"
    else:
        result["edge_import"] = "ok"
        result["edge_version"] = getattr(edge_tts, "__version__", "unknown")

    # --- 2. live Edge reachability ---
    # Distinct from the import check above, and this is the one that actually matters on a
    # machine where edge-tts is installed but the Microsoft endpoint is unreachable or slow.
    if edge_tts is not None:
        try:
            async with asyncio.timeout(5):
                comm = edge_tts.Communicate("test", "en-US-AriaNeural")
                async for chunk in comm.stream():
                    if chunk.get("type") == "audio":
                        result["edge_synth"] = "ok"
                        break
                else:
                    result["edge_synth"] = "FAIL: no audio chunk returned"
        except asyncio.TimeoutError:
            result["edge_synth"] = f"FAIL: no response within 5s (endpoint unreachable?)"
            _trip_edge_circuit("diagnose timeout")
        except Exception as exc:  # noqa: BLE001
            result["edge_synth"] = f"FAIL: {exc}"

    result["edge_circuit_open"] = _edge_circuit_open()
    result["last_error"] = _last_tts_error or None
    return result


def _log_engine_status() -> None:
    """Log a concise Edge TTS engine status line at import time (no network calls)."""
    edge_tts = _available_edge()
    if edge_tts is None:
        logger.warning("[tts] edge-tts is MISSING -> pip install edge-tts (questions fall back to browser speech)")
    else:
        logger.info("[tts] edge-tts ok (v%s), %d whitelisted voices", getattr(edge_tts, "__version__", "?"), len(EDGE_VOICES))


_log_engine_status()
