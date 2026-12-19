#!/usr/bin/env python3
"""KYP verdict verifier (kyp-verdict-0), written from spec/kyp-v0.md alone.

See README.md for how it was written and what changed after its first run.

Reads ONE JSON request on stdin, writes ONE JSON answer on stdout, exits 0.

  {"kind": "canonicalize", "input": <json>}
      -> {"canonical": "<RFC 8785 text>", "sha256": "<hex>"}
  {"kind": "verify", "verdict": <json>, "context": {...}}
      -> {"ok": true, "decision": "allow"|"hold", "destination": "<account>"}
      or {"ok": false, "code": "KYP_..."}
"""
import base64
import binascii
import hashlib
import json
import re
import sys
from datetime import datetime, timedelta, timezone

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

VERSION = "kyp-verdict-0"
SKEW_NS = 60 * 1_000_000_000
SHA_RE = re.compile(r"[0-9a-f]{64}")
ID_RE = re.compile(r"[A-Za-z0-9_-]{22,}")
VALUE_RE = re.compile(r"0|[1-9][0-9]*")
TIME_RE = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt]([0-9]{2}):([0-9]{2}):([0-9]{2})"
    r"(?:\.([0-9]+))?([Zz]|[+-][0-9]{2}:[0-9]{2})"
)
STRICT_TIME_RE = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z"
)
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)

BODY_REQUIRED = (
    "v", "id", "issuedAt", "expiresAt", "decision", "level", "checks",
    "evaluator", "payer", "payee", "amount", "rail", "policyHash",
)
BODY_OPTIONAL = ("offerHash", "mandateRef", "binding", "hold", "supersedes")


class CanonError(ValueError):
    """The value has no RFC 8785 form (non finite number, lone surrogate)."""


# RFC 8785 (JCS)

def _es_number(x: float) -> str:
    """ECMAScript Number::toString for a finite double."""
    if x != x or x in (float("inf"), float("-inf")):
        raise CanonError("non finite number")
    if x == 0:
        return "0"  # covers -0
    sign = "-" if x < 0 else ""
    mantissa, _, exp = repr(abs(x)).partition("e")  # shortest round trip digits
    int_part, _, frac_part = mantissa.partition(".")
    digits = int_part + frac_part
    n = len(int_part) + (int(exp) if exp else 0)  # value = 0.digits * 10^n
    stripped = digits.lstrip("0")
    n -= len(digits) - len(stripped)
    digits = stripped.rstrip("0")
    k = len(digits)
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * (-n) + digits
    e = n - 1
    head = digits[0] + ("." + digits[1:] if k > 1 else "")
    return f"{sign}{head}e{'+' if e >= 0 else '-'}{abs(e)}"


_ESCAPES = {
    0x08: "\\b", 0x09: "\\t", 0x0A: "\\n", 0x0C: "\\f", 0x0D: "\\r",
    0x22: '\\"', 0x5C: "\\\\",
}


def _es_string(s: str) -> str:
    out = ['"']
    for ch in s:
        cp = ord(ch)
        if cp in _ESCAPES:
            out.append(_ESCAPES[cp])
        elif cp < 0x20:
            out.append(f"\\u{cp:04x}")
        elif 0xD800 <= cp <= 0xDFFF:
            raise CanonError("lone surrogate")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def canonicalize(value) -> str:
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, int):
        # JSON numbers are IEEE doubles in JCS; beyond 2^53 go through a double.
        if abs(value) < 2**53:
            return str(value)
        try:
            return _es_number(float(value))
        except OverflowError as err:
            raise CanonError("number out of range") from err
    if isinstance(value, float):
        return _es_number(value)
    if isinstance(value, str):
        return _es_string(value)
    if isinstance(value, list):
        return "[" + ",".join(canonicalize(v) for v in value) + "]"
    if isinstance(value, dict):
        # Keys sort by UTF-16 code units.
        keys = sorted(value, key=lambda k: k.encode("utf-16-be", "surrogatepass"))
        return "{" + ",".join(
            _es_string(k) + ":" + canonicalize(value[k]) for k in keys
        ) + "}"
    raise CanonError("not a JSON value")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# Small helpers

def is_text(x) -> bool:
    return isinstance(x, str) and len(x) > 0


def is_int(x) -> bool:
    if isinstance(x, bool):
        return False
    return isinstance(x, int) or (isinstance(x, float) and x.is_integer())


def is_sha(x) -> bool:
    return isinstance(x, str) and SHA_RE.fullmatch(x) is not None


def has_only(obj, required, optional=()) -> bool:
    """obj is an object with every required key and no key outside both sets."""
    return (
        isinstance(obj, dict)
        and all(k in obj for k in required)
        and all(k in required or k in optional for k in obj)
    )


def parse_time_ns(text, strict: bool):
    """RFC 3339 -> integer nanoseconds since the epoch, or None."""
    if not isinstance(text, str):
        return None
    if strict and STRICT_TIME_RE.fullmatch(text) is None:
        return None
    m = TIME_RE.fullmatch(text)
    if m is None:
        return None
    y, mo, d, h, mi, s = (int(g) for g in m.groups()[:6])
    frac, zone = m.group(7) or "", m.group(8)
    try:
        moment = datetime(y, mo, d, h, mi, s, tzinfo=timezone.utc)
        if zone not in ("Z", "z"):
            hours, minutes = int(zone[1:3]), int(zone[4:6])
            if hours > 23 or minutes > 59:
                return None
            offset = timedelta(hours=hours, minutes=minutes)
            moment = moment - offset if zone[0] == "+" else moment + offset
    except (ValueError, OverflowError):
        return None
    seconds = (moment - EPOCH) // timedelta(seconds=1)
    return seconds * 1_000_000_000 + int((frac + "0" * 9)[:9])


def b64_strict(text):
    """Standard padded base64 -> bytes, or None."""
    if not isinstance(text, str):
        return None
    try:
        return base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError):
        return None


# Step 0: well formed (4.1 + schema) and self consistent (section 6)

def _check_ok(c) -> bool:
    return (
        has_only(c, ("type", "result"), ("code",))
        and is_text(c["type"])
        and c["result"] in ("pass", "flag", "fail")
        and is_text(c.get("code", "-"))
        and (c["result"] == "pass" or "code" in c)
    )


def _hold_ok(h) -> bool:
    return (
        has_only(h, ("route", "ref"), ("account",))
        and h["route"] in ("human", "escrow")
        and is_text(h["ref"])
        and is_text(h.get("account", "-"))
        and (h["route"] != "escrow" or "account" in h)
    )


def is_malformed(verdict) -> bool:
    if not has_only(verdict, ("body", "hash", "signature")):
        return True
    b = verdict["body"]
    if not has_only(b, BODY_REQUIRED, BODY_OPTIONAL):
        return True
    ev, payee, amount, rail = b["evaluator"], b["payee"], b["amount"], b["rail"]
    bind = b.get("binding")
    well_formed = (
        is_sha(verdict["hash"])
        and is_text(verdict["signature"])
        # `v` only has to be text here: an unknown version is step 2, not step 0.
        and is_text(b["v"])
        and isinstance(b["id"], str) and ID_RE.fullmatch(b["id"]) is not None
        and parse_time_ns(b["issuedAt"], True) is not None
        and parse_time_ns(b["expiresAt"], True) is not None
        and b["decision"] in ("allow", "hold", "block")
        and is_int(b["level"]) and b["level"] in (0, 1, 2)
        and isinstance(b["checks"], list) and len(b["checks"]) > 0
        and all(_check_ok(c) for c in b["checks"])
        and has_only(ev, ("id", "alg", "key"))
        and is_text(ev["id"]) and ev["alg"] == "ed25519" and is_text(ev["key"])
        and is_text(b["payer"])
        and has_only(payee, ("account",), ("domain",))
        and all(is_text(x) for x in payee.values())
        and has_only(amount, ("value", "asset", "decimals"))
        and isinstance(amount["value"], str)
        and VALUE_RE.fullmatch(amount["value"]) is not None
        and is_text(amount["asset"])
        and is_int(amount["decimals"]) and 0 <= amount["decimals"] <= 38
        and has_only(rail, ("protocol", "network"))
        and is_text(rail["protocol"]) and is_text(rail["network"])
        and is_sha(b["policyHash"])
        and is_sha(b.get("offerHash", "0" * 64))
        and is_sha(b.get("supersedes", "0" * 64))
        and is_text(b.get("mandateRef", "-"))
        and ("binding" not in b or (
            has_only(bind, ("type", "payloadHash"))
            and is_text(bind["type"]) and is_sha(bind["payloadHash"])
        ))
        and ("hold" not in b or _hold_ok(b["hold"]))
    )
    return not well_formed


def is_inconsistent(b) -> bool:
    types = [c["type"] for c in b["checks"]]
    if (b["decision"] == "hold") != ("hold" in b):
        return True
    if b["decision"] == "allow" and any(c["result"] == "fail" for c in b["checks"]):
        return True
    if "offerHash" in b and "offer.match" not in types:
        return True
    if b["level"] >= 1 and "payee.verify" not in types:
        return True
    if b["level"] >= 2 and "intent.match" not in types:
        return True
    return False


# Steps 3 and 5: trust, signature, presented payment

def is_trusted(key_text: str, trusted) -> bool:
    """The verdict's key is in the relying party's own list (never by id alone)."""
    if not isinstance(trusted, list):
        return False
    key_bytes = b64_strict(key_text)
    for entry in trusted:
        candidate = entry.get("key") if isinstance(entry, dict) else entry
        if not isinstance(candidate, str):
            continue
        if candidate == key_text:
            return True
        if key_bytes is not None and len(key_bytes) == 32 and b64_strict(candidate) == key_bytes:
            return True
    return False


def signature_ok(key_text: str, signature_text: str, digest_hex: str) -> bool:
    key, sig = b64_strict(key_text), b64_strict(signature_text)
    if key is None or sig is None or len(key) != 32:
        return False
    message = (VERSION + "\n" + digest_hex).encode("utf-8")
    try:
        Ed25519PublicKey.from_public_bytes(key).verify(sig, message)
        return True
    except (InvalidSignature, ValueError):
        return False


def _account(x):
    return x.get("account") if isinstance(x, dict) else x


def _first(obj, *names):
    for name in names:
        if name in obj:
            return obj[name]
    return None


def payment_matches(b, payment, destination: str) -> bool:
    if not isinstance(payment, dict):
        return False
    amount = payment.get("amount")
    if isinstance(amount, dict):
        value, asset, decimals = amount.get("value"), amount.get("asset"), amount.get("decimals")
    else:
        value, asset, decimals = amount, payment.get("asset"), payment.get("decimals")
    if isinstance(value, int) and not isinstance(value, bool):
        value = str(value)
    rail = payment.get("rail")
    if isinstance(rail, dict):
        protocol, network = rail.get("protocol"), rail.get("network")
    else:
        protocol, network = payment.get("protocol"), payment.get("network")
    return (
        _account(_first(payment, "payer", "from")) == b["payer"]
        and _account(_first(payment, "destination", "payee", "payTo", "to")) == destination
        and isinstance(value, str) and value == b["amount"]["value"]
        and asset == b["amount"]["asset"]
        and is_int(decimals) and decimals == b["amount"]["decimals"]
        and protocol == b["rail"]["protocol"]
        and network == b["rail"]["network"]
    )


# Section 6

def fail(code: str):
    return {"ok": False, "code": code}


def verify(verdict, context):
    if not isinstance(context, dict):
        context = {}
    # Step 0
    if is_malformed(verdict):
        return fail("KYP_MALFORMED")
    b = verdict["body"]
    types = [c["type"] for c in b["checks"]]
    if len(set(types)) != len(types):
        return fail("KYP_MALFORMED")
    if parse_time_ns(b["expiresAt"], True) <= parse_time_ns(b["issuedAt"], True):
        return fail("KYP_MALFORMED")
    if is_inconsistent(b):
        return fail("KYP_INCONSISTENT")
    # Step 1
    try:
        digest = sha256_hex(canonicalize(b).encode("utf-8"))
    except (CanonError, UnicodeEncodeError, RecursionError):
        return fail("KYP_MALFORMED")
    if digest != verdict["hash"]:
        return fail("KYP_HASH_MISMATCH")
    # Step 2
    if b["v"] != VERSION:
        return fail("KYP_UNSUPPORTED_VERSION")
    # Step 3
    if not is_trusted(b["evaluator"]["key"], context.get("trustedKeys")):
        return fail("KYP_UNTRUSTED_EVALUATOR")
    if not signature_ok(b["evaluator"]["key"], verdict["signature"], digest):
        return fail("KYP_BAD_SIGNATURE")
    # Step 4
    now = parse_time_ns(context.get("now"), False)
    if now is None:
        return fail("KYP_MALFORMED")  # no usable clock: fail closed (spec gap)
    if parse_time_ns(b["issuedAt"], True) > now + SKEW_NS:
        return fail("KYP_NOT_YET_VALID")
    if now >= parse_time_ns(b["expiresAt"], True) + SKEW_NS:
        return fail("KYP_EXPIRED")
    # Step 5: a block or a hold waiting for a human authorizes nothing,
    # whatever payment it is shown with.
    if b["decision"] == "block":
        return fail("KYP_BLOCKED")
    if b["decision"] == "hold" and b["hold"]["route"] != "escrow":
        return fail("KYP_HOLD_PENDING")
    # Step 6
    escrow = b["decision"] == "hold" and b["hold"]["route"] == "escrow"
    destination = b["hold"]["account"] if escrow else b["payee"]["account"]
    if not payment_matches(b, context.get("payment"), destination):
        return fail("KYP_PAYMENT_MISMATCH")
    # Step 7
    offer = context.get("offer")
    if offer is not None:
        try:
            raw = offer if isinstance(offer, str) else canonicalize(offer)
            offer_digest = sha256_hex(raw.encode("utf-8"))
        except (CanonError, UnicodeEncodeError, RecursionError):
            offer_digest = None
        if b.get("offerHash") is None or offer_digest != b["offerHash"]:
            return fail("KYP_OFFER_MISMATCH")
    # Step 8
    min_level = context.get("minLevel", 0)
    if not is_int(min_level) or b["level"] < min_level:
        return fail("KYP_LEVEL_TOO_LOW")
    # Step 9
    settled = context.get("settledIds")
    if isinstance(settled, list) and b["id"] in settled:
        return fail("KYP_REPLAYED")
    return {"ok": True, "decision": b["decision"], "destination": destination}


# Command

def _reject_constant(name):
    raise ValueError("not JSON: " + name)


def handle(raw: bytes):
    try:
        request = json.loads(raw.decode("utf-8"), parse_constant=_reject_constant)
    except (ValueError, RecursionError):
        return fail("KYP_MALFORMED")
    if not isinstance(request, dict):
        return fail("KYP_MALFORMED")
    try:
        if request.get("kind") == "canonicalize":
            text = canonicalize(request.get("input"))
            return {"canonical": text, "sha256": sha256_hex(text.encode("utf-8"))}
        if request.get("kind") == "verify":
            return verify(request.get("verdict"), request.get("context"))
    except Exception:  # noqa: BLE001 - never a traceback, always a code
        pass
    return fail("KYP_MALFORMED")


def main() -> int:
    answer = handle(sys.stdin.buffer.read())
    sys.stdout.buffer.write(json.dumps(answer).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
