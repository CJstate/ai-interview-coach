"""
Call-path tests for the shared NIM chat helper. No network, no model.

Two behaviours here were each worth a production incident, and neither is visible from
reading one function:

  * the reasoning knob is sent to NVIDIA (and only to NVIDIA) - it is what took the
    9-question batch from 61s to 17s, and other endpoints are free to reject the field
  * a stream that dies having received NOTHING is retried, not re-sent non-streaming.
    Re-sending it queued behind the same overloaded server for the same ~39s, which is
    what turned the batch endpoint into a 504 against its own 90s budget.
"""

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

# Run from anywhere: make the backend package importable regardless of CWD.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend_app.services import ai_bridge  # noqa: E402

NVIDIA_URL = "https://integrate.api.nvidia.com/v1"
OTHER_URL = "https://api.openai.com/v1"

results = []


def check(label, ok, detail=''):
    results.append((label, bool(ok)))
    print(f"  {'PASS' if ok else 'FAIL'}  {label}" + (f'  {detail}' if detail else ''))


def _chunk(text):
    return SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content=text))])


class _FakeClient:
    """Records every request; replays ``behavior`` for streaming calls."""

    def __init__(self, behavior, base_url=NVIDIA_URL):
        self.base_url = base_url
        self.behavior = behavior
        self.calls = []
        calls = self.calls
        behavior_fn = behavior  # the inner class must not resolve this through its own `self`

        class _Completions:
            def create(self, **kwargs):
                calls.append(kwargs)
                if kwargs.get("stream"):
                    return behavior_fn()
                return SimpleNamespace(
                    choices=[SimpleNamespace(message=SimpleNamespace(content="non-streaming answer"))]
                )

        self.chat = SimpleNamespace(completions=_Completions())


def _answers(text):
    return lambda: iter([_chunk(text)])


def _dies_before_any_token(err=Exception("Connection error.")):
    def behave():
        raise err
    return behave


def _dies_mid_stream(text, err=Exception("Connection error.")):
    def behave():
        def stream():
            yield _chunk(text)
            raise err
        return stream()
    return behave


def _nim_chat_with(fake):
    original = ai_bridge.get_llm_client
    ai_bridge.get_llm_client = lambda *a, **k: fake
    try:
        return ai_bridge.nim_chat(system_prompt="s", user_prompt="u", max_tokens=64)
    finally:
        ai_bridge.get_llm_client = original


print('== the reasoning knob is NVIDIA-only ==')
check('sent to NVIDIA', ai_bridge._nim_extra_body(SimpleNamespace(base_url=NVIDIA_URL))
      == {"reasoning_effort": "none"})
check('not sent to a generic OpenAI-compatible endpoint',
      ai_bridge._nim_extra_body(SimpleNamespace(base_url=OTHER_URL)) is None)
check('not sent when the client has no base_url',
      ai_bridge._nim_extra_body(SimpleNamespace()) is None)

print('\n== the knob reaches the request ==')
fake = _FakeClient(_answers("hello"))
_nim_chat_with(fake)
check('streaming request carries extra_body', fake.calls[0].get("extra_body")
      == {"reasoning_effort": "none"})

print('\n== a healthy stream is used as-is ==')
fake = _FakeClient(_answers("hello"))
check('returns the streamed text', _nim_chat_with(fake) == "hello")
check('exactly one request', len(fake.calls) == 1, f'got {len(fake.calls)}')

print('\n== nothing received -> raise, do NOT re-send non-streaming ==')
fake = _FakeClient(_dies_before_any_token())
try:
    _nim_chat_with(fake)
    check('raises', False, 'returned normally')
except ai_bridge._StreamTransportError as exc:
    check('raises _StreamTransportError', True, str(exc)[:60])
except Exception as exc:  # noqa: BLE001
    check('raises _StreamTransportError', False, f'raised {type(exc).__name__}')
check('no second request was sent', len(fake.calls) == 1, f'got {len(fake.calls)}')

print('\n== partial text received -> the non-streaming fallback still runs ==')
fake = _FakeClient(_dies_mid_stream("partial"))
check('falls back and returns the blocking answer',
      _nim_chat_with(fake) == "non-streaming answer")
check('two requests were sent', len(fake.calls) == 2, f'got {len(fake.calls)}')
check('the fallback is not a stream', fake.calls[1].get("stream") is not True)

print('\n== a new session clears the tombstone its id inherited ==')
from backend_app.api.routes.interviews import (  # noqa: E402
    InterviewSessionCreate,
    _is_session_deleted,
    _mark_session_deleted,
    start_interview,
)


class _FakeDB:
    """Enough of a Session for start_interview: the answer stubs fail into its own
    try/except, which is the documented behaviour when stub creation cannot run."""

    def add(self, obj):
        self._obj = obj

    def commit(self):
        pass

    def refresh(self, obj):
        obj.id = 4242


_mark_session_deleted(4242)
check('tombstone is armed', _is_session_deleted(4242))
asyncio.run(start_interview(InterviewSessionCreate(job_role="X"), _FakeDB()))
check('the reused id is live again', not _is_session_deleted(4242))

failed = sum(1 for _, ok in results if not ok)
print(f'\n{len(results) - failed}/{len(results)} checks passed')
raise SystemExit(1 if failed else 0)
