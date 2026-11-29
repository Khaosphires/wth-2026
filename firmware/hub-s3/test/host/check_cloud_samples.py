"""Re-checks every cloud batch body the host tests wrote, with python3's own json and base64.

Contract (POST /api/ingest): {"v":1,"device":"hub-1","boot":<8 x A-Za-z0-9>,"seq":<uint32>,
"lines":[1..40 objects]}, at most one scan line {"t":"scan","ms":..,"d64":<1920 chars>} which
decodes to 1440 bytes, no plain "mm" scan lines, body at most 65536 bytes.
"""
import base64
import json
import re
import sys


def main(path):
    bodies = open(path, encoding="utf-8").read().splitlines()
    assert bodies, "no cloud samples written"
    for raw in bodies:
        assert len(raw.encode()) <= 65536, "body over 64 KiB"
        b = json.loads(raw)
        assert list(b.keys()) == ["v", "device", "boot", "seq", "lines"], b.keys()
        assert b["v"] == 1 and b["device"] == "hub-1"
        assert re.fullmatch(r"[A-Za-z0-9]{8}", b["boot"]), b["boot"]
        assert isinstance(b["seq"], int) and 0 <= b["seq"] <= 0xFFFFFFFF
        lines = b["lines"]
        assert 1 <= len(lines) <= 40, len(lines)
        scans = [x for x in lines if x.get("t") == "scan"]
        assert len(scans) <= 1
        for x in lines:
            assert isinstance(x, dict) and "mm" not in x
        if scans:
            assert lines[-1] is scans[0], "scan line must be last"
            assert len(scans[0]["d64"]) == 1920
            assert len(base64.b64decode(scans[0]["d64"], validate=True)) == 1440
    print("cloud json check: %d batch bodies parsed by python3 json" % len(bodies))


if __name__ == "__main__":
    main(sys.argv[1])
