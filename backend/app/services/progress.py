"""In-process progress hub for the analysis pipeline (SRS CI-2, FR-16).

The pipeline runs as an asyncio background task in the same process as the API, so a
simple in-memory pub/sub is sufficient to stream Server-Sent Events to the frontend.

Each Answer's pipeline emits named events (``*_started`` / ``*_complete`` /
``pipeline_complete`` / ``pipeline_error``). A subscriber that connects *after* the
pipeline has finished still receives the terminal event, so the frontend never hangs
waiting on an already-complete job.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator

# --- Event names (CI-2) ---
EV_PIPELINE_STARTED = "pipeline_started"
EV_VISION_STARTED = "vision_started"
EV_VISION_COMPLETE = "vision_complete"
EV_TRANSCRIPTION_STARTED = "transcription_started"
EV_TRANSCRIPTION_COMPLETE = "transcription_complete"
EV_CONTENT_STARTED = "content_started"
EV_CONTENT_COMPLETE = "content_complete"
EV_PIPELINE_COMPLETE = "pipeline_complete"
EV_PIPELINE_ERROR = "pipeline_error"

TERMINAL_EVENTS = {EV_PIPELINE_COMPLETE, EV_PIPELINE_ERROR}

ProgressEvent = dict[str, object]  # {"event": str, "data": dict}


class ProgressHub:
    """Fan-out of pipeline progress events keyed by answer id."""

    def __init__(self) -> None:
        self._subscribers: dict[int, set[asyncio.Queue[ProgressEvent]]] = {}
        self._terminal: dict[int, ProgressEvent] = {}

    def publish(self, answer_id: int, event: str, data: dict | None = None) -> None:
        """Emit an event to all current subscribers of ``answer_id``."""
        message: ProgressEvent = {"event": event, "data": data or {}}
        if event in TERMINAL_EVENTS:
            self._terminal[answer_id] = message
        for queue in self._subscribers.get(answer_id, set()):
            queue.put_nowait(message)

    async def subscribe(self, answer_id: int) -> AsyncIterator[ProgressEvent]:
        """Yield events for ``answer_id`` until a terminal event is seen."""
        # Already finished before the client connected: deliver the terminal event.
        terminal = self._terminal.get(answer_id)
        if terminal is not None:
            yield terminal
            return

        queue: asyncio.Queue[ProgressEvent] = asyncio.Queue()
        self._subscribers.setdefault(answer_id, set()).add(queue)
        try:
            while True:
                message = await queue.get()
                yield message
                if message["event"] in TERMINAL_EVENTS:
                    return
        finally:
            subscribers = self._subscribers.get(answer_id)
            if subscribers is not None:
                subscribers.discard(queue)
                if not subscribers:
                    self._subscribers.pop(answer_id, None)

    def clear(self, answer_id: int) -> None:
        """Drop retained terminal state for an answer (e.g. after deletion)."""
        self._terminal.pop(answer_id, None)


# Process-wide singleton.
hub = ProgressHub()
