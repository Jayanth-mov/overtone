"""In-process event hub for Server-Sent Events (spec §5 ``GET /events``).

Producers (the job worker thread, API handlers) call :meth:`EventHub.publish` from any
thread.  Each SSE connection owns a :class:`Subscription` whose asyncio queue lives on the
server's event loop; events are handed over with ``call_soon_threadsafe``.  A subscriber
that falls too far behind is disconnected (the browser's EventSource reconnects and the
frontend resyncs), so one stuck tab can never grow memory without bound.
"""

from __future__ import annotations

import asyncio
import json
import logging
import threading
from typing import Any

from pydantic import BaseModel

log = logging.getLogger("overtone.events")

_CLOSE = object()


class Subscription:
    def __init__(self, hub: EventHub, loop: asyncio.AbstractEventLoop, max_queue: int) -> None:
        self._hub = hub
        self._loop = loop
        self._queue: asyncio.Queue[object] = asyncio.Queue()
        self._max_queue = max_queue
        self.closed = False

    def _deliver(self, data: object) -> None:  # runs on the subscriber's loop
        if self.closed:
            return
        if data is not _CLOSE and self._queue.qsize() >= self._max_queue:
            log.warning("SSE subscriber fell behind (%d queued events); disconnecting it", self._queue.qsize())
            data = _CLOSE
        if data is _CLOSE:
            self.closed = True
        self._queue.put_nowait(data)

    def push(self, data: object) -> bool:
        try:
            self._loop.call_soon_threadsafe(self._deliver, data)
            return True
        except RuntimeError:  # loop closed
            self.closed = True
            return False

    async def get(self, timeout: float) -> str | None:
        """Next serialized event; ``None`` on timeout.  Raises ``EOFError`` once closed."""
        try:
            item = await asyncio.wait_for(self._queue.get(), timeout)
        except TimeoutError:
            return None
        if item is _CLOSE:
            raise EOFError
        return item  # type: ignore[return-value]

    def close(self) -> None:
        self._hub.unsubscribe(self)
        self.closed = True


class EventHub:
    def __init__(self, max_queue: int = 2000) -> None:
        self._subs: set[Subscription] = set()
        self._lock = threading.Lock()
        self._max_queue = max_queue
        self.published = 0

    def subscribe(self) -> Subscription:
        """Create a subscription bound to the running event loop (call from async code)."""
        sub = Subscription(self, asyncio.get_running_loop(), self._max_queue)
        with self._lock:
            self._subs.add(sub)
        return sub

    def unsubscribe(self, sub: Subscription) -> None:
        with self._lock:
            self._subs.discard(sub)

    @property
    def subscriber_count(self) -> int:
        with self._lock:
            return len(self._subs)

    def publish(self, event: BaseModel | dict[str, Any]) -> None:
        """Serialize once and fan out to every subscriber.  Safe from any thread."""
        if isinstance(event, BaseModel):
            data = event.model_dump_json()
        else:
            data = json.dumps(event, separators=(",", ":"), allow_nan=False)
        with self._lock:
            subs = list(self._subs)
            self.published += 1
        for sub in subs:
            if not sub.push(data):
                self.unsubscribe(sub)

    def close_all(self) -> None:
        """Ask every open stream to finish (server shutdown)."""
        with self._lock:
            subs = list(self._subs)
            self._subs.clear()
        for sub in subs:
            sub.push(_CLOSE)
