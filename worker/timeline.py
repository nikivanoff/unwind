"""Map positions in a stored audio part to the pendant's wall clock.

The pendant only stores audio while it hears speech, so one decoded part can
join recordings made minutes or hours apart. Each flash page carries the
pendant's clock (FlashPage field 1, Unix epoch milliseconds, set by the
SetCurrentTime command). A part's timeline is a short list of anchors
``[offset_seconds, epoch_ms]``: between two anchors, audio and wall time
advance together; a new anchor marks a jump in wall time.

This is descriptive metadata for the library and conversation view. It is not
custody proof and never feeds sync, dedup or release decisions.
"""

import math

MIN_EPOCH_MS = 1_500_000_000_000  # 2017-07-14: older values mean the clock was never set.
MAX_EPOCH_MS = 4_102_444_800_000  # 2100-01-01
MAX_ANCHORS = 512
JUMP_MS = 2000  # Wall-clock drift tolerated before a new anchor is recorded.


def valid_epoch_ms(value):
    return type(value) is int and MIN_EPOCH_MS <= value <= MAX_EPOCH_MS


class PartTimeline:
    def __init__(self):
        self.anchors = []
        self.truncated = False
        self.unclocked_pages = 0

    def note(self, offset_s, at_ms):
        """Record that the page decoded from ``offset_s`` was recorded at ``at_ms``."""
        if not valid_epoch_ms(at_ms) or not math.isfinite(offset_s) or offset_s < 0:
            self.unclocked_pages += 1
            return
        if self.anchors:
            last_offset, last_at = self.anchors[-1]
            if offset_s < last_offset:
                return  # Offsets only move forward; never record a reordered anchor.
            expected = last_at + (offset_s - last_offset) * 1000
            if abs(at_ms - expected) <= JUMP_MS:
                return
        if len(self.anchors) >= MAX_ANCHORS:
            self.truncated = True
            return
        self.anchors.append([round(offset_s, 3), at_ms])

    def metadata(self, duration_s):
        """Always ``{}`` or fields that pass ``valid_metadata``.

        The pendant clock can jump backwards inside one part, so the last
        anchor need not hold the latest wall time: ``recordedEnd`` is the
        latest end of any anchored stretch, never earlier than the start.
        """
        if not self.anchors:
            return {}
        if not math.isfinite(duration_s):
            duration_s = self.anchors[-1][0]
        ends = []
        for i, (offset, at) in enumerate(self.anchors):
            until = self.anchors[i + 1][0] if i + 1 < len(self.anchors) else max(offset, duration_s)
            ends.append(at + int(round(max(0.0, until - offset) * 1000)))
        result = {'recordedStart': self.anchors[0][1], 'recordedEnd': min(MAX_EPOCH_MS, max(ends)),
                  'timeline': [list(anchor) for anchor in self.anchors]}
        return result if valid_metadata(result) else {}


def valid_metadata(entry):
    """True when optional timeline fields are absent or well formed."""
    keys = ('recordedStart', 'recordedEnd', 'timeline')
    present = [key in entry for key in keys]
    if not any(present):
        return True
    if not all(present):
        return False
    start, end, anchors = entry['recordedStart'], entry['recordedEnd'], entry['timeline']
    if not valid_epoch_ms(start) or not valid_epoch_ms(end) or end < start:
        return False
    if not isinstance(anchors, list) or not 1 <= len(anchors) <= MAX_ANCHORS:
        return False
    previous = -1.0
    for anchor in anchors:
        if not isinstance(anchor, list) or len(anchor) != 2:
            return False
        offset, at = anchor
        if type(offset) not in (int, float) or not math.isfinite(offset) or offset < previous or not valid_epoch_ms(at):
            return False
        previous = offset
    return anchors[0][1] == start
