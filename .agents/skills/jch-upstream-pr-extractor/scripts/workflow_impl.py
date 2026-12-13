"""Persist infrastructure attempt reservations and bounded CI observations."""

import argparse
import hashlib
import json
import math
import sys
import time
from pathlib import Path
from typing import cast

from jch_common.streams import configure_utf8_streams
from jch_common.workflow import (
    held_lock,
    record,
    save_record,
    strings,
    text_field,
)

ATTEMPT_LIMIT = 3
UNCHANGED_LIMIT = 10
WAIT_LIMIT = 3600
POLL_INTERVAL = 60


def _unique_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            msg = "Duplicate JSON fields in ledger."
            raise ValueError(msg)
        result[key] = value
    return result


def _check_states(value: object) -> dict[str, object]:
    checks = record(value)
    for name in checks:
        if not name:
            msg = "Check names must be nonempty."
            raise ValueError(msg)
        _ = text_field(checks, name)
    return checks


def _timestamp(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        msg = "Invalid polling timestamp."
        raise TypeError(msg)
    try:
        timestamp = float(value)
    except OverflowError as error:
        msg = "Invalid polling timestamp."
        raise ValueError(msg) from error
    if not math.isfinite(timestamp) or timestamp < 0:
        msg = "Invalid polling timestamp."
        raise ValueError(msg)
    return timestamp


def _validate_state(state: dict[str, object]) -> None:
    version = state.get("version")
    if not isinstance(version, int) or isinstance(version, bool) or version != 1:
        msg = "Unsupported ledger version."
        raise ValueError(msg)
    if set(state) - {"version", "attempts", "polls"}:
        msg = "Unknown ledger fields."
        raise ValueError(msg)
    seen_attempts: set[str] = set()
    for key, value in record(state.get("attempts")).items():
        attempts = strings(value)
        if (
            not key
            or not attempts
            or any(not attempt for attempt in attempts)
            or len(attempts) != len(set(attempts))
            or len(attempts) > ATTEMPT_LIMIT
        ):
            msg = "Invalid attempt history."
            raise ValueError(msg)
        if seen_attempts.intersection(attempts):
            msg = "Attempt IDs must be unique across the ledger."
            raise ValueError(msg)
        seen_attempts.update(attempts)
    for head, value in record(state.get("polls", {})).items():
        observation = record(value)
        if not head or set(observation) != {
            "start",
            "last",
            "signature",
            "unchanged",
        }:
            msg = "Invalid polling history."
            raise ValueError(msg)
        start = _timestamp(observation["start"])
        last = _timestamp(observation["last"])
        count = observation["unchanged"]
        if (
            start > last
            or isinstance(count, bool)
            or not isinstance(count, int)
            or count < 0
        ):
            msg = "Invalid polling history."
            raise ValueError(msg)
        signature = text_field(observation, "signature")
        _ = _check_states(
            cast("object", json.loads(signature, object_pairs_hook=_unique_object))
        )


def reserve(request: dict[str, object], state: dict[str, object]) -> dict[str, object]:
    checks = strings(request.get("checks"))
    if not checks or any(not check for check in checks):
        msg = "Expected nonempty failing check names."
        raise ValueError(msg)
    key_parts = [
        text_field(request, "tree_sha"),
        sorted(set(checks)),
        text_field(request, "error_fingerprint"),
    ]
    key = hashlib.sha256(json.dumps(key_parts).encode()).hexdigest()
    entries = record(state.setdefault("attempts", {}))
    attempts = strings(entries.get(key, []))
    attempt_id = text_field(request, "attempt_id")
    if any(attempt_id in strings(value) for value in entries.values()):
        msg = "Attempt already reserved; do not execute it again."
        raise ValueError(msg)
    if len(attempts) >= ATTEMPT_LIMIT:
        msg = "Infrastructure retrigger limit reached for this failure."
        raise ValueError(msg)
    attempts.append(attempt_id)
    entries[key] = attempts
    return {"status": "RESERVED", "key": key, "attempts": len(attempts)}


def observe(request: dict[str, object], state: dict[str, object]) -> dict[str, object]:
    now = time.time()
    head = text_field(request, "head_sha")
    observations = record(state.setdefault("polls", {}))
    old = record(observations.get(head, {}))
    last = old.get("last", 0)
    start = old.get("start", now)
    count = old.get("unchanged", 0)
    if not isinstance(last, (int, float)) or not isinstance(start, (int, float)):
        msg = "Invalid polling timestamps."
        raise TypeError(msg)
    if not isinstance(count, int) or isinstance(count, bool) or count < 0:
        msg = "Invalid unchanged count."
        raise ValueError(msg)
    if now - last < POLL_INTERVAL:
        msg = "Observation too early; wait at least 60 seconds between polls."
        raise ValueError(msg)
    signature = json.dumps(_check_states(request.get("checks")), sort_keys=True)
    count = count + 1 if old.get("signature") == signature else 0
    blocked = count >= UNCHANGED_LIMIT or now - start >= WAIT_LIMIT
    observations[head] = {
        "start": start,
        "last": now,
        "signature": signature,
        "unchanged": count,
    }
    return {
        "status": "BLOCKED" if blocked else "OBSERVED",
        "unchanged": count,
        "wait_seconds": now - start,
        "semantic_ci_verdict": "UNVERIFIED",
    }


def action(request: dict[str, object]) -> dict[str, object]:
    path = Path(text_field(request, "ledger")).resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    with held_lock(path.with_suffix(path.suffix + ".lock")):
        state: dict[str, object] = (
            record(
                cast(
                    "object",
                    json.loads(
                        path.read_text(encoding="utf-8"),
                        object_pairs_hook=_unique_object,
                    ),
                )
            )
            if path.exists()
            else {"version": 1, "attempts": {}}
        )
        _validate_state(state)
        operation = text_field(request, "action")
        if operation == "reserve":
            result = reserve(request, state)
        elif operation == "observe":
            result = observe(request, state)
        else:
            msg = "Expected reserve or observe."
            raise ValueError(msg)
        save_record(path, state)
    return result


def main() -> int:
    configure_utf8_streams(sys.stdin, errors="strict")
    configure_utf8_streams(sys.stdout, sys.stderr, errors="backslashreplace")
    try:
        result = action(record(cast("object", json.load(sys.stdin))))
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(json.dumps({"status": "BLOCKED", "error": str(error)}), flush=True)
        return 2
    print(json.dumps(result), flush=True)
    return 0


if __name__ == "__main__":
    _ = argparse.ArgumentParser(description=__doc__).parse_args()
    raise SystemExit(main())
