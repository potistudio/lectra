"""Keeps cloud requests under a provider's requests-per-minute limit."""

from __future__ import annotations

import math
import time
from collections.abc import Callable, Iterable

# A little over a minute: the provider's clock and ours do not match exactly.
WINDOW_S = 61.0


class RateLimiter:
    """Waits before a request that would exceed ``per_minute`` (``None``: never waits).

    ``recent`` holds the send times (epoch seconds) of earlier requests and ``on_sent`` receives
    each new one, so the caller can remember them when this process is restarted.
    """

    def __init__(
        self,
        per_minute: int | None = None,
        recent: Iterable[float] = (),
        on_sent: Callable[[float], None] | None = None,
        on_wait: Callable[[int], None] | None = None,
        clock: Callable[[], float] = time.time,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.per_minute = per_minute
        self._sent = sorted(recent)
        self._on_sent = on_sent
        self._on_wait = on_wait
        self._clock = clock
        self._sleep = sleep

    def acquire(self) -> None:
        """Wait until a request may be sent, then count it."""
        if self.per_minute:
            now = self._clock()
            # Ignore times from the future (the system clock was changed).
            self._sent = [t for t in self._sent if 0 <= now - t < WINDOW_S]
            if len(self._sent) >= self.per_minute:
                self._wait_until(self._sent[-self.per_minute] + WINDOW_S)
        now = self._clock()
        self._sent.append(now)
        if self._on_sent:
            self._on_sent(now)

    def wait_full_window(self) -> None:
        """The provider refused a request although we counted fewer: others use the same key."""
        self._wait_until(self._clock() + WINDOW_S)

    def _wait_until(self, deadline: float) -> None:
        # The bound keeps a clock change from turning into an endless wait.
        for _ in range(math.ceil(WINDOW_S) + 1):
            rest = deadline - self._clock()
            if rest <= 0:
                return
            if self._on_wait:
                self._on_wait(math.ceil(rest))
            self._sleep(min(rest, 1.0))
