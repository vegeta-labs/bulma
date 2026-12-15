#!/usr/bin/env python3
"""Independent oracle for money rules. See SCHEMA.md.

Written from docs/01_PRD.md, docs/04_TEST_PLAN.md, SCHEMA.md and (D5) the Goten
hand-off format text and vectors in fixtures/goten/ only.
Exact arithmetic: integers and fractions.Fraction, no floating point.

Usage: python3 scripts/oracle/oracle.py < cases.json > results.json
"""

import copy
import hashlib
import json
import re
import sys
from fractions import Fraction

BPS_DENOMINATOR = 10000
_INTEGER_STRING = re.compile(r"-?[0-9]+")


class BadInput(ValueError):
    """The input breaks SCHEMA.md. A driver bug, never a business result."""


def round_half_up(value):
    """半数进位 of a non-negative exact value: an exact half goes up."""
    value = Fraction(value)
    if value < 0:
        raise BadInput(f"round_half_up expects a non-negative value, got {value}")
    return (2 * value.numerator + value.denominator) // (2 * value.denominator)


def platform_fee(rate_bps, min_minor, max_minor, surcharge_threshold_minor, surcharge_bps, base_minor):
    """C-FEE-2.

    fee = round(min(max_fee, max(min_fee, B * rate)))
        + round(max(0, B - threshold) * surcharge_rate)

    The two parts round separately. The surcharge sits outside the cap.
    """
    capped = min(Fraction(max_minor), max(Fraction(min_minor), Fraction(base_minor * rate_bps, BPS_DENOMINATOR)))
    surcharge = Fraction(max(0, base_minor - surcharge_threshold_minor) * surcharge_bps, BPS_DENOMINATOR)
    return round_half_up(capped) + round_half_up(surcharge)


def validate_fee_config(rate_bps, min_minor, max_minor, surcharge_threshold_minor, surcharge_bps):
    """R-OP-07 plus the SCHEMA.md bounds. Zero is allowed everywhere."""
    if not (0 <= rate_bps <= BPS_DENOMINATOR and 0 <= surcharge_bps <= BPS_DENOMINATOR):
        return False
    if min_minor < 0 or max_minor < 0 or surcharge_threshold_minor < 0:
        return False
    return min_minor <= max_minor


# --- D3: link fees, commitments and estimates (PRD §5.4 C-FEE-1, C-FEE-3; R-CMT-02; R-LNK-02)

COMMITMENT_LIMIT_MINOR = 100_000_000_000  # £1,000,000,000 (R-CMT-02)
LINK_PERCENT_MAX_BPS = 5000  # R-LNK-02: at most 50%


def ceil_fraction(value):
    value = Fraction(value)
    return -((-value.numerator) // value.denominator)


def floor_fraction(value):
    value = Fraction(value)
    return value.numerator // value.denominator


def due(commitment_minor, fee):
    """C-FEE-1. Returns (D, T, fee shown, rounding) with D = T + fee + rounding.

    fee is ("none",), ("percent", bps, mode) or ("fixed", minor, mode).
    The pure function accepts any percent below 100% so the PRD's out-of-limit
    example (99.99%) can be checked; the JSON path enforces R-LNK-02.
    """
    c = commitment_minor
    kind = fee[0]
    if kind == "none":
        return c, c, 0, 0
    if kind == "fixed":
        amount, mode = fee[1], fee[2]
        if mode == "on_top":
            return c + amount, c, amount, 0
        # Deducted: T = C - F; when C <= F, SCHEMA.md says T is 0 and the fee is C.
        if c <= amount:
            return c, 0, c, 0
        return c, c - amount, amount, 0
    if kind == "percent":
        bps, mode = fee[1], fee[2]
        f = Fraction(bps, BPS_DENOMINATOR)
        if not (0 < f < 1):
            raise BadInput(f"percent fee must be above 0 and below 100%, got {bps} bps")
        if mode == "on_top":
            d = ceil_fraction(c * (1 + f))
            shown = round_half_up(c * f)
            return d, c, shown, d - c - shown
        t = floor_fraction(c * (1 - f))
        shown = round_half_up(t * f / (1 - f))
        return c, t, shown, c - t - shown
    raise BadInput(f"unknown fee kind {kind!r}")


def commitment_ok(commitment_minor, fee, minimum_minor):
    """R-CMT-02 with the SCHEMA.md list."""
    c = commitment_minor
    if c < 1 or c < minimum_minor or c > COMMITMENT_LIMIT_MINOR:
        return False
    d, t, _, _ = due(c, fee)
    return d <= COMMITMENT_LIMIT_MINOR and t >= 1


def expected_investment(config, payer, allocation_minor, invest_minor, total_invest_minor, stage):
    """C-FEE-3 预计投资额. Returns (S', T - S' floored at 0)."""
    t = invest_minor
    if payer != "investors":
        return 0, t
    if stage == "live":
        estimate = platform_fee(base_minor=allocation_minor, **config)
        share = round_half_up(Fraction(estimate * t, max(allocation_minor, total_invest_minor)))
    elif stage == "closing":
        estimate = platform_fee(base_minor=min(allocation_minor, total_invest_minor), **config)
        share = round_half_up(Fraction(estimate * t, total_invest_minor))
    else:
        raise BadInput(f"unknown stage {stage!r}")
    return share, max(0, t - share)


def _unrounded_fee(config, base):
    """C-FEE-2 before either rounding, at an exact (possibly fractional) base."""
    rate = Fraction(config["rate_bps"], BPS_DENOMINATOR)
    surcharge = Fraction(config["surcharge_bps"], BPS_DENOMINATOR)
    capped = min(Fraction(config["max_minor"]), max(Fraction(config["min_minor"]), base * rate))
    return capped + max(Fraction(0), base - config["surcharge_threshold_minor"]) * surcharge


def least_investment(config, payer, allocation_minor, min_raise_minor, invest_minor):
    """C-FEE-3 最少可能投入 (R-CMT-05.1). Returns T - S bound, or None when no number is shown."""
    if payer != "investors":
        return None
    t = invest_minor
    low = t if min_raise_minor is None else max(t, min_raise_minor)
    high = max(low, allocation_minor)
    points = {Fraction(low), Fraction(high), Fraction(config["surcharge_threshold_minor"])}
    if config["rate_bps"] > 0:
        rate = Fraction(config["rate_bps"], BPS_DENOMINATOR)
        points.add(config["min_minor"] / rate)
        points.add(config["max_minor"] / rate)
    # fee(B) is affine between these points, so fee(B) * T / B is monotonic on each piece.
    worst = max(_unrounded_fee(config, b) * t / b for b in points if low <= b <= high)
    bound = ceil_fraction(worst) + 1
    if bound >= t:
        return None
    return t - bound


# --- D4: dashboard money (PRD §5.4 C-FEE-4; R-ALO-02; R-KYC-02.1; R-OPS-04; R-OPS-05)


def lead_fee(effective_minor, fee):
    """C-FEE-4 发起人费 f(E) for one person, one link fee, no scale-back.

    PRD C-FEE-4: "固定费 E ≤ F 时为 0，否则 F；百分比按 E 算", whatever the mode.
    Reading of "百分比按 E 算" (the PRD quotes no more of Goten C-ALL-1/4/6): E is
    treated as the money paid, as C-FEE-1 treats it, so f(E) is the fee C-FEE-1
    would show for that payment. On top: T = floor(E / (1 + f)), fee = half-up(T * f)
    (at E = D this gives back C and C-FEE-1's fee). Deducted: T = floor(E * (1 - f)),
    fee = half-up(T * f / (1 - f)). The rounding difference stays in the gross,
    as the PRD's "含取整差" says.
    """
    e = effective_minor
    kind = fee[0]
    if kind == "none" or e <= 0:
        return 0
    if kind == "fixed":
        return 0 if e <= fee[1] else fee[1]
    if kind == "percent":
        f = Fraction(fee[1], BPS_DENOMINATOR)
        if fee[2] == "on_top":
            return round_half_up(floor_fraction(e / (1 + f)) * f)
        return round_half_up(floor_fraction(e * (1 - f)) * f / (1 - f))
    raise BadInput(f"unknown fee kind {kind!r}")


def scale_back(allocation_minor, invest):
    """R-ALO-02 / C-ALL-3 preview. invest is a list of T in joining order.

    Returns None when Σ T ≤ allocation, else (over, shares): the allocation split
    in proportion to T by largest remainder, equal remainders by joining order.
    """
    total = sum(invest)
    if total <= allocation_minor:
        return None
    exact = [Fraction(allocation_minor * t, total) for t in invest]
    shares = [floor_fraction(x) for x in exact]
    left = allocation_minor - sum(shares)
    order = sorted(range(len(invest)), key=lambda i: (-(exact[i] - shares[i]), i))
    for i in order[:left]:
        shares[i] += 1
    return total - allocation_minor, shares


OUTCOMES = ("active", "removed", "withdrawn", "deal_cancelled", "rejected_kyc", "excluded_at_close")


def _blank(text):
    return text is None or (isinstance(text, str) and text.strip() == "")


class _Money:
    """One participation's money under C-FEE-4. Everything is derived from receipts and refunds."""

    def __init__(self, outcome, due_minor, allocated_cash, settled):
        self.outcome = outcome
        self.d = due_minor
        self.allocated = allocated_cash
        self.settled = settled  # SCHEMA: true only with allocated cash given (deal settled or closed)
        self.receipts = {}  # id -> dict(amount left, reversed, released, place)
        self.refunds = {}  # id -> dict(approved, state, actual, occupation, place)
        self.places = 0

    def n(self):
        received = sum(r["left"] for r in self.receipts.values() if not r["reversed"])
        out = 0
        for f in self.refunds.values():
            if f["state"] == "recorded":
                out += f["actual"]
            elif f["state"] in ("approved", "sent"):
                out += f["approved"]
        return received - out

    def e(self):
        if self.outcome != "active":
            return 0
        return max(0, min(self.n(), self.d))

    def released(self):
        return sum(r["released"] for r in self.receipts.values() if not r["reversed"])

    def occupied(self):
        return sum(f["occupation"] for f in self.refunds.values() if f["state"] != "cancelled")

    def r(self):
        return self.released() - self.occupied()

    def h(self):
        if self.outcome != "rejected_kyc":
            return 0
        return max(0, self.n() - self.e() - self.r())

    def used(self):
        # SCHEMA.md: with allocated cash given, it takes the place of E.
        return self.e() if self.allocated is None else self.allocated

    def refund_due(self):
        n = self.n()
        if n < 0:
            return None
        return max(0, n - self.used() - self.h())

    def restore_invariants(self):
        excess = self.occupied() - self.released()
        if excess > 0:
            # Approved not sent, then sent, then recorded; latest first within each.
            # "Latest" is read as the refund created last (approved, or recorded with no approval).
            rank = {"approved": 0, "sent": 1, "recorded": 2}
            live = [f for f in self.refunds.values() if f["state"] in rank]
            for f in sorted(live, key=lambda f: (rank[f["state"]], -f["place"])):
                cut = min(excess, f["occupation"])
                f["occupation"] -= cut
                excess -= cut
                if excess == 0:
                    break
        excess = self.r() - max(self.n(), 0)
        if excess > 0:
            live = [r for r in self.receipts.values() if not r["reversed"]]
            for r in sorted(live, key=lambda r: -r["place"]):
                cut = min(excess, r["released"])
                r["released"] -= cut
                excess -= cut
                if excess == 0:
                    break

    def _new_refund(self, refund_id, approved, state, actual, occupation):
        if refund_id in self.refunds:
            raise BadInput(f"refund id {refund_id!r} used twice (SCHEMA: ids are unique within their kind)")
        self.refunds[refund_id] = {"approved": approved, "state": state, "actual": actual, "occupation": occupation, "place": self.places}
        self.places += 1

    def apply(self, event):
        """Returns True when accepted. A refused event changes nothing."""
        kind = _field(event, "kind")
        if kind == "receive":
            receipt_id = _id(_field(event, "id"))
            amount = _amount(_field(event, "amount_minor"), "amount_minor")
            if amount < 1 or receipt_id in self.receipts:
                return False
            self.receipts[receipt_id] = {"left": amount, "reversed": False, "released": 0, "place": self.places}
            self.places += 1
            return True
        if kind in ("reverse", "restore"):
            receipt = self.receipts.get(_id(_field(event, "receipt")))
            if receipt is None or receipt["reversed"] != (kind == "restore"):
                return False
            receipt["reversed"] = kind == "reverse"
            receipt["released"] = 0  # reversed: the release goes with it; restored: new money, no release
            return True
        if kind == "move_out":
            receipt = self.receipts.get(_id(_field(event, "receipt")))
            amount = _amount(_field(event, "amount_minor"), "amount_minor")
            n = self.n()
            if receipt is None or receipt["reversed"] or not (1 <= amount <= receipt["left"]) or n < 0:
                return False
            if amount > n - (0 if self.allocated is None else self.allocated) - self.h():
                return False
            if self.outcome == "rejected_kyc" and amount > receipt["released"]:
                return False
            receipt["released"] -= min(receipt["released"], amount)
            receipt["left"] -= amount
            return True
        if kind == "release":
            receipt = self.receipts.get(_id(_field(event, "receipt")))
            amount = _amount(_field(event, "amount_minor"), "amount_minor")
            basis = _field(event, "basis")
            if self.outcome != "rejected_kyc" or _blank(basis) or receipt is None or receipt["reversed"]:
                return False
            if not (1 <= amount <= receipt["left"] - receipt["released"]) or amount > self.h():
                return False
            receipt["released"] += amount
            return True
        if kind == "approve_refund":
            refund_id = _id(_field(event, "id"))
            amount = _amount(_field(event, "amount_minor"), "amount_minor")
            if refund_id in self.refunds:
                raise BadInput(f"refund id {refund_id!r} used twice (SCHEMA: ids are unique within their kind)")
            if self.n() < 0 or any(f["state"] in ("approved", "sent") for f in self.refunds.values()):
                return False
            if not (1 <= amount <= self.refund_due()):
                return False
            # C-FEE-4, SCHEMA: before settled, the scale-back part (E - allocated) is not approved yet.
            if not self.settled and amount > max(0, self.n() - self.e() - self.h()):
                return False
            self._new_refund(refund_id, amount, "approved", None, max(0, min(self.r(), amount)))
            return True
        if kind == "send_refund":
            refund = self.refunds.get(_id(_field(event, "refund")))
            if refund is None or refund["state"] != "approved":
                return False
            refund["state"] = "sent"
            return True
        if kind == "cancel_refund":
            refund = self.refunds.get(_id(_field(event, "refund")))
            evidence = _field(event, "recall_evidence")
            if refund is None:
                return False
            if not (refund["state"] == "approved" or (refund["state"] == "sent" and not _blank(evidence))):
                return False
            refund["state"] = "cancelled"
            refund["occupation"] = 0
            return True
        if kind == "record_refund":
            named = _field(event, "refund")
            actual = _amount(_field(event, "actual_minor"), "actual_minor")
            if named is None:
                refund_id = _id(_field(event, "id"))
                if refund_id in self.refunds:
                    raise BadInput(f"refund id {refund_id!r} used twice (SCHEMA: ids are unique within their kind)")
                if actual < 1:
                    return False
                self._new_refund(refund_id, None, "recorded", actual, max(0, min(self.r(), actual)))
                return True
            refund = self.refunds.get(_id(named))
            if actual < 1 or refund is None or refund["state"] not in ("approved", "sent"):
                return False
            r_before = self.r()
            if actual < refund["approved"]:
                refund["occupation"] = min(refund["occupation"], actual)
            elif actual > refund["approved"]:
                refund["occupation"] += max(0, min(r_before, actual - refund["approved"]))
            refund["state"] = "recorded"
            refund["actual"] = actual
            return True
        raise BadInput(f"unknown event kind {kind!r}")

    def step(self, accepted):
        n = self.n()
        due = self.refund_due()
        return {
            "accepted": accepted,
            "on_hand_minor": str(n),
            "usable_minor": str(self.r()),  # SCHEMA: R, not E
            "hold_minor": str(self.h()),
            "refund_due_minor": None if due is None else str(due),
            "needs_check": n < 0,
        }


def money_sequence(outcome, due_minor, allocated_cash, settled, events):
    if outcome not in OUTCOMES:
        raise BadInput(f"unknown outcome {outcome!r}")
    if settled and allocated_cash is None:
        raise BadInput("settled is true only with allocated cash given")
    money = _Money(outcome, due_minor, allocated_cash, settled)
    steps = []
    for event in events:
        before = copy.deepcopy((money.receipts, money.refunds, money.places))
        accepted = money.apply(event)
        if accepted:
            money.restore_invariants()
        else:
            money.receipts, money.refunds, money.places = before
        steps.append(money.step(accepted))
    return steps


_ASCII_ALNUM = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")
REFERENCE_MAX_PARTS = 3


def _ascii_upper(text):
    """C-REC-1: only a-z become A-Z. No other case or accent change (str.upper would fold ß, é, ...)."""
    return "".join(chr(ord(c) - 32) if "a" <= c <= "z" else c for c in text)


def _is_separator(char):
    """C-REC-1: separators are ASCII characters other than A-Z, a-z, 0-9. Every non-ASCII character belongs to a part."""
    return ord(char) < 128 and char not in _ASCII_ALNUM


def normalise_reference(text):
    """C-REC-1: upper-case a-z and drop the separators."""
    return _ascii_upper("".join(c for c in text if not _is_separator(c)))


def memo_parts(text):
    """C-REC-2: the memo split at separators into non-empty parts, each upper-cased as C-REC-1."""
    parts, current = [], []
    for char in text:
        if _is_separator(char):
            if current:
                parts.append("".join(current))
            current = []
        else:
            current.append(char)
    if current:
        parts.append("".join(current))
    return [_ascii_upper(part) for part in parts]


def reference_matches(reference, memo):
    """C-REC-2: some 1 to 3 neighbouring parts of the memo, joined, equal the normalised reference."""
    target = normalise_reference(reference)
    if target == "":
        return False
    parts = memo_parts(memo)
    for start in range(len(parts)):
        for width in range(1, REFERENCE_MAX_PARTS + 1):
            if start + width > len(parts):
                break
            if "".join(parts[start : start + width]) == target:
                return True
    return False


def statement_match(account_currency, row_currency, memo, holders):
    """R-OPS-07 with C-REC-1 and C-REC-2. holders: (participation, reference, currency)."""
    if row_currency is not None and _ascii_upper(row_currency) != account_currency:
        return {"kind": "unallocated", "reason": "currency_column", "participation": None}
    found = [h for h in holders if reference_matches(h[1], memo)]
    if not found:
        return {"kind": "unallocated", "reason": "no_match", "participation": None}
    if len(found) > 1:
        return {"kind": "unallocated", "reason": "several", "participation": None}
    participation, _, currency = found[0]
    if currency != account_currency:
        return {"kind": "unallocated", "reason": "deal_currency", "participation": None}
    return {"kind": "match", "participation": participation}


# --- D5: closing and the allocation hand-off (PRD §5.4 C-FEE-1..3, §5.7; Goten C-ALL-4, 5, 6, 9b; format allocation-handoff-v1)

MICRO = 1_000_000
CURRENCIES = ("GBP", "EUR", "USD")
INSTRUMENTS = ("equity", "convertible", "fund_units")
SCHEMES = {"none": "none", "seis": "SEIS", "eis": "EIS"}
PROJECTION_PEOPLE_LIMIT = 500  # format §2.1, Goten I-08
RESULT_FORMAT = "goten.allocation-result/1"
BLOCKER_CODES = ("no-participants", "company-fees-exceed", "scale-back-below-minimum", "platform-fee-exceeds")
EXCLUSIONS = ("no-funds", "fees-exceed-receipt", "below-minimum", "zero-investment")
_DECIMAL = re.compile(r"0|[1-9][0-9]*")  # format §1: no sign, no leading zeros, "0" valid


def own_fee(target_minor, kind, value, mode):
    """Goten C-ALL-4 / C-ALL-6 for one person's own terms, rounded as C-FEE-1.

    kind is "none", "percent" (value in bps) or "fixed" (value in minor units).
    """
    t = target_minor
    if kind == "none":
        return 0
    if kind == "fixed":
        return value
    if kind == "percent":
        f = Fraction(value, BPS_DENOMINATOR)
        if mode == "on_top":
            return round_half_up(t * f)
        if not f < 1:
            raise BadInput("a percent taken from the payment must be below 100%")
        return round_half_up(t * f / (1 - f))
    raise BadInput(f"unknown fee kind {kind!r}")


def largest_remainder(amount, weights):
    """Split amount in proportion to weights; floors, then +1 by largest remainder, ties to the earlier."""
    total = sum(weights)
    exact = [Fraction(amount * w, total) for w in weights]
    shares = [floor_fraction(x) for x in exact]
    left = amount - sum(shares)
    order = sorted(range(len(weights)), key=lambda i: (-(exact[i] - shares[i]), i))
    for i in order[:left]:
        shares[i] += 1
    return shares


def final_platform_fee(fee, payer, targets):
    """C-FEE-3 at close / Goten C-ALL-9b. fee is C-FEE-2 of B = Σ targets.

    Returns (blocked code or None, blocked indices, shares or None).
    """
    if not targets:
        return "no-participants", [], None
    b = sum(targets)
    if payer == "investors":
        if fee > b:
            return "platform-fee-exceeds", list(range(len(targets))), None
        shares = largest_remainder(fee, targets)
        over = [i for i, (s, t) in enumerate(zip(shares, targets)) if s >= t]
        if over:
            return "platform-fee-exceeds", over, None
        return None, [], shares
    if payer == "company" and fee > b:
        return "company-fees-exceed", [], None
    return None, [], [0] * len(targets)


def micro_shares(invested_minor, price_micros):
    """Goten C-ALL-5 / format §3: floor(shares × 1,000,000), shares = I ÷ 100 ÷ (price ÷ 1,000,000)."""
    return (invested_minor * MICRO * MICRO) // (100 * price_micros)


def utf16_length(text):
    return sum(2 if ord(c) > 0xFFFF else 1 for c in text)


def has_lone_surrogate(text):
    return any(0xD800 <= ord(c) <= 0xDFFF for c in text)


def _printable_id(text):
    return 1 <= len(text) <= 40 and all(0x21 <= ord(c) <= 0x7E for c in text)


def _canonical_string(text):
    out = ['"']
    for c in text:
        if c == '"':
            out.append('\\"')
        elif c == "\\":
            out.append("\\\\")
        elif c == "\b":
            out.append("\\b")
        elif c == "\f":
            out.append("\\f")
        elif c == "\n":
            out.append("\\n")
        elif c == "\r":
            out.append("\\r")
        elif c == "\t":
            out.append("\\t")
        elif ord(c) < 0x20:
            out.append("\\u%04x" % ord(c))
        else:
            out.append(c)
    out.append('"')
    return "".join(out)


def canonical_json(value):
    """Format §4 (RFC 8785 for v1's value types: strings, objects, arrays, null, booleans)."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return _canonical_string(value)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(v) for v in value) + "]"
    if isinstance(value, dict):
        for key in value:
            if not isinstance(key, str) or has_lone_surrogate(key):
                raise BadInput(f"object key {key!r} cannot be canonicalised")
        keys = sorted(value, key=lambda k: k.encode("utf-16-be"))
        return "{" + ",".join(_canonical_string(k) + ":" + canonical_json(value[k]) for k in keys) + "}"
    raise BadInput(f"format §4 has no canonical form for {value!r} (v1 has no JSON numbers)")


def canonical_bytes(value):
    text = canonical_json(value)
    if has_lone_surrogate(text):
        raise BadInput("a lone surrogate cannot be written as UTF-8")
    return text.encode("utf-8")


def projection_hash(projection):
    return "sha256:" + hashlib.sha256(canonical_bytes(projection)).hexdigest()


# --- strict reader for result files (format §3 and §5; SCHEMA.md read_result)


class Refused(Exception):
    """The file breaks a rule: the whole file is refused, nothing is repaired."""


class _StrictReader:
    """JSON (RFC 8259) without numbers, duplicate keys or lone surrogates."""

    WHITESPACE = " \t\n\r"

    def __init__(self, text):
        self.text = text
        self.i = 0

    def fail(self, why):
        raise Refused(f"{why} at {self.i}")

    def skip(self):
        while self.i < len(self.text) and self.text[self.i] in self.WHITESPACE:
            self.i += 1

    def document(self):
        self.skip()
        value = self.value()
        self.skip()
        if self.i != len(self.text):
            self.fail("text after the JSON value")
        return value

    def value(self):
        if self.i >= len(self.text):
            self.fail("unexpected end")
        c = self.text[self.i]
        if c == "{":
            return self.obj()
        if c == "[":
            return self.array()
        if c == '"':
            return self.string()
        if c == "-" or c.isdigit():
            self.fail("a JSON number")
        for word, result in (("true", True), ("false", False), ("null", None)):
            if self.text.startswith(word, self.i):
                self.i += len(word)
                return result
        self.fail("not JSON")

    def obj(self):
        self.i += 1
        result = {}
        self.skip()
        if self.text.startswith("}", self.i):
            self.i += 1
            return result
        while True:
            self.skip()
            if not self.text.startswith('"', self.i):
                self.fail("object key expected")
            key = self.string()
            if key in result:
                self.fail(f"duplicate key {key!r}")
            self.skip()
            if not self.text.startswith(":", self.i):
                self.fail("':' expected")
            self.i += 1
            self.skip()
            result[key] = self.value()
            self.skip()
            if self.text.startswith(",", self.i):
                self.i += 1
            elif self.text.startswith("}", self.i):
                self.i += 1
                return result
            else:
                self.fail("',' or '}' expected")

    def array(self):
        self.i += 1
        result = []
        self.skip()
        if self.text.startswith("]", self.i):
            self.i += 1
            return result
        while True:
            self.skip()
            result.append(self.value())
            self.skip()
            if self.text.startswith(",", self.i):
                self.i += 1
            elif self.text.startswith("]", self.i):
                self.i += 1
                return result
            else:
                self.fail("',' or ']' expected")

    SHORT = {'"': '"', "\\": "\\", "/": "/", "b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}

    def hex4(self):
        digits = self.text[self.i : self.i + 4]
        if len(digits) != 4 or any(d not in "0123456789abcdefABCDEF" for d in digits):
            self.fail("bad \\u escape")
        self.i += 4
        return int(digits, 16)

    def string(self):
        self.i += 1
        out = []
        while True:
            if self.i >= len(self.text):
                self.fail("unterminated string")
            c = self.text[self.i]
            if c == '"':
                self.i += 1
                return "".join(out)
            if ord(c) < 0x20:
                self.fail("raw control character in a string")
            if c != "\\":
                out.append(c)
                self.i += 1
                continue
            self.i += 1
            e = self.text[self.i : self.i + 1]
            if e in self.SHORT:
                out.append(self.SHORT[e])
                self.i += 1
                continue
            if e != "u":
                self.fail("bad escape")
            self.i += 1
            unit = self.hex4()
            if 0xDC00 <= unit <= 0xDFFF:
                self.fail("lone low surrogate")
            if 0xD800 <= unit <= 0xDBFF:
                if not self.text.startswith("\\u", self.i):
                    self.fail("lone high surrogate")
                self.i += 2
                low = self.hex4()
                if not 0xDC00 <= low <= 0xDFFF:
                    self.fail("lone high surrogate")
                unit = 0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00)
            out.append(chr(unit))


def read_strict(text):
    """Parse a hand-off file as SCHEMA.md read_result says, or raise Refused."""
    if text.startswith("\ufeff"):
        raise Refused("byte-order mark")
    if has_lone_surrogate(text):
        raise Refused("raw lone surrogate")
    try:
        return _StrictReader(text).document()
    except RecursionError:
        raise Refused("nested too deeply") from None


def _decimal(value):
    """Format §1 decimal integer string, or Refused."""
    if not isinstance(value, str) or not _DECIMAL.fullmatch(value):
        raise Refused(f"not a decimal integer string: {value!r}")
    return int(value)


def _exact_keys(obj, required, optional=()):
    if not isinstance(obj, dict):
        raise Refused("object expected")
    keys = set(obj)
    if not set(required) <= keys or not keys <= set(required) | set(optional):
        raise Refused(f"fields {sorted(keys)} are not {sorted(required)} plus {sorted(optional)}")


def _projection_fee(platform_fee, base):
    """C-FEE-2 over a projection's platform_fee: an absent maximum or add-on means none."""
    rate = Fraction(int(_field(platform_fee, "rate_bps")), BPS_DENOMINATOR)
    capped = max(Fraction(int(_field(platform_fee, "minimum"))), base * rate)
    if "maximum" in platform_fee:
        capped = min(Fraction(int(platform_fee["maximum"])), capped)
    surcharge = Fraction(0)
    if "add_on_threshold" in platform_fee:
        add_on = Fraction(int(platform_fee.get("add_on_rate_bps", "0")), BPS_DENOMINATOR)
        surcharge = max(0, base - int(platform_fee["add_on_threshold"])) * add_on
    return round_half_up(capped) + round_half_up(surcharge)


def _terms_fee(terms):
    """A projection's terms as own_fee arguments."""
    fee = _field(terms, "fee")
    mode = _field(terms, "fee_mode")
    if fee is None:
        return "none", 0, mode
    if _field(fee, "kind") == "rate":
        return "percent", int(_field(fee, "rate_bps")), mode
    if fee["kind"] == "fixed":
        return "fixed", int(_field(fee, "amount")), mode
    raise BadInput(f"unknown terms fee {fee!r}")


def read_result(projection, handoff_id, engine, text):
    """SCHEMA.md read_result. Returns the output fields (without id)."""
    try:
        return _read_result(projection, handoff_id, engine, text)
    except Refused:
        return {"ok": False}


def _read_result(projection, handoff_id, engine, text):
    doc = read_strict(text)
    top_required = ("format", "handoff_id", "engine", "projection_hash", "can_close", "blockers")
    _exact_keys(doc, top_required, ("participants", "totals", "deal_fees"))
    if doc["format"] != RESULT_FORMAT:
        raise Refused("format")
    if doc["handoff_id"] != handoff_id or doc["engine"] != engine:
        raise Refused("handoff_id or engine")
    if doc["projection_hash"] != projection_hash(projection):
        raise Refused("projection_hash")
    people = _field(projection, "participants")
    ids = [_field(p, "id") for p in people]
    can_close = doc["can_close"]
    blockers = doc["blockers"]
    if not isinstance(can_close, bool) or not isinstance(blockers, list):
        raise Refused("can_close or blockers")
    for blocker in blockers:
        _exact_keys(blocker, ("code", "ids"))
        if blocker["code"] not in BLOCKER_CODES or not isinstance(blocker["ids"], list):
            raise Refused("blocker code")
        if any(not isinstance(i, str) or i not in ids for i in blocker["ids"]):
            raise Refused("blocker id")
    if not can_close:
        if not blockers or any(k in doc for k in ("participants", "totals", "deal_fees")):
            raise Refused("blocked result")
        return {"ok": True, "can_close": False, "blockers": [{"code": b["code"], "ids": list(b["ids"])} for b in blockers]}
    if blockers:
        raise Refused("can_close with a blocker")
    _exact_keys(doc, top_required + ("participants", "totals", "deal_fees"))
    if doc["deal_fees"] != []:
        raise Refused("deal_fees")
    rows = doc["participants"]
    if not isinstance(rows, list) or len(rows) != len(people):
        raise Refused("participant count")

    equity = _field(projection, "instrument") == "equity"
    price = int(projection["share_price_micros"]) if equity else None
    received = invested = investor_fees = refunds = 0
    allocated_targets, allocated_shares, cash_used = [], [], []
    for person, row in zip(people, rows):
        if not isinstance(row, dict) or row.get("id") != person["id"]:
            raise Refused("participant order")
        if _field(person, "decision") != "allocate":
            if row != {"id": person["id"], "allocated": False, "exclusion": "not-in-allocation"}:
                raise Refused("not-in-allocation row")
            cash_used.append(0)
            continue
        amount = int(_field(person, "allocation_amount"))
        received += amount
        allocated = row.get("allocated")
        if allocated is False:
            _exact_keys(row, ("id", "allocated", "exclusion", "refund"))
            if row["exclusion"] not in EXCLUSIONS or _decimal(row["refund"]) != amount:
                raise Refused("excluded row")
            refunds += amount
            cash_used.append(0)
            continue
        if allocated is not True:
            raise Refused("allocated must be a boolean")
        fields = ("id", "allocated", "exclusion", "target", "own_fee", "platform_fee_share", "invested", "refund")
        _exact_keys(row, fields + (("micro_shares",) if equity else ()))
        if row["exclusion"] is not None:
            raise Refused("allocated with an exclusion")
        t, fee, s, i, refund = (_decimal(row[k]) for k in ("target", "own_fee", "platform_fee_share", "invested", "refund"))
        if t < 1 or i < 1 or amount != t + fee + refund or i != t - s:
            raise Refused("participant identity")
        if fee != own_fee(t, *_terms_fee(_field(person, "terms"))):
            raise Refused("own fee")
        if equity and _decimal(row["micro_shares"]) != micro_shares(i, price):
            raise Refused("micro_shares")
        invested += i
        investor_fees += fee
        refunds += refund
        allocated_targets.append(t)
        allocated_shares.append(s)
        cash_used.append(t + fee)

    totals = doc["totals"]
    platform = projection.get("platform_fee")
    money_keys = ("received", "invested", "investor_fees", "refunds", "company_fees", "lead_invoice", "wire")
    _exact_keys(totals, money_keys + (("platform_fee", "platform_fee_payer") if platform is not None else ()))
    sums = {k: _decimal(totals[k]) for k in money_keys}
    if (sums["received"], sums["invested"], sums["investor_fees"], sums["refunds"]) != (received, invested, investor_fees, refunds):
        raise Refused("totals sums")
    if not allocated_targets:
        raise Refused("no one allocated")
    if "cap" in projection and sum(allocated_targets) > int(projection["cap"]):
        raise Refused("allocated T above the cap")
    if platform is None:
        payer, fee = "investors", 0
    else:
        payer = _field(platform, "payer")
        if totals["platform_fee_payer"] != payer:
            raise Refused("platform_fee_payer")
        fee = _projection_fee(platform, sum(allocated_targets))
        if _decimal(totals["platform_fee"]) != fee:
            raise Refused("platform_fee")
    blocked, _, shares = final_platform_fee(fee, payer, allocated_targets)
    if blocked is not None or shares != allocated_shares:
        raise Refused("platform fee shares")
    if sums["company_fees"] != (fee if payer == "company" else 0) or sums["lead_invoice"] != (fee if payer == "lead" else 0):
        raise Refused("company_fees or lead_invoice")
    if sums["wire"] != invested - sums["company_fees"]:
        raise Refused("wire")
    return {"ok": True, "can_close": True, "cash_used": [str(c) for c in cash_used]}


def roster_cells(fee, carry_bps, refunded_minor, outcome):
    """PRD §5.7 roster CSV, the D5 columns (TC-IO-10)."""
    kind = fee[0]
    two = lambda n: f"{n // 100}.{n % 100:02d}"  # noqa: E731  bps → percent, minor → money
    return {
        "own_fee_mode": "on_top" if kind == "none" else fee[2],
        "own_fee_rate": two(fee[1]) if kind == "percent" else "",
        "own_fee_fixed": two(fee[1]) if kind == "fixed" else "",
        "carry": two(carry_bps),
        "refunded": two(refunded_minor),
        "refund_only": "" if outcome == "active" else ("withdrawn" if outcome == "withdrawn" else "closed"),
    }


def build_projection(deal, people):
    """PRD §5.7 分配投影 with SCHEMA.md's refusals. deal and people are parsed (see _projection_input).

    Returns None when the request is refused, else (projection, bookkeeping).
    """
    sent = sorted((p for p in people if p["referenced"]), key=lambda p: p["join_seq"])
    if len({p["id"] for p in sent}) != len(sent) or len({p["join_seq"] for p in sent}) != len(sent):
        raise BadInput("ids and join_seq must be unique among the people sent")
    if len(sent) > PROJECTION_PEOPLE_LIMIT or deal["currency"] not in CURRENCIES:
        return None
    price = deal["share_price_micros"]
    if deal["instrument"] == "equity" and (price is None or price < 1 or deal["price_placeholder"]):
        return None
    if (deal["cap_minor"] is not None and deal["cap_minor"] < 1) or deal["minimum_minor"] < 0:
        return None
    config = deal["config"]
    if config is not None and not validate_fee_config(**config):
        return None
    # a cancelled deal: someone sent is deal_cancelled and nobody sent is active. After a payout on it (R-CLS-06.1) a second
    # person may bring some back to active; those not brought back then go out like anyone else (refund_closed).
    if any(p["outcome"] == "deal_cancelled" for p in sent) and not any(p["outcome"] == "active" for p in sent):
        return None
    for p in sent:
        carry = p["carry_bps"]
        if p["held_minor"] < 0 or (p["outcome"] == "active" and not p["allocates"]):
            return None
        if not _printable_id(p["id"]) or not 1 <= utf16_length(p["name"]) <= 256 or has_lone_surrogate(p["name"]):
            return None
        if p["email"] is not None and (utf16_length(p["email"]) > 320 or has_lone_surrogate(p["email"])):
            return None
        # carry, C and D only for an allocating person (active ones sent all allocate, else refused above)
        if p["outcome"] == "active" and (p["commitment_minor"] < 1 or p["due_minor"] < p["commitment_minor"]):
            return None
        if p["outcome"] == "active" and (isinstance(carry, bool) or not isinstance(carry, int) or not 0 <= carry <= BPS_DENOMINATOR):
            return None

    participants, bookkeeping = [], []
    for order, p in enumerate(sent, start=1):
        row = {"id": p["id"], "order": str(order), "status": p["outcome"]}
        if p["outcome"] == "active":  # every active person sent allocates (else refused above)
            fee = p["fee"]
            if fee[0] == "none":
                mode, cash_fee = "on_top", None
            elif fee[0] == "percent":
                mode, cash_fee = fee[2], {"kind": "rate", "rate_bps": str(fee[1])}
            else:
                mode, cash_fee = fee[2], {"kind": "fixed", "amount": str(fee[1])}
            row.update(
                decision="allocate",
                terms={"fee_mode": mode, "fee": cash_fee, "carry_bps": str(p["carry_bps"])},
                commitment=str(p["commitment_minor"]),
                cash_due=str(p["due_minor"]),
                allocation_amount=str(min(p["held_minor"], p["due_minor"])),
                scheme=SCHEMES[p["scheme"]],
            )
        else:
            row["decision"] = "refund_withdrawn" if p["outcome"] == "withdrawn" else "refund_closed"
        participants.append(row)
        entry = {"id": p["id"], "name": p["name"]}
        if p["email"]:
            entry["email"] = p["email"]
        entry["money_held"] = str(p["held_minor"])
        bookkeeping.append(entry)

    projection = {"currency": deal["currency"], "instrument": deal["instrument"]}
    if deal["instrument"] == "equity":
        projection["share_price_micros"] = str(price)
    if deal["cap_minor"] is not None:
        projection["cap"] = str(deal["cap_minor"])
    projection["minimum"] = str(deal["minimum_minor"])
    if config is not None:
        projection["platform_fee"] = {
            "rate_bps": str(config["rate_bps"]),
            "minimum": str(config["min_minor"]),
            "maximum": str(config["max_minor"]),
            "add_on_threshold": str(config["surcharge_threshold_minor"]),
            "add_on_rate_bps": str(config["surcharge_bps"]),
            "payer": deal["payer"],
        }
    projection["deal_fees"] = []
    projection["participants"] = participants
    return projection, {"participants": bookkeeping}


def _text(value, name):
    if not isinstance(value, str):
        raise BadInput(f"{name} must be a string, got {value!r}")
    return value


def _id(value):
    if not isinstance(value, str):
        raise BadInput(f"ids are strings, got {value!r}")
    return value


def _amount(value, name):
    if not isinstance(value, str) or not _INTEGER_STRING.fullmatch(value):
        raise BadInput(f"{name} must be an integer written as a JSON string, got {value!r}")
    return int(value)


def _rate(value, name):
    if isinstance(value, bool) or not isinstance(value, int):
        raise BadInput(f"{name} must be a JSON integer in basis points, got {value!r}")
    return value


def _field(mapping, name):
    if not isinstance(mapping, dict) or name not in mapping:
        raise BadInput(f"missing field {name}")
    return mapping[name]


def _config(config):
    return {
        "rate_bps": _rate(_field(config, "rate_bps"), "rate_bps"),
        "min_minor": _amount(_field(config, "min_minor"), "min_minor"),
        "max_minor": _amount(_field(config, "max_minor"), "max_minor"),
        "surcharge_threshold_minor": _amount(_field(config, "surcharge_threshold_minor"), "surcharge_threshold_minor"),
        "surcharge_bps": _rate(_field(config, "surcharge_bps"), "surcharge_bps"),
    }


def _fee(value):
    kind = _field(value, "kind")
    if kind == "none":
        return ("none",)
    mode = _field(value, "mode")
    if mode not in ("on_top", "deducted"):
        raise BadInput(f"unknown fee mode {mode!r}")
    if kind == "percent":
        bps = _rate(_field(value, "bps"), "bps")
        if not (1 <= bps <= LINK_PERCENT_MAX_BPS):
            raise BadInput(f"percent fee must be 1 to {LINK_PERCENT_MAX_BPS} bps (R-LNK-02), got {bps}")
        return ("percent", bps, mode)
    if kind == "fixed":
        minor = _amount(_field(value, "minor"), "minor")
        if minor < 0:
            raise BadInput("fixed fee must not be negative")
        return ("fixed", minor, mode)
    raise BadInput(f"unknown fee kind {kind!r}")


def _valid_config(case, case_id, op):
    config = _config(_field(case, "config"))
    # SCHEMA.md: the driver only sends valid input. Anything else is a driver
    # bug and must not come back looking like a fee.
    if not validate_fee_config(**config):
        raise BadInput(f"case {case_id}: {op} got an invalid config")
    return config


def _payer(case):
    payer = _field(case, "payer")
    if payer not in ("investors", "lead", "company"):
        raise BadInput(f"unknown payer {payer!r}")
    return payer


def _bool(value, name):
    if not isinstance(value, bool):
        raise BadInput(f"{name} must be a boolean, got {value!r}")
    return value


def _optional_amount(value, name):
    return None if value is None else _amount(value, name)


def _optional_config(value):
    return None if value is None else _config(value)


def _int(value, name):
    if isinstance(value, bool) or not isinstance(value, int):
        raise BadInput(f"{name} must be a JSON integer, got {value!r}")
    return value


def _projection_input(case):
    deal = _field(case, "deal")
    instrument = _field(deal, "instrument")
    if instrument not in INSTRUMENTS:
        raise BadInput(f"unknown instrument {instrument!r}")
    parsed_deal = {
        "currency": _text(_field(deal, "currency"), "currency"),
        "instrument": instrument,
        "share_price_micros": _optional_amount(_field(deal, "share_price_micros"), "share_price_micros"),
        "price_placeholder": _bool(_field(deal, "price_placeholder"), "price_placeholder"),
        "cap_minor": _optional_amount(_field(deal, "cap_minor"), "cap_minor"),
        "minimum_minor": _amount(_field(deal, "minimum_minor"), "minimum_minor"),
        "config": _optional_config(_field(deal, "config")),
        "payer": _payer(deal),
    }
    raw_people = _field(case, "people")
    if not isinstance(raw_people, list):
        raise BadInput("people must be a list")
    people = []
    for raw in raw_people:
        outcome = _field(raw, "outcome")
        scheme = _field(raw, "scheme")
        if outcome not in OUTCOMES or scheme not in SCHEMES:
            raise BadInput(f"unknown outcome {outcome!r} or scheme {scheme!r}")
        email = _field(raw, "email")
        people.append(
            {
                "id": _id(_field(raw, "id")),
                "join_seq": _int(_field(raw, "join_seq"), "join_seq"),
                "outcome": outcome,
                "referenced": _bool(_field(raw, "referenced"), "referenced"),
                "allocates": _bool(_field(raw, "allocates"), "allocates"),
                "fee": _fee(_field(raw, "fee")),
                "carry_bps": _field(raw, "carry_bps"),  # checked as a refusal, not a driver bug
                "commitment_minor": _amount(_field(raw, "commitment_minor"), "commitment_minor"),
                "due_minor": _amount(_field(raw, "due_minor"), "due_minor"),
                "held_minor": _amount(_field(raw, "held_minor"), "held_minor"),
                "scheme": scheme,
                "name": _text(_field(raw, "name"), "name"),
                "email": None if email is None else _text(email, "email"),
            }
        )
    return parsed_deal, people


def _d5_case(case, case_id, op):
    """D5 dispatch; None when op is not a D5 op."""
    if op == "own_fee":
        t = _amount(_field(case, "target_minor"), "target_minor")
        if t < 1:
            raise BadInput(f"case {case_id}: own_fee needs T >= 1")
        fee = _fee(_field(case, "fee"))
        value, mode = (fee[1], fee[2]) if fee[0] != "none" else (0, None)
        return {"id": case_id, "fee_minor": str(own_fee(t, fee[0], value, mode))}
    if op == "final_platform_fee":
        raw_config = _field(case, "config")
        config = None if raw_config is None else _valid_config(case, case_id, op)
        payer = _payer(case)
        people = _field(case, "people")
        if not isinstance(people, list):
            raise BadInput(f"case {case_id}: people must be a list")
        ids = [_id(_field(p, "id")) for p in people]
        targets = [_amount(_field(p, "target_minor"), "target_minor") for p in people]
        if any(t < 1 for t in targets):
            raise BadInput(f"case {case_id}: final_platform_fee needs every T >= 1")
        fee = 0 if config is None else platform_fee(base_minor=sum(targets), **config)
        blocked, over, shares = final_platform_fee(fee, payer, targets)
        if blocked is not None:
            return {"id": case_id, "blocked": blocked, "ids": [ids[i] for i in over]}
        return {"id": case_id, "blocked": None, "fee_minor": str(fee), "shares": [str(s) for s in shares]}
    if op == "micro_shares":
        invested = _amount(_field(case, "invested_minor"), "invested_minor")
        price = _amount(_field(case, "price_micros"), "price_micros")
        if invested < 0 or price < 1:
            raise BadInput(f"case {case_id}: micro_shares needs I >= 0 and a price of at least 1")
        return {"id": case_id, "micro_shares": str(micro_shares(invested, price))}
    if op == "projection":
        built = build_projection(*_projection_input(case))
        if built is None:
            return {"id": case_id, "ok": False}
        projection, bookkeeping = built
        return {"id": case_id, "ok": True, "projection": projection, "bookkeeping": bookkeeping, "projection_hash": projection_hash(projection)}
    if op == "read_result":
        projection = _field(case, "projection")
        if not isinstance(projection, dict):
            raise BadInput(f"case {case_id}: projection must be an object")
        handoff_id = _text(_field(case, "handoff_id"), "handoff_id")
        engine = _text(_field(case, "engine"), "engine")
        text = _text(_field(case, "result_text"), "result_text")
        return {"id": case_id, **read_result(projection, handoff_id, engine, text)}
    if op == "roster_row":
        d = _amount(_field(case, "due_minor"), "due_minor")
        carry = _rate(_field(case, "carry_bps"), "carry_bps")
        refunded = _amount(_field(case, "refunded_minor"), "refunded_minor")
        outcome = _field(case, "outcome")
        if d < 0 or refunded < 0 or not 0 <= carry <= BPS_DENOMINATOR or outcome not in OUTCOMES:
            raise BadInput(f"case {case_id}: roster_row needs D >= 0, refunded >= 0, carry 0 to 10000 and a known outcome")
        return {"id": case_id, **roster_cells(_fee(_field(case, "fee")), carry, refunded, outcome)}
    return None


def run_case(case):
    case_id = _field(case, "id")
    op = _field(case, "op")
    if op == "due":
        c = _amount(_field(case, "commitment_minor"), "commitment_minor")
        if c < 1:
            raise BadInput(f"case {case_id}: due needs a commitment of at least 1")
        d, t, shown, rounding = due(c, _fee(_field(case, "fee")))
        return {"id": case_id, "due_minor": str(d), "invest_minor": str(t), "lead_fee_minor": str(shown), "rounding_minor": str(rounding)}
    if op == "commitment_ok":
        c = _amount(_field(case, "commitment_minor"), "commitment_minor")
        minimum = _amount(_field(case, "minimum_minor"), "minimum_minor")
        return {"id": case_id, "ok": commitment_ok(c, _fee(_field(case, "fee")), minimum)}
    if op == "expected_investment":
        config = _valid_config(case, case_id, op)
        allocation = _amount(_field(case, "allocation_minor"), "allocation_minor")
        t = _amount(_field(case, "invest_minor"), "invest_minor")
        total = _amount(_field(case, "total_invest_minor"), "total_invest_minor")
        if allocation < 0 or t < 1 or total < t:
            raise BadInput(f"case {case_id}: expected_investment needs allocation >= 0, T >= 1 and total >= T")
        share, expected = expected_investment(config, _payer(case), allocation, t, total, _field(case, "stage"))
        return {"id": case_id, "share_minor": str(share), "expected_minor": str(expected)}
    if op == "least_investment":
        config = _valid_config(case, case_id, op)
        allocation = _amount(_field(case, "allocation_minor"), "allocation_minor")
        raw_min_raise = _field(case, "min_raise_minor")
        min_raise = None if raw_min_raise is None else _amount(raw_min_raise, "min_raise_minor")
        t = _amount(_field(case, "invest_minor"), "invest_minor")
        if allocation < 0 or t < 1 or (min_raise is not None and min_raise < 0):
            raise BadInput(f"case {case_id}: least_investment needs allocation >= 0, T >= 1 and min raise >= 0")
        least = least_investment(config, _payer(case), allocation, min_raise, t)
        return {"id": case_id, "least_minor": None if least is None else str(least)}
    if op == "lead_fee":
        e = _amount(_field(case, "effective_minor"), "effective_minor")
        if e < 0:
            raise BadInput(f"case {case_id}: lead_fee needs E >= 0")
        return {"id": case_id, "fee_minor": str(lead_fee(e, _fee(_field(case, "fee"))))}
    if op == "scale_back":
        allocation = _amount(_field(case, "allocation_minor"), "allocation_minor")
        entries = _field(case, "entries")
        if not isinstance(entries, list):
            raise BadInput(f"case {case_id}: entries must be a list")
        ids = [_id(_field(entry, "id")) for entry in entries]
        invest = [_amount(_field(entry, "invest_minor"), "invest_minor") for entry in entries]
        if allocation < 0 or any(t < 0 for t in invest):
            raise BadInput(f"case {case_id}: scale_back needs allocation >= 0 and every T >= 0")
        result = scale_back(allocation, invest)
        if result is None:
            return {"id": case_id, "over_minor": None, "scaled": None}
        over, shares = result
        return {"id": case_id, "over_minor": str(over), "scaled": [{"id": i, "invest_minor": str(s)} for i, s in zip(ids, shares)]}
    if op == "money_sequence":
        d = _amount(_field(case, "due_minor"), "due_minor")
        raw_allocated = _field(case, "allocated_cash_minor")
        allocated = None if raw_allocated is None else _amount(raw_allocated, "allocated_cash_minor")
        settled = _bool(_field(case, "settled"), "settled")
        events = _field(case, "events")
        if d < 0 or (allocated is not None and allocated < 0) or not isinstance(events, list):
            raise BadInput(f"case {case_id}: money_sequence needs D >= 0, allocated cash >= 0 and a list of events")
        if settled and allocated is None:
            raise BadInput(f"case {case_id}: settled is true only with allocated_cash_minor given")
        return {"id": case_id, "steps": money_sequence(_field(case, "outcome"), d, allocated, settled, events)}
    if op == "statement_match":
        account = _text(_field(case, "account_currency"), "account_currency")
        raw_row = _field(case, "row_currency")
        row = None if raw_row is None else _text(raw_row, "row_currency")
        memo = _text(_field(case, "memo"), "memo")
        raw_holders = _field(case, "holders")
        if not isinstance(raw_holders, list):
            raise BadInput(f"case {case_id}: holders must be a list")
        holders = [
            (_id(_field(h, "participation")), _text(_field(h, "reference"), "reference"), _text(_field(h, "currency"), "currency")) for h in raw_holders
        ]
        if len({h[0] for h in holders}) != len(holders):
            raise BadInput(f"case {case_id}: a participation appears more than once in holders")
        return {"id": case_id, **statement_match(account, row, memo, holders)}
    d5 = _d5_case(case, case_id, op)
    if d5 is not None:
        return d5
    config = _config(_field(case, "config"))
    if op == "validate_fee_config":
        return {"id": case_id, "valid": validate_fee_config(**config)}
    if op == "platform_fee":
        base_minor = _amount(_field(case, "base_minor"), "base_minor")
        # SCHEMA.md: the driver only sends valid input. Anything else is a driver
        # bug and must not come back looking like a fee.
        if not validate_fee_config(**config):
            raise BadInput(f"case {case_id}: platform_fee got an invalid config")
        if base_minor < 0:
            raise BadInput(f"case {case_id}: platform_fee got a negative base")
        return {"id": case_id, "fee_minor": str(platform_fee(base_minor=base_minor, **config))}
    raise BadInput(f"case {case_id}: unknown op {op!r}")


def run(document):
    return {"results": [run_case(case) for case in _field(document, "cases")]}


def _reject_number(text):
    raise BadInput(f"non-integer number in input: {text}")


def parse(text):
    return json.loads(text, parse_float=_reject_number, parse_constant=_reject_number)


def main():
    try:
        output = run(parse(sys.stdin.read()))
    except BadInput as error:
        print(f"oracle: {error}", file=sys.stderr)
        return 2
    json.dump(output, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
