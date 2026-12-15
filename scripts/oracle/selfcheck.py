#!/usr/bin/env python3
"""Hand-worked cases for oracle.py. Exit 0 only when all pass.

Every expected value is a literal worked out by hand from the PRD and test plan,
never computed by the code under test. All amounts are pence.
"""

import json
import pathlib
import subprocess
import sys

sys.dont_write_bytecode = True  # do not leave __pycache__ beside the oracle
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))  # python3 -I leaves the script folder off the path

import oracle  # noqa: E402

POUND = 100


def config(rate=250, low=4_000 * POUND, high=20_000 * POUND, threshold=5_000_000 * POUND, surcharge=10):
    """Defaults are the PRD C-FEE-2 example: 2.5%, min £4,000, max £20,000, threshold £5,000,000, 0.1%."""
    return {"rate_bps": rate, "min_minor": low, "max_minor": high, "surcharge_threshold_minor": threshold, "surcharge_bps": surcharge}


# A plain 2.5% with no effective minimum, so half pennies in the rate part show.
NO_MIN = config(low=0)
HUGE = 10**30

FEE_CASES = [
    # --- PRD C-FEE-2 and TC-FEE-09
    ("TC-FEE-09 B £100,000: 2,500 is below the minimum", config(), 100_000 * POUND, 4_000 * POUND),
    ("TC-FEE-09 B £500,000", config(), 500_000 * POUND, 12_500 * POUND),
    ("TC-FEE-09 B £1,000,000: capped", config(), 1_000_000 * POUND, 20_000 * POUND),
    ("TC-FEE-09 B £6,000,000: cap plus surcharge outside it", config(), 6_000_000 * POUND, 21_000 * POUND),
    # --- Over-subscription: cap £100,000, received £200,000, so B is £100,000 (not the £5,000 fee of £200,000)
    ("TC-FEE-16 over-subscribed, B is the capped £100,000", config(), 100_000 * POUND, 4_000 * POUND),
    # --- Other worked figures in PRD C-FEE-3 that go through C-FEE-2
    ("C-FEE-3 mixed links, B £196,000", config(), 196_000 * POUND, 4_900 * POUND),
    ("C-FEE-3 estimate at SPV size £300,000", config(), 300_000 * POUND, 7_500 * POUND),
    ("C-FEE-3 A plus B, B £100,000", config(), 100_000 * POUND, 4_000 * POUND),
    ("C-FEE-3 A, B and C, B £200,000", config(), 200_000 * POUND, 5_000 * POUND),
    # --- TC-FEE-10 (the test plan names no max for the third case; both readings give £4,000)
    ("TC-FEE-10 all zero, B £100,000", config(0, 0, 0, 0, 0), 100_000 * POUND, 0),
    ("TC-FEE-10 all zero, B 0", config(0, 0, 0, 0, 0), 0, 0),
    ("TC-FEE-10 rate 0, min £4,000, max £20,000", config(rate=0, surcharge=0), 100_000 * POUND, 4_000 * POUND),
    ("TC-FEE-10 rate 0, min £4,000, max £4,000", config(rate=0, high=4_000 * POUND, surcharge=0), 100_000 * POUND, 4_000 * POUND),
    # --- Exact turning points
    ("min turning point: £160,000 at 2.5% is exactly £4,000", config(), 160_000 * POUND, 4_000 * POUND),
    ("one penny above it: 400000.025 rounds down", config(), 160_000 * POUND + 1, 4_000 * POUND),
    ("cap turning point: £800,000 at 2.5% is exactly £20,000", config(), 800_000 * POUND, 20_000 * POUND),
    ("one penny below it: 1999999.975 rounds up to the cap", config(), 800_000 * POUND - 1, 20_000 * POUND),
    # --- Half pennies, rate part
    ("B 19p: 0.475 rounds down", NO_MIN, 19, 0),
    ("B 20p: exactly 0.5 goes up", NO_MIN, 20, 1),
    ("B 60p: 1.5 goes up", NO_MIN, 60, 2),
    ("B 100p: 2.5 goes up to 3, a bankers' round would give 2", NO_MIN, 100, 3),
    ("B 180p: 4.5 goes up to 5, a bankers' round would give 4", NO_MIN, 180, 5),
    ("rate 1bp, B 4,999p: 0.4999 rounds down", config(1, 0), 4_999, 0),
    ("rate 1bp, B 5,000p: exactly 0.5 goes up", config(1, 0), 5_000, 1),
    ("rate 1bp, B 14,999p: 1.4999 rounds down", config(1, 0), 14_999, 1),
    ("rate 1bp, B 15,000p: exactly 1.5 goes up", config(1, 0), 15_000, 2),
    ("rate 50%, B 1p: exactly 0.5 goes up", config(5_000, 0), 1, 1),
    ("rate 99.99%, B 1p: 0.9999 goes up", config(9_999, 0), 1, 1),
    ("rate 100%, B 12,345p", config(10_000, 0, HUGE), 12_345, 12_345),
    # --- Half pennies, surcharge part: £20,000 base plus the surcharge on the excess at 0.1%
    ("B at the threshold: no surcharge", config(), 5_000_000 * POUND, 20_000 * POUND),
    ("1p above the threshold: 0.001 rounds down", config(), 5_000_000 * POUND + 1, 20_000 * POUND),
    ("499p above: 0.499 rounds down", config(), 5_000_000 * POUND + 499, 20_000 * POUND),
    ("500p above: exactly 0.5 goes up", config(), 5_000_000 * POUND + 500, 20_000 * POUND + 1),
    ("1,500p above: 1.5 goes up", config(), 5_000_000 * POUND + 1_500, 20_000 * POUND + 2),
    ("2,500p above: 2.5 goes up to 3, a bankers' round would give 2", config(), 5_000_000 * POUND + 2_500, 20_000 * POUND + 3),
    # --- The two parts round separately: 12.5 -> 13 and 0.5 -> 1 is 14; rounding the sum 13.0 would give 13
    ("both parts half: rounded separately", config(250, 0, HUGE, 0, 10), 500, 14),
    # --- Clamp against rounding
    ("min 3p, B 100p: 2.5 clamps to 3", config(250, 3, HUGE), 100, 3),
    ("min 3p, B 140p: 3.5 goes up to 4", config(250, 3, HUGE), 140, 4),
    ("max 2p, B 100p: 2.5 clamps to 2, the cap holds", config(250, 0, 2), 100, 2),
    ("max 2p, B 60p: 1.5 goes up to the cap", config(250, 0, 2), 60, 2),
    ("min 1p, B 19p: 0.475 clamps to 1", config(250, 1, HUGE), 19, 1),
    # --- Zero edges, read literally from the formula
    ("threshold 0 with a surcharge: applies from the first penny", config(threshold=0), 100_000 * POUND, 4_100 * POUND),
    ("max 0 is a cap of zero, not 'no cap'", config(250, 0, 0, HUGE, 0), 100_000 * POUND, 0),
    ("max 0 with the surcharge: the surcharge is outside the cap", config(250, 0, 0, 0, 10), 100_000 * POUND, 100 * POUND),
    ("min equals max: the fee is fixed", config(250, 4_000 * POUND, 4_000 * POUND), 1_000_000 * POUND, 4_000 * POUND),
    ("B 0 still takes the minimum in C-FEE-2 itself", config(), 0, 4_000 * POUND),
    # --- Beyond 2^53: B * 1bp = 10^16 + 0.5 exactly; floats would lose the half
    ("B above 2^53: half penny kept exactly", config(1, 0, HUGE, HUGE, 0), 10**20 + 5_000, 10**16 + 1),
    ("surcharge above 2^53", config(0, 0, 0, 0, 1), 10**20 + 5_000, 10**16 + 1),
]

VALID_CASES = [
    ("TC-FEE-10 min greater than max is invalid", config(low=20_000 * POUND + 1), False),
    ("SCHEMA example: min 1p, max 0 is invalid", config(250, 1, 0, 0, 0), False),
    ("TC-FEE-10 all zero is valid", config(0, 0, 0, 0, 0), True),
    ("TC-FEE-10 rate 0, min £4,000 is valid", config(rate=0, surcharge=0), True),
    ("PRD example config is valid", config(), True),
    ("min equals max is valid", config(low=20_000 * POUND), True),
    ("rate 10000bp is valid", config(rate=10_000), True),
    ("rate 10001bp is invalid", config(rate=10_001), False),
    ("rate -1bp is invalid", config(rate=-1), False),
    ("surcharge 10000bp is valid", config(surcharge=10_000), True),
    ("surcharge 10001bp is invalid", config(surcharge=10_001), False),
    ("surcharge -1bp is invalid", config(surcharge=-1), False),
    ("negative min is invalid", config(low=-1), False),
    ("negative max is invalid (even with a lower min)", config(low=-2, high=-1), False),
    ("negative threshold is invalid", config(threshold=-1), False),
]

ROUND_CASES = [
    ("round 0", 0, 1, 0),
    ("round 1/2", 1, 2, 1),
    ("round 3/2", 3, 2, 2),
    ("round 5/2", 5, 2, 3),
    ("round 7/2", 7, 2, 4),
    ("round 4999/10000", 4_999, 10_000, 0),
    ("round 5001/10000", 5_001, 10_000, 1),
    ("round 133332/10000 (PRD 13.3332)", 133_332, 10_000, 13),
]

# --- D3. Fees as the JSON shape in SCHEMA.md.
def pct(bps, mode):
    return {"kind": "percent", "bps": bps, "mode": mode}


def fixed(minor, mode):
    return {"kind": "fixed", "minor": str(minor), "mode": mode}


NONE = {"kind": "none"}

# (label, C, fee, D, T, fee shown, rounding), all worked by hand from C-FEE-1 and the TCs.
DUE_CASES = [
    ("TC-FEE-01 on top 4%, C £10,000", 1_000_000, pct(400, "on_top"), 1_040_000, 1_000_000, 40_000, 0),
    ("TC-FEE-02 on top 4%, C £333.33: D ceil(34666.32), fee half-up(1333.32)", 33_333, pct(400, "on_top"), 34_667, 33_333, 1_333, 1),
    ("TC-FEE-03 fixed £250 on top, C £10,000", 1_000_000, fixed(25_000, "on_top"), 1_025_000, 1_000_000, 25_000, 0),
    ("TC-FEE-04 deducted 4%, C £10,000", 1_000_000, pct(400, "deducted"), 1_000_000, 960_000, 40_000, 0),
    ("TC-FEE-05 deducted 4%, C £333.33: T floor(31999.68), fee half-up(1333.29)", 33_333, pct(400, "deducted"), 33_333, 31_999, 1_333, 1),
    ("TC-FEE-06 fixed £250 deducted, C £10,000", 1_000_000, fixed(25_000, "deducted"), 1_000_000, 975_000, 25_000, 0),
    ("TC-FEE-06 fixed £250 deducted, C £250: T 0, fee is C (SCHEMA)", 25_000, fixed(25_000, "deducted"), 25_000, 0, 25_000, 0),
    ("TC-FEE-07 deducted 50%, C £1,000.01", 100_001, pct(5_000, "deducted"), 100_001, 50_000, 50_000, 1),
    ("TC-FEE-07 deducted 49.99%, C £1,049.99: fee 262492491/5001", 104_999, pct(4_999, "deducted"), 104_999, 52_509, 52_488, 2),
    ("TC-FEE-20 on top 4%, C £1,000.01: D ceil(104001.04)", 100_001, pct(400, "on_top"), 104_002, 100_001, 4_000, 1),
    ("no fee: D = T = C", 1_000_000, NONE, 1_000_000, 1_000_000, 0, 0),
    ("on top 50%, C 1p: D ceil(1.5), fee half-up(0.5)", 1, pct(5_000, "on_top"), 2, 1, 1, 0),
    ("on top 1bp, C 4,999p: D ceil(4999.4999), fee half-up(0.4999)", 4_999, pct(1, "on_top"), 5_000, 4_999, 0, 1),
]

# The out-of-limit PRD example, pure function only (the JSON path refuses 99.99%).
EXTREME_DUE = ("C-FEE-1 extreme: deducted 99.99%, C £1,099.99 -> T £0.10, rounding £99.99", 109_999, ("percent", 9_999, "deducted"), (109_999, 10, 99_990, 9_999))

LIMIT = 100_000_000_000
# (label, C, fee, minimum, ok)
COMMIT_CASES = [
    ("TC-FEE-08 C = 0", 0, NONE, 0, False),
    ("TC-FEE-08 C negative", -1, NONE, 0, False),
    ("TC-FEE-08 C 1p, no fee", 1, NONE, 0, True),
    ("TC-FEE-08 D at the limit", LIMIT, NONE, 0, True),
    ("TC-FEE-08 C above the limit", LIMIT + 1, NONE, 0, False),
    ("TC-FEE-08 D above the limit: on top 4% of £1bn", LIMIT, pct(400, "on_top"), 0, False),
    ("TC-FEE-08 D above the limit by 1p: fixed 1p on top", LIMIT, fixed(1, "on_top"), 0, False),
    ("TC-FEE-08 D exactly the limit: fixed 1p on top of limit - 1p", LIMIT - 1, fixed(1, "on_top"), 0, True),
    ("TC-FEE-08 T = 0: fixed £250 deducted, C £250", 25_000, fixed(25_000, "deducted"), 0, False),
    ("TC-FEE-08 T = 0: deducted 50%, C 1p", 1, pct(5_000, "deducted"), 0, False),
    ("TC-FEE-08 T = 1: fixed £250 deducted, C £250.01", 25_001, fixed(25_000, "deducted"), 0, True),
    ("R-CMT-02 below the minimum", 99_999, NONE, 100_000, False),
    ("R-CMT-02 at the minimum", 100_000, NONE, 100_000, True),
    ("R-CMT-02 minimum compares with C, not T", 100_000, pct(400, "deducted"), 100_000, True),
]

ALLOC = 300_000 * POUND
# (label, config, payer, allocation, T, total T, stage, S', expected)
EXPECTED_CASES = [
    ("TC-FEE-11 live, first investor £10,000", config(), "investors", ALLOC, 1_000_000, 1_000_000, "live", 25_000, 975_000),
    ("TC-FEE-11 live, total T £400,000: denominator £400,000", config(), "investors", ALLOC, 1_000_000, 40_000_000, "live", 18_750, 981_250),
    ("TC-FEE-11 live, never below 0 (min £4,000 on a £1,000 SPV)", config(), "investors", 1_000 * POUND, 1_000 * POUND, 1_000 * POUND, "live", 400_000, 0),
    ("TC-FEE-11 closing A £60,000 of £100,000", config(), "investors", ALLOC, 6_000_000, 10_000_000, "closing", 240_000, 5_760_000),
    ("TC-FEE-11 closing B £40,000 of £100,000", config(), "investors", ALLOC, 4_000_000, 10_000_000, "closing", 160_000, 3_840_000),
    ("TC-FEE-11 closing A after C joins, £200,000", config(), "investors", ALLOC, 6_000_000, 20_000_000, "closing", 150_000, 5_850_000),
    ("TC-FEE-11 closing B after C joins", config(), "investors", ALLOC, 4_000_000, 20_000_000, "closing", 100_000, 3_900_000),
    ("TC-FEE-11 closing C £100,000", config(), "investors", ALLOC, 10_000_000, 20_000_000, "closing", 250_000, 9_750_000),
    ("TC-FEE-11 closing, only A left", config(), "investors", ALLOC, 6_000_000, 6_000_000, "closing", 400_000, 5_600_000),
    ("C-FEE-3 closing over-subscribed: fee on the allocation", config(), "investors", 100_000 * POUND, 10_000_000, 20_000_000, "closing", 200_000, 9_800_000),
    ("C-FEE-3 lead pays: S' 0", config(), "lead", ALLOC, 1_000_000, 1_000_000, "live", 0, 1_000_000),
    ("C-FEE-3 company pays: S' 0", config(), "company", ALLOC, 1_000_000, 1_000_000, "closing", 0, 1_000_000),
]

# (label, config, payer, allocation, min raise, T, least or None)
LEAST_CASES = [
    ("TC-FEE-21 T £10,000, no min raise: bound £4,000.01", config(), "investors", ALLOC, None, 1_000_000, 599_999),
    ("TC-FEE-21 T £10,000, min raise £100,000: bound £400.01", config(), "investors", ALLOC, 100_000 * POUND, 1_000_000, 959_999),
    ("TC-FEE-21 T £3,000, no min raise: no number", config(), "investors", ALLOC, None, 300_000, None),
    ("TC-FEE-21 T £4,000.01, no min raise: bound £4,000.01 = T, no number", config(), "investors", ALLOC, None, 400_001, None),
    ("TC-FEE-21 T £4,000.02: bound £4,000.01 < T, shows 1p", config(), "investors", ALLOC, None, 400_002, 1),
    ("TC-FEE-21 rounding: 2.5%, min 0, T £10,000 -> £9,749.99", config(low=0), "investors", ALLOC, None, 1_000_000, 974_999),
    ("TC-FEE-21 over-subscribed T £200,000, SPV £100,000: shown number before cut-back", config(), "investors", 100_000 * POUND, None, 20_000_000, 19_499_999),
    ("TC-FEE-21 surcharge raises the rate with B: take the top end", config(0, 0, 0, 1_000_000, 100), "investors", 10_000_000, None, 1_000_000, 990_999),
    ("C-FEE-3 interior turning point (cap at £1,000/10%) is the worst", config(1_000, 0, 100_000, 500_000, 100), "investors", 10_000_000, None, 100_000, 89_499),
    ("C-FEE-3 fractional turning point 10^7/3: fee 385000/3, worst 3,850 (ends alone give 3,000)", config(300, 0, 100_000, 500_000, 100), "investors", 10_000_000, None, 100_000, 96_149),
    ("C-FEE-3 min raise above the SPV size: range is a single point", config(), "investors", 1_000_000, 10_000_000, 1_000_000, 959_999),
    ("TC-FEE-21 lead pays: no line", config(), "lead", ALLOC, None, 1_000_000, None),
    ("TC-FEE-21 company pays: no line", config(), "company", ALLOC, None, 1_000_000, None),
]

# --- D4. lead_fee: (label, E, fee, f(E)); TC-FEE-17, TC-FEE-18 and the C-FEE-4 examples.
LEAD_FEE_CASES = [
    ("TC-FEE-17 4% on top, E £10,400: fee £400", 1_040_000, pct(400, "on_top"), 40_000),
    ("TC-FEE-17 4% on top, E £5,200: fee £200", 520_000, pct(400, "on_top"), 20_000),
    ("TC-FEE-17 4% on top, received £11,000 so E = D £10,400: fee £400", 1_040_000, pct(400, "on_top"), 40_000),
    ("TC-FEE-18 fixed £250, E £5,125: fee £250", 512_500, fixed(25_000, "on_top"), 25_000),
    ("TC-FEE-18 fixed £250, E £200: fee 0", 20_000, fixed(25_000, "on_top"), 0),
    ("C-FEE-4 fixed: E = F is still 0", 25_000, fixed(25_000, "deducted"), 0),
    ("C-FEE-4 fixed: E = F + 1p is F", 25_001, fixed(25_000, "deducted"), 25_000),
    ("4% deducted, E £10,000: fee £400", 1_000_000, pct(400, "deducted"), 40_000),
    ("4% deducted, E £333.33: T 31,999, fee half-up(1333.29) as TC-FEE-05", 33_333, pct(400, "deducted"), 1_333),
    ("4% on top, E = D £346.67 of TC-FEE-02: T floor(33333.65), fee half-up(1333.32)", 34_667, pct(400, "on_top"), 1_333),
    ("50% on top, E 2p: T floor(1.33) = 1, fee half-up(0.5) = 1", 2, pct(5_000, "on_top"), 1),
    ("4% on top, E 1p: T 0, fee 0", 1, pct(400, "on_top"), 0),
    ("E 0: fee 0", 0, pct(400, "on_top"), 0),
    ("no fee", 1_040_000, NONE, 0),
]

# scale_back: (label, allocation, [(id, T)], over or None, [scaled] or None)
SCALE_CASES = [
    ("TC-ALO-02 A, B £200,000, allocation £300,000: £150,000 each", 300_000 * POUND, [("A", 200_000 * POUND), ("B", 200_000 * POUND)], 100_000 * POUND, [150_000 * POUND, 150_000 * POUND]),
    ("TC-ALO-02 T total £297,600 under £300,000: nothing shown", 300_000 * POUND, [("A", 9_920_000), ("B", 9_920_000), ("C", 9_920_000)], None, None),
    ("total equal to allocation: nothing shown", 100, [("A", 60), ("B", 40)], None, None),
    ("ties by joining order: 10 split over 4, 4, 4 -> 4, 3, 3", 10, [("A", 4), ("B", 4), ("C", 4)], 2, [4, 3, 3]),
    ("largest remainder beats joining order: 11 over 3, 6, 6 (2.2, 4.4, 4.4) -> 2, 5, 4", 11, [("A", 3), ("B", 6), ("C", 6)], 4, [2, 5, 4]),
    ("remainders 0.6, 0.6, 0.8 for 2 pennies: C then A", 5, [("A", 3), ("B", 3), ("C", 4)], 5, [2, 1, 2]),
    ("T 0 keeps 0", 5, [("A", 0), ("B", 7), ("C", 3)], 5, [0, 4, 1]),
    ("allocation 0: all 0", 0, [("A", 5), ("B", 5)], 10, [0, 0]),
]

K = POUND * 1_000  # £1,000


def ev(kind, **fields):
    out = {"kind": kind}
    for key, value in fields.items():
        out[key] = str(value) if isinstance(value, int) and not isinstance(value, bool) else value
    return out


def rcv(i, pounds_k):
    return ev("receive", id=i, amount_minor=pounds_k * K)


def rel(receipt, pounds_k, basis="consent received"):
    return ev("release", receipt=receipt, amount_minor=pounds_k * K, basis=basis)


def appr(i, pounds_k):
    return ev("approve_refund", id=i, amount_minor=pounds_k * K)


def rec(refund, pounds_k, i=None):
    return ev("record_refund", refund=refund, id=i, actual_minor=pounds_k * K)


Y, NO = True, False


class Pence(int):
    """A row figure already in pence, not £1,000s."""

# money_sequence: (label, outcome, D, allocated cash as None or (amount, settled), [(event, (accepted, N, E, H, due or None))]), amounts in £1,000.
# needs_check is checked as N < 0 on every step.
SEQ_CASES = [
    (
        "C-FEE-4 / TC-FEE-22 release -> refund all -> new money is held",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 50), (Y, 50, 0, 50, 0)),
            (appr("x", 1), (NO, 50, 0, 50, 0)),  # nothing released: refund due 0
            (rel("a", 50), (Y, 50, 50, 0, 50)),
            (appr("r1", 50), (Y, 0, 0, 0, 0)),
            (rec("r1", 50), (Y, 0, 0, 0, 0)),
            (rcv("b", 10), (Y, 10, 0, 10, 0)),
        ],
    ),
    (
        "C-FEE-4 overpay refunded before rejection, then release",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 11), (Y, 11, 0, 11, 0)),
            (rec(None, 1, "pre"), (Y, 10, 0, 10, 0)),
            (rel("a", 10), (Y, 10, 10, 0, 10)),
        ],
    ),
    (
        "TC-FEE-22 approve £5,000, actual £10,000, then new money: H £5,000",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 10), (Y, 10, 0, 10, 0)),
            (rel("a", 10), (Y, 10, 10, 0, 10)),
            (appr("r", 5), (Y, 5, 5, 0, 5)),
            (rec("r", 10), (Y, 0, 0, 0, 0)),
            (rcv("b", 5), (Y, 5, 0, 5, 0)),
        ],
    ),
    (
        "TC-FEE-22 mistaken refund £2,000 without release, then release £8,000",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 10), (Y, 10, 0, 10, 0)),
            (rec(None, 2, "oops"), (Y, 8, 0, 8, 0)),
            (rel("a", 9), (NO, 8, 0, 8, 0)),  # more than H
            (rel("a", 8), (Y, 8, 8, 0, 8)),
        ],
    ),
    (
        "TC-FEE-22 two £5,000 released, duplicate reversed, new money: H £5,000",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 5), (Y, 5, 0, 5, 0)),
            (rcv("b", 5), (Y, 10, 0, 10, 0)),
            (rel("a", 5), (Y, 10, 5, 5, 5)),
            (rel("b", 5), (Y, 10, 10, 0, 10)),
            (ev("reverse", receipt="b"), (Y, 5, 5, 0, 5)),
            (rcv("c", 5), (Y, 10, 5, 5, 5)),
            (ev("restore", receipt="b"), (Y, 15, 5, 10, 5)),  # restored: new money, no release
            (ev("restore", receipt="b"), (NO, 15, 5, 10, 5)),
        ],
    ),
    (
        "TC-FEE-22 approve £10,000, actual £5,000: H 0",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 10), (Y, 10, 0, 10, 0)),
            (rel("a", 10), (Y, 10, 10, 0, 10)),
            (appr("r", 10), (Y, 0, 0, 0, 0)),
            (rec("r", 5), (Y, 5, 5, 0, 5)),
        ],
    ),
    (
        "TC-FEE-22 approved before rejection, actual £5,000 (recorded with no approval): H £5,000",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 10), (Y, 10, 0, 10, 0)),
            (rec(None, 5, "pre"), (Y, 5, 0, 5, 0)),
        ],
    ),
    (
        "TC-FEE-22 two released -> approve £10,000 -> reverse duplicate -> new money -> cancel approval: H £5,000",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 5), (Y, 5, 0, 5, 0)),
            (rcv("b", 5), (Y, 10, 0, 10, 0)),
            (rel("a", 5), (Y, 10, 5, 5, 5)),
            (rel("b", 5), (Y, 10, 10, 0, 10)),
            (appr("r", 10), (Y, 0, 0, 0, 0)),
            (ev("reverse", receipt="b"), (Y, -5, 0, 0, None)),  # occupation cut to £5,000 from the approval
            (appr("x", 1), (NO, -5, 0, 0, None)),  # N < 0
            (rcv("c", 5), (Y, 0, 0, 0, 0)),
            (ev("cancel_refund", refund="r", recall_evidence=None), (Y, 10, 5, 5, 5)),
        ],
    ),
    (
        "TC-FEE-22 same, cancel approval before the new money: H £5,000",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 5), (Y, 5, 0, 5, 0)),
            (rcv("b", 5), (Y, 10, 0, 10, 0)),
            (rel("a", 5), (Y, 10, 5, 5, 5)),
            (rel("b", 5), (Y, 10, 10, 0, 10)),
            (appr("r", 10), (Y, 0, 0, 0, 0)),
            (ev("reverse", receipt="b"), (Y, -5, 0, 0, None)),
            (ev("cancel_refund", refund="r", recall_evidence=None), (Y, 5, 5, 0, 5)),
            (rcv("c", 5), (Y, 10, 5, 5, 5)),
        ],
    ),
    (
        "TC-FEE-22 two released and refunded -> new £10,000 -> reverse duplicate (cut from recorded) -> release £5,000",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 5), (Y, 5, 0, 5, 0)),
            (rcv("b", 5), (Y, 10, 0, 10, 0)),
            (rel("a", 5), (Y, 10, 5, 5, 5)),
            (rel("b", 5), (Y, 10, 10, 0, 10)),
            (appr("r", 10), (Y, 0, 0, 0, 0)),
            (rec("r", 10), (Y, 0, 0, 0, 0)),
            (rcv("c", 10), (Y, 10, 0, 10, 0)),
            (ev("reverse", receipt="b"), (Y, 5, 0, 5, 0)),
            (rel("c", 5), (Y, 5, 5, 0, 5)),
        ],
    ),
    (
        "TC-FEE-22 cut order: approval not sent loses its occupation before the recorded refund",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 5), (Y, 5, 0, 5, 0)),
            (rcv("b", 5), (Y, 10, 0, 10, 0)),
            (rel("a", 5), (Y, 10, 5, 5, 5)),
            (rel("b", 5), (Y, 10, 10, 0, 10)),
            (appr("r1", 5), (Y, 5, 5, 0, 5)),
            (rec("r1", 5), (Y, 5, 5, 0, 5)),
            (appr("r2", 5), (Y, 0, 0, 0, 0)),
            (rcv("c", 5), (Y, 5, 0, 5, 0)),
            (ev("reverse", receipt="b"), (Y, 0, 0, 0, 0)),
            (ev("cancel_refund", refund="r2", recall_evidence=None), (Y, 5, 0, 5, 0)),  # the wrong order would give H 0
        ],
    ),
    (
        "TC-FEE-22 release, move the whole receipt out, new money is held",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 10), (Y, 10, 0, 10, 0)),
            (ev("move_out", receipt="a", amount_minor=10 * K), (NO, 10, 0, 10, 0)),  # held money cannot move
            (rel("a", 10), (Y, 10, 10, 0, 10)),
            (ev("move_out", receipt="a", amount_minor=10 * K), (Y, 0, 0, 0, 0)),
            (rcv("b", 10), (Y, 10, 0, 10, 0)),
        ],
    ),
    (
        "R-KYC-02.1 partial move: released part first, bounded by the release",
        "rejected_kyc", 0, None,
        [
            (rcv("a", 10), (Y, 10, 0, 10, 0)),
            (rel("a", 4), (Y, 10, 4, 6, 4)),
            (ev("move_out", receipt="a", amount_minor=5 * K), (NO, 10, 4, 6, 4)),
            (ev("move_out", receipt="a", amount_minor=3 * K), (Y, 7, 1, 6, 1)),
            (rel("a", 2, basis="  "), (NO, 7, 1, 6, 1)),  # blank basis
            (rel("a", 6), (Y, 7, 7, 0, 7)),
            (rel("a", 1), (NO, 7, 7, 0, 7)),  # nothing left unreleased, and H 0
        ],
    ),
    (
        "TC-FEE-19 withdrawn £10,000: E 0, refund due £10,000, 0 after the refund; reversal after it -> needs check",
        "withdrawn", 10 * K, None,
        [
            (rcv("a", 10), (Y, 10, 0, 0, 10)),
            (rel("a", 1), (NO, 10, 0, 0, 10)),  # release only for rejected_kyc
            (appr("r", 11), (NO, 10, 0, 0, 10)),  # above the refund due
            (appr("r", 10), (Y, 0, 0, 0, 0)),
            (ev("send_refund", refund="r"), (Y, 0, 0, 0, 0)),
            (rec("r", 10), (Y, 0, 0, 0, 0)),
            (ev("reverse", receipt="a"), (Y, -10, 0, 0, None)),
            (ev("move_out", receipt="a", amount_minor=1), (NO, -10, 0, 0, None)),
        ],
    ),
    (
        "TC-FEE-19 one refund obligation: overpay, withdraw, partial refund, late money",
        "withdrawn", 10 * K, None,
        [
            (rcv("a", 11), (Y, 11, 0, 0, 11)),
            (appr("r1", 1), (Y, 10, 0, 0, 10)),
            (appr("r2", 4), (NO, 10, 0, 0, 10)),  # one in flight already
            (rec("r1", 1), (Y, 10, 0, 0, 10)),
            (appr("r2", 4), (Y, 6, 0, 0, 6)),
            (rec("r2", 4), (Y, 6, 0, 0, 6)),
            (rcv("b", 2), (Y, 8, 0, 0, 8)),
        ],
    ),
    (
        "TC-FEE-17 active 4% on top D £10,400, received £11,000: refund due £600",
        "active", 1_040_000, None,
        [
            (ev("receive", id="a", amount_minor=1_100_000), (Y, 11, 0, 0, Pence(60_000))),
        ],
    ),
    (
        "TC-FEE-23 in flight: approve £1,000 -> N £10,000; cancel; sent refund cancels only with evidence",
        "active", 10 * K, None,
        [
            (rcv("a", 11), (Y, 11, 0, 0, 1)),
            (appr("r1", 1), (Y, 10, 0, 0, 0)),
            (ev("cancel_refund", refund="r1", recall_evidence=None), (Y, 11, 0, 0, 1)),
            (ev("send_refund", refund="r1"), (NO, 11, 0, 0, 1)),  # cancelled, not approved
            (appr("r2", 1), (Y, 10, 0, 0, 0)),
            (ev("send_refund", refund="r2"), (Y, 10, 0, 0, 0)),
            (ev("send_refund", refund="r2"), (NO, 10, 0, 0, 0)),
            (ev("cancel_refund", refund="r2", recall_evidence=None), (NO, 10, 0, 0, 0)),
            (ev("cancel_refund", refund="r2", recall_evidence=" "), (NO, 10, 0, 0, 0)),
            (ev("cancel_refund", refund="r2", recall_evidence="bank recall ref 123"), (Y, 11, 0, 0, 1)),
            (rec("r2", 1), (NO, 11, 0, 0, 1)),  # cancelled refunds cannot be recorded
        ],
    ),
    (
        "R-OPS-05 recorded above the approval and with no approval: never refused for the amount",
        "active", 10 * K, None,
        [
            (rcv("a", 11), (Y, 11, 0, 0, 1)),
            (appr("r1", 1), (Y, 10, 0, 0, 0)),
            (rec("r1", 3), (Y, 8, 0, 0, 0)),
            (rec(None, 0, "z"), (NO, 8, 0, 0, 0)),  # actual must be at least 1
            (rec(None, 9, "u"), (Y, -1, 0, 0, None)),
        ],
    ),
    (
        "C-FEE-4 over-subscribed: allocated cash £100,000 of N £200,000",
        "active", 200 * K, (100 * K, True),
        [
            (rcv("a", 200), (Y, 200, 0, 0, 100)),
            (appr("r", 101), (NO, 200, 0, 0, 100)),
            (ev("move_out", receipt="a", amount_minor=101 * K), (NO, 200, 0, 0, 100)),
            (ev("move_out", receipt="a", amount_minor=40 * K), (Y, 160, 0, 0, 60)),
            (appr("r", 60), (Y, 100, 0, 0, 0)),
        ],
    ),
    (
        # N 120, D 100: E 100. Allocated 60: refund due 120 - 60 = 60. Not settled: approval at most N - E - H = 20.
        "C-FEE-4 / R-OPS-04 confirmed, not settled: approval only the overpayment, move_out up to N - allocated",
        "active", 100 * K, (60 * K, False),
        [
            (rcv("a", 120), (Y, 120, 0, 0, 60)),
            (appr("x", 21), (NO, 120, 0, 0, 60)),
            (appr("r", 20), (Y, 100, 0, 0, 40)),
            (ev("move_out", receipt="a", amount_minor=41 * K), (NO, 100, 0, 0, 40)),
            (ev("move_out", receipt="a", amount_minor=40 * K), (Y, 60, 0, 0, 0)),
        ],
    ),
    (
        # N 100 = D: E 100, N - E - H = 0, refund due 100 - 60 = 40. Nothing can be approved before settled.
        "C-FEE-4 confirmed, not settled, no overpayment: approval capped at 0",
        "active", 100 * K, (60 * K, False),
        [
            (rcv("a", 100), (Y, 100, 0, 0, 40)),
            (ev("approve_refund", id="x", amount_minor=1), (NO, 100, 0, 0, 40)),
        ],
    ),
    (
        # Same money as above, settled: the scale-back part is approved too, up to the refund due 60.
        "C-FEE-4 settled: approval up to the refund due N - allocated - H",
        "active", 100 * K, (60 * K, True),
        [
            (rcv("a", 120), (Y, 120, 0, 0, 60)),
            (appr("x", 61), (NO, 120, 0, 0, 60)),
            (appr("r", 60), (Y, 60, 0, 0, 0)),
        ],
    ),
    (
        "acceptance edges: duplicate receipt id, zero amount, unknown receipt",
        "deal_cancelled", 10 * K, None,
        [
            (rcv("a", 5), (Y, 5, 0, 0, 5)),
            (rcv("a", 5), (NO, 5, 0, 0, 5)),
            (ev("receive", id="b", amount_minor=0), (NO, 5, 0, 0, 5)),
            (ev("reverse", receipt="zz"), (NO, 5, 0, 0, 5)),
            (ev("restore", receipt="a"), (NO, 5, 0, 0, 5)),
            (ev("move_out", receipt="a", amount_minor=6 * K), (NO, 5, 0, 0, 5)),
            (ev("move_out", receipt="a", amount_minor=0), (NO, 5, 0, 0, 5)),
            (ev("move_out", receipt="a", amount_minor=5 * K), (Y, 0, 0, 0, 0)),
            (ev("move_out", receipt="a", amount_minor=1), (NO, 0, 0, 0, 0)),
        ],
    ),
]

failures = 0


# statement_match (R-OPS-07, C-REC-1, C-REC-2), worked by hand from the spec.
NW = ("p1", "NW-7K2M9Q", "GBP")
AB = ("p2", "AB CD1234", "GBP")
NW_EUR = ("p1", "NW-7K2M9Q", "EUR")
MATCH_CASES = [
    # label, account, row currency, memo, holders, expected (kind/reason, participation)
    ("C-REC-2 lower case with a space", "GBP", None, "nw 7k2m9q", [NW, AB], ("match", "p1")),
    ("C-REC-2 hyphen and trailing word", "GBP", None, "NW-7K2M9Q SPV", [NW, AB], ("match", "p1")),
    ("C-REC-2 punctuation around", "GBP", None, "Payment/NW.7K2M9Q!", [NW, AB], ("match", "p1")),
    ("C-REC-2 control character separates", "GBP", None, "NW\t7K2M9Q", [NW], ("match", "p1")),
    ("C-REC-2 one part, no separator", "GBP", None, "NW7K2M9Q", [NW], ("match", "p1")),
    ("R-REC-03.2 extra digit in the same part", "GBP", None, "NW7K2M9Q1", [NW], ("no_match", None)),
    ("R-REC-03.2 extra digit after hyphen form", "GBP", None, "NW-7K2M9Q1", [NW], ("no_match", None)),
    ("R-REC-03.2 extra leading character", "GBP", None, "XNW-7K2M9Q", [NW], ("no_match", None)),
    ("C-REC-2 E-acute belongs to the part", "GBP", None, "NW-7K2M9QÉ", [NW], ("no_match", None)),
    ("C-REC-2 E-acute after a space is its own part", "GBP", None, "NW-7K2M9Q É", [NW], ("match", "p1")),
    ("C-REC-1 en dash is not a separator", "GBP", None, "NW–7K2M9Q", [NW], ("no_match", None)),
    ("C-REC-1 non-ASCII digit is not 0-9", "GBP", None, "NW-٧K2M9Q", [("p1", "NW-7K2M9Q", "GBP")], ("no_match", None)),
    ("C-REC-1 no case folding beyond a-z", "GBP", None, "é001", [("p1", "É001", "GBP")], ("no_match", None)),
    ("C-REC-1 non-ASCII matches itself", "GBP", None, "ref É001", [("p1", "É001", "GBP")], ("match", "p1")),
    ("C-REC-2 three neighbouring parts", "GBP", None, "N W 7K2M9Q", [NW], ("match", "p1")),
    ("C-REC-2 three parts in the middle", "GBP", None, "from N-W/7K2M9Q spv", [NW], ("match", "p1")),
    ("C-REC-2 four parts never match", "GBP", None, "N W 7K2M9 Q", [NW], ("no_match", None)),
    ("C-REC-2 parts must be neighbours", "GBP", None, "NW x 7K2M9Q", [NW], ("no_match", None)),
    ("C-REC-2 two holders match", "GBP", None, "NW7K2M9Q AB CD1234", [NW, AB], ("several", None)),
    ("C-REC-2 several before deal currency", "GBP", None, "NW7K2M9Q AB CD1234", [NW_EUR, AB], ("several", None)),
    ("C-REC-2 second holder alone", "GBP", None, "ab-cd-1234", [NW, AB], ("match", "p2")),
    ("blank memo", "GBP", None, "", [NW, AB], ("no_match", None)),
    ("memo of separators only", "GBP", None, " -/. ", [NW, AB], ("no_match", None)),
    ("reference normalising to empty matches nothing", "GBP", None, "--", [("p1", "--", "GBP")], ("no_match", None)),
    ("no holders", "GBP", None, "NW7K2M9Q", [], ("no_match", None)),
    ("currency column equal, case-insensitive", "GBP", "gbp", "NW7K2M9Q", [NW], ("match", "p1")),
    ("currency column mixed case", "GBP", "Gbp", "NW7K2M9Q", [NW], ("match", "p1")),
    ("currency column differs", "GBP", "EUR", "NW7K2M9Q", [NW], ("currency_column", None)),
    ("currency column checked first (no match anyway)", "GBP", "eur", "nothing", [NW], ("currency_column", None)),
    ("currency column checked first (several)", "GBP", "EUR", "NW7K2M9Q AB CD1234", [NW, AB], ("currency_column", None)),
    ("currency column full-width letters differ", "GBP", "ＧＢＰ", "NW7K2M9Q", [NW], ("currency_column", None)),
    ("TC-OPS-06 GBP account, EUR deal", "GBP", None, "NW7K2M9Q", [NW_EUR], ("deal_currency", None)),
    ("TC-OPS-06 GBP column, EUR deal", "GBP", "GBP", "NW7K2M9Q", [NW_EUR, AB], ("deal_currency", None)),
]


def check(label, actual, expected):
    global failures
    ok = actual == expected
    failures += 0 if ok else 1
    print(f"{'PASS' if ok else 'FAIL'}  {label}: got {actual}, expected {expected}")


def as_json_config(cfg):
    return {
        "rate_bps": cfg["rate_bps"],
        "min_minor": str(cfg["min_minor"]),
        "max_minor": str(cfg["max_minor"]),
        "surcharge_threshold_minor": str(cfg["surcharge_threshold_minor"]),
        "surcharge_bps": cfg["surcharge_bps"],
    }


def check_rejected(label, document):
    """Malformed input must raise, not produce a number."""
    try:
        result = oracle.run(oracle.parse(document))
    except oracle.BadInput:
        check(label, "rejected", "rejected")
    else:
        check(label, result, "rejected")


# --- D5: closing and the allocation hand-off (C-FEE-1..3, PRD §5.7, Goten C-ALL-4/5/6/9b, format v1)

VECTORS = pathlib.Path(__file__).resolve().parents[2] / "fixtures" / "goten" / "allocation-handoff-v1.vectors.json"

OWN_FEE_CASES = [
    # (label, T, link fee, own fee)
    ("own fee: none", 1_000_000, NONE, 0),
    ("own fee: fixed £250 on top", 1_000_000, fixed(25_000, "on_top"), 25_000),
    ("own fee: fixed £250 taken from the payment", 975_000, fixed(25_000, "deducted"), 25_000),
    ("C-FEE-1 4% on top, T £10,000 -> £400", 1_000_000, pct(400, "on_top"), 40_000),
    ("C-FEE-1 4% on top, T £333.33 -> half-up(13.3332) £13.33", 33_333, pct(400, "on_top"), 1_333),
    ("TC-FEE-20 4% on top, T £1,000.01 -> £40.00", 100_001, pct(400, "on_top"), 4_000),
    ("C-FEE-1 4% deducted, T £9,600 -> 9,600 x 0.04 / 0.96 = £400", 960_000, pct(400, "deducted"), 40_000),
    ("C-FEE-1 4% deducted, T £319.99 -> half-up(13.3329) £13.33", 31_999, pct(400, "deducted"), 1_333),
    ("TC-J-45 B 4% deducted, T £96,000 -> £4,000", 9_600_000, pct(400, "deducted"), 400_000),
    ("own fee half-up: 50% on top of 1p is 0.5 -> 1", 1, pct(5_000, "on_top"), 1),
    ("own fee half-up: 50% on top of 3p is 1.5 -> 2", 3, pct(5_000, "on_top"), 2),
    ("own fee: 50% deducted of 1p is 1 x 0.5 / 0.5 = 1", 1, pct(5_000, "deducted"), 1),
    ("own fee: 1bp on top of 4,999p is 0.4999 -> 0", 4_999, pct(1, "on_top"), 0),
    ("own fee: 1bp on top of 5,000p is exactly 0.5 -> 1", 5_000, pct(1, "on_top"), 1),
    ("own fee: 1bp deducted of 9,999p is 9,999/9,999 = 1 exactly", 9_999, pct(1, "deducted"), 1),
    ("own fee: 1bp deducted of 4,999p is 0.49995 -> 0", 4_999, pct(1, "deducted"), 0),
]

FIXED_FEE = config(rate=0, low=1_000, high=1_000, surcharge=0)  # a flat £10 platform fee, rate 0


def flat(minor):
    """A platform fee of exactly `minor` whatever B is (rate 0, min = max)."""
    return config(rate=0, low=minor, high=minor, surcharge=0)


FINAL_FEE_CASES = [
    # (label, config or None, payer, [(id, T)], expected): expected is ("ok", fee, [S...]) or (blocked, [ids])
    ("TC-FEE-14 C-ALL-9b mixed links: B £196,000, fee £4,900 -> S £2,500 and £2,400", config(), "investors",
     [("A", 10_000_000), ("B", 9_600_000)], ("ok", 490_000, [250_000, 240_000])),
    ("TC-FEE-13 three equal T, £10 fee: 333.33 each, the penny to the first", FIXED_FEE, "investors",
     [("a", 100_000), ("b", 100_000), ("c", 100_000)], ("ok", 1_000, [334, 333, 333])),
    ("TC-FEE-13 two pennies over three equal T go to the first two", flat(2_000), "investors",
     [("a", 300_000), ("b", 300_000), ("c", 300_000)], ("ok", 2_000, [667, 667, 666])),
    ("largest remainder beats joining order: 7p over T 1:2:1 -> 1.75, 3.5, 1.75 -> 2, 3, 2", flat(7), "investors",
     [("a", 10_000), ("b", 20_000), ("c", 10_000)], ("ok", 7, [2, 3, 2])),
    ("equal remainders, the earlier wins: 1p over T 1:1 -> 1, 0", flat(1), "investors", [("a", 500), ("b", 500)], ("ok", 1, [1, 0])),
    ("TC-FEE-16 over-subscribed: B is the scaled-back £100,000, fee £4,000", config(), "investors", [("a", 10_000_000)], ("ok", 400_000, [400_000])),
    ("C-FEE-3 closing example A £60,000 B £40,000: fee £4,000 -> £2,400 and £1,600", config(), "investors",
     [("A", 6_000_000), ("B", 4_000_000)], ("ok", 400_000, [240_000, 160_000])),
    ("C-FEE-3 A, B and C: fee £5,000 -> £1,500, £1,000, £2,500", config(), "investors",
     [("A", 6_000_000), ("B", 4_000_000), ("C", 10_000_000)], ("ok", 500_000, [150_000, 100_000, 250_000])),
    ("C-FEE-3 B and C leave: A alone carries £4,000", config(), "investors", [("A", 6_000_000)], ("ok", 400_000, [400_000])),
    ("TC-FEE-15 fee above B: £4,000 minimum over B £3,000 blocks everyone", config(), "investors",
     [("a", 100_000), ("b", 200_000)], ("platform-fee-exceeds", ["a", "b"])),
    ("TC-FEE-15 S >= T after the split: 2p over three 1p people -> S 1, 1, 0; first two blocked", flat(2), "investors",
     [("a", 1), ("b", 1), ("c", 1)], ("platform-fee-exceeds", ["a", "b"])),
    ("TC-FEE-15 fee exactly B: every S equals its T, all blocked", flat(400_000), "investors",
     [("a", 100_000), ("b", 300_000)], ("platform-fee-exceeds", ["a", "b"])),
    ("3p over 2p + 2p: 1.5, 1.5 -> 2, 1; only the first has S >= T", flat(3), "investors",
     [("a", 2), ("b", 2)], ("platform-fee-exceeds", ["a"])),
    ("TC-FEE-15 B = 0: no participants, nothing divided", config(), "investors", [], ("no-participants", [])),
    ("no participants, company payer", config(), "company", [], ("no-participants", [])),
    ("no participants, lead payer", None, "lead", [], ("no-participants", [])),
    ("company pays: shares all 0, fee £4,900", config(), "company", [("A", 10_000_000), ("B", 9_600_000)], ("ok", 490_000, [0, 0])),
    ("company pays and the fee is above B: company-fees-exceed, no ids", config(), "company", [("a", 100_000)], ("company-fees-exceed", [])),
    ("company pays and the fee equals B: not above, allowed", flat(100_000), "company", [("a", 100_000)], ("ok", 100_000, [0])),
    ("lead pays: never blocked even when the fee is above B", config(), "lead", [("a", 100_000)], ("ok", 400_000, [0])),
    ("no platform fee: fee 0, shares 0", None, "investors", [("a", 1), ("b", 5)], ("ok", 0, [0, 0])),
    ("cap and surcharge at close: B £6,000,000 -> £21,000 split 1:2", config(), "investors",
     [("a", 200_000_000), ("b", 400_000_000)], ("ok", 2_100_000, [700_000, 1_400_000])),
]

MICRO_CASES = [
    # (label, I, price micros, micro shares)
    ("format §1 example: I £9,750 at £1.25 -> 7,800 shares", 975_000, 1_250_000, 7_800_000_000),
    ("TC-J-45 A: I £97,500 at £1 -> 97,500 shares", 9_750_000, 1_000_000, 97_500_000_000),
    ("TC-J-45 B: I £93,600 at £1 -> 93,600 shares", 9_360_000, 1_000_000, 93_600_000_000),
    ("TC-DRF-02a price £0.015: £1 -> 66.666666 shares (floor)", 100, 15_000, 66_666_666),
    ("price 3 micros, 1p -> 3,333.333333 shares (floor)", 1, 3, 3_333_333_333),
    ("I = 0 -> 0", 0, 1_250_000, 0),
    ("1p at £1 -> 0.01 share exactly", 1, 1_000_000, 10_000),
    ("1p at £3 -> 0.003333 share (floor)", 1, 3_000_000, 3_333),
]

ROSTER_CASES = [
    # (label, fee, carry, refunded, outcome, (mode, rate, fixed, carry, refunded, refund_only))
    ("TC-IO-10 no cash fee: on_top, rate and fixed empty", NONE, 2_000, 0, "active", ("on_top", "", "", "20.00", "0.00", "")),
    ("TC-IO-10 4% on top", pct(400, "on_top"), 0, 0, "active", ("on_top", "4.00", "", "0.00", "0.00", "")),
    ("TC-IO-10 2.5% deducted", pct(250, "deducted"), 2_500, 0, "active", ("deducted", "2.50", "", "25.00", "0.00", "")),
    ("TC-IO-10 fixed £250 deducted", fixed(25_000, "deducted"), 10_000, 0, "active", ("deducted", "", "250.00", "100.00", "0.00", "")),
    ("TC-IO-10 fixed £0.05 on top, carry 0.01%", fixed(5, "on_top"), 1, 0, "active", ("on_top", "", "0.05", "0.01", "0.00", "")),
    ("TC-IO-06 refunded £1,000 (recorded plus in flight)", NONE, 0, 100_000, "active", ("on_top", "", "", "0.00", "1000.00", "")),
    ("TC-IO-10 withdrawn -> refund_only withdrawn", NONE, 0, 5, "withdrawn", ("on_top", "", "", "0.00", "0.05", "withdrawn")),
    ("TC-IO-10 removed -> closed", NONE, 0, 0, "removed", ("on_top", "", "", "0.00", "0.00", "closed")),
    ("TC-IO-10 rejected_kyc -> closed", pct(1, "on_top"), 15, 0, "rejected_kyc", ("on_top", "0.01", "", "0.15", "0.00", "closed")),
    ("TC-IO-10 excluded_at_close -> closed", NONE, 0, 0, "excluded_at_close", ("on_top", "", "", "0.00", "0.00", "closed")),
    ("TC-IO-10 deal_cancelled -> closed", NONE, 0, 0, "deal_cancelled", ("on_top", "", "", "0.00", "0.00", "closed")),
]


def person(pid, seq, outcome="active", c=1_000_000, d=None, n=None, fee=NONE, carry=0, referenced=True, allocates=None, scheme="none", name=None, email=None):
    d = c if d is None else d
    return {
        "id": pid,
        "join_seq": seq,
        "outcome": outcome,
        "referenced": referenced,
        "allocates": outcome == "active" if allocates is None else allocates,
        "fee": fee,
        "carry_bps": carry,
        "commitment_minor": str(c),
        "due_minor": str(d),
        "held_minor": str(d if n is None else n),
        "scheme": scheme,
        "name": f"Investor {pid}" if name is None else name,
        "email": email,
    }


def deal(currency="GBP", instrument="equity", price=1_250_000, placeholder=False, cap=None, minimum=0, cfg=None, payer="investors"):
    return {
        "currency": currency,
        "instrument": instrument,
        "share_price_micros": None if price is None else str(price),
        "price_placeholder": placeholder,
        "cap_minor": None if cap is None else str(cap),
        "minimum_minor": str(minimum),
        "config": None if cfg is None else as_json_config(cfg),
        "payer": payer,
    }


def run_projection(deal_, people):
    return oracle.run_case({"id": "p", "op": "projection", "deal": deal_, "people": people})


# Scenario S2 (worked by hand): equity at £1.25, 2.5% with no minimum, company pays.
#   p4 joins 1st: 4% on top, C £1,000, D = N = £1,040 -> T £1,000, own fee £40, refund 0, I £1,000, 800 shares.
#   p2 joins 2nd: withdrawn -> refund_withdrawn.
#   p3 joins 3rd: no fee, C £500, N 0 -> allocation_amount 0, excluded no-funds, refund 0.
#   p1 joins 4th: 4% on top, C £1,000.01, D = ceil(1,040.0104) = £1,040.02 = N -> T £1,000.01, own fee
#      half-up(40.0004) = £40.00, refund 1p, I £1,000.01, floor(100001 x 8000) = 800,008,000 micro shares.
#   p5: active but never sent a reference -> not in the request.
#   B = £2,000.01, fee half-up(50.00025) = £50.00 (no surcharge below £5m); company_fees £50, wire £2,000.01 - £50 = £1,950.01.
S2_CFG = config(low=0)
S2_DEAL = deal(cfg=S2_CFG, payer="company")
S2_PEOPLE = [
    person("p1", 40, c=100_001, d=104_002, fee=pct(400, "on_top"), carry=2_000, email="p1@example.com"),
    person("p2", 20, outcome="withdrawn", n=0, email=""),
    person("p3", 30, c=50_000, n=0, scheme="eis"),
    person("p4", 10, c=100_000, d=104_000, fee=pct(400, "on_top"), scheme="seis"),
    person("p5", 50, referenced=False, allocates=False),
]
S2_PARTICIPANTS = [
    {"id": "p4", "order": "1", "status": "active", "decision": "allocate",
     "terms": {"fee_mode": "on_top", "fee": {"kind": "rate", "rate_bps": "400"}, "carry_bps": "0"},
     "commitment": "100000", "cash_due": "104000", "allocation_amount": "104000", "scheme": "SEIS"},
    {"id": "p2", "order": "2", "status": "withdrawn", "decision": "refund_withdrawn"},
    {"id": "p3", "order": "3", "status": "active", "decision": "allocate",
     "terms": {"fee_mode": "on_top", "fee": None, "carry_bps": "0"},
     "commitment": "50000", "cash_due": "50000", "allocation_amount": "0", "scheme": "EIS"},
    {"id": "p1", "order": "4", "status": "active", "decision": "allocate",
     "terms": {"fee_mode": "on_top", "fee": {"kind": "rate", "rate_bps": "400"}, "carry_bps": "2000"},
     "commitment": "100001", "cash_due": "104002", "allocation_amount": "104002", "scheme": "none"},
]
S2_PROJECTION = {
    "currency": "GBP", "instrument": "equity", "share_price_micros": "1250000", "minimum": "0",
    "platform_fee": {"rate_bps": "250", "minimum": "0", "maximum": "2000000", "add_on_threshold": "500000000", "add_on_rate_bps": "10", "payer": "company"},
    "deal_fees": [], "participants": S2_PARTICIPANTS,
}
S2_BOOKKEEPING = {"participants": [
    {"id": "p4", "name": "Investor p4", "money_held": "104000"},
    {"id": "p2", "name": "Investor p2", "money_held": "0"},
    {"id": "p3", "name": "Investor p3", "money_held": "0"},
    {"id": "p1", "name": "Investor p1", "email": "p1@example.com", "money_held": "104002"},
]}
S2_RESULT = {
    "format": "goten.allocation-result/1", "handoff_id": "ho_S2", "engine": "goten-rules/0.9", "projection_hash": None,
    "can_close": True, "blockers": [],
    "participants": [
        {"id": "p4", "allocated": True, "exclusion": None, "target": "100000", "own_fee": "4000", "platform_fee_share": "0",
         "invested": "100000", "refund": "0", "micro_shares": "800000000"},
        {"id": "p2", "allocated": False, "exclusion": "not-in-allocation"},
        {"id": "p3", "allocated": False, "exclusion": "no-funds", "refund": "0"},
        {"id": "p1", "allocated": True, "exclusion": None, "target": "100001", "own_fee": "4000", "platform_fee_share": "0",
         "invested": "100001", "refund": "1", "micro_shares": "800008000"},
    ],
    "totals": {"received": "208002", "invested": "200001", "investor_fees": "8000", "platform_fee": "5000", "platform_fee_payer": "company",
               "refunds": "1", "company_fees": "5000", "lead_invoice": "0", "wire": "195001"},
    "deal_fees": [],
}
S2_CASH_USED = ["104000", "0", "0", "104001"]

# Scenario S3: convertible (no shares), no platform fee, one person, fixed £250 taken from the payment:
#   C = D = N = £10,000 -> T £9,750, own fee £250, I £9,750; wire £9,750.
S3_DEAL = deal(instrument="convertible", price=None)
S3_PEOPLE = [person("q1", 1, c=1_000_000, fee=fixed(25_000, "deducted"), carry=1_500)]
S3_RESULT = {
    "format": "goten.allocation-result/1", "handoff_id": "ho_S3", "engine": "goten-rules/0.9", "projection_hash": None,
    "can_close": True, "blockers": [],
    "participants": [{"id": "q1", "allocated": True, "exclusion": None, "target": "975000", "own_fee": "25000", "platform_fee_share": "0",
                      "invested": "975000", "refund": "0"}],
    "totals": {"received": "1000000", "invested": "975000", "investor_fees": "25000", "refunds": "0", "company_fees": "0", "lead_invoice": "0", "wire": "975000"},
    "deal_fees": [],
}


def read(projection, result_text, handoff_id, engine="goten-rules/0.9"):
    return oracle.run_case({"id": "r", "op": "read_result", "projection": projection, "handoff_id": handoff_id, "engine": engine, "result_text": result_text})


def mutated(base, change):
    doc = json.loads(json.dumps(base))
    change(doc)
    return doc


def setter(path, value):
    """A change that sets doc[path...] = value (a value of DELETE removes the key)."""

    def change(doc):
        target = doc
        for key in path[:-1]:
            target = target[key]
        if value is DELETE:
            del target[path[-1]]
        else:
            target[path[-1]] = value

    return change


DELETE = object()


def check_d5():
    for label, t, fee, expected in OWN_FEE_CASES:
        check(label, oracle.run_case({"id": "o", "op": "own_fee", "target_minor": str(t), "fee": fee}), {"id": "o", "fee_minor": str(expected)})
    check_rejected("own_fee T 0", '{"cases":[{"id":"x","op":"own_fee","target_minor":"0","fee":{"kind":"none"}}]}')

    for label, cfg, payer, people, expected in FINAL_FEE_CASES:
        case = {"id": "f", "op": "final_platform_fee", "config": None if cfg is None else as_json_config(cfg), "payer": payer,
                "people": [{"id": i, "target_minor": str(t)} for i, t in people]}
        if expected[0] == "ok":
            want = {"id": "f", "blocked": None, "fee_minor": str(expected[1]), "shares": [str(s) for s in expected[2]]}
            check(label + " (shares sum to the fee)", sum(expected[2]) == (expected[1] if payer == "investors" else 0), True)
        else:
            want = {"id": "f", "blocked": expected[0], "ids": expected[1]}
        check(label, oracle.run_case(case), want)
    check_rejected("final_platform_fee with T 0", '{"cases":[{"id":"x","op":"final_platform_fee","config":null,"payer":"lead","people":[{"id":"a","target_minor":"0"}]}]}')
    check_rejected(
        "final_platform_fee with invalid config",
        '{"cases":[{"id":"x","op":"final_platform_fee","config":' + json.dumps(as_json_config(config(low=2, high=1))) + ',"payer":"lead","people":[]}]}',
    )

    for label, i, price, expected in MICRO_CASES:
        check(label, oracle.run_case({"id": "m", "op": "micro_shares", "invested_minor": str(i), "price_micros": str(price)}), {"id": "m", "micro_shares": str(expected)})
    check_rejected("micro_shares price 0", '{"cases":[{"id":"x","op":"micro_shares","invested_minor":"1","price_micros":"0"}]}')

    for label, fee, carry, refunded, outcome, cells in ROSTER_CASES:
        case = {"id": "c", "op": "roster_row", "due_minor": "1040000", "fee": fee, "carry_bps": carry, "refunded_minor": str(refunded), "outcome": outcome}
        keys = ("own_fee_mode", "own_fee_rate", "own_fee_fixed", "carry", "refunded", "refund_only")
        check(label, oracle.run_case(case), {"id": "c", **dict(zip(keys, cells))})
    check_rejected("roster_row carry above 10000", '{"cases":[{"id":"x","op":"roster_row","due_minor":"1","fee":{"kind":"none"},"carry_bps":10001,"refunded_minor":"0","outcome":"active"}]}')

    # --- canonical vectors (format §4): bytes and hash, from the shared file
    vectors = json.loads(VECTORS.read_text(encoding="utf-8"))["vectors"]
    for v in vectors:
        if v["kind"] == "canonical":
            check(f"TC-IO-07 {v['name']} canonical bytes", oracle.canonical_bytes(v["projection"]).hex(), v["canonical_utf8_hex"])
            check(f"TC-IO-07 {v['name']} hash", oracle.projection_hash(v["projection"]), v["projection_hash"])
    # the strict reader on the request files: accept ones parse and their hash matches; duplicate key and lone surrogate refused
    for v in vectors:
        if v["kind"] == "accept":
            doc = oracle.read_strict(v["request_text"])
            check(f"TC-IO-07 {v['name']} strict read, hash recomputed", oracle.projection_hash(doc["projection"]), doc["projection_hash"])
        if v["name"] in ("refuse_duplicate_key", "refuse_lone_surrogate"):
            try:
                oracle.read_strict(v["request_text"])
                check(f"TC-IO-07 {v['name']} refused by the strict reader", "read", "refused")
            except oracle.Refused:
                check(f"TC-IO-07 {v['name']} refused by the strict reader", "refused", "refused")
    hash_mismatch = next(v for v in vectors if v["name"] == "refuse_hash_mismatch")
    doc = oracle.read_strict(hash_mismatch["request_text"])
    check("TC-IO-07 refuse_hash_mismatch: recomputed hash differs", oracle.projection_hash(doc["projection"]) != doc["projection_hash"], True)
    check("canonical: key order does not matter", oracle.projection_hash({"b": "1", "a": [None, "x"]}), oracle.projection_hash({"a": [None, "x"], "b": "1"}))
    check("canonical: U+0000, U+007F, '/' and U+2028", oracle.canonical_json({"k": "\x00\x7f/\u2028"}), '{"k":"\\u0000\x7f/\u2028"}')

    # --- the result vector (TC-J-45, C-ALL-9b): the vector's own projection, then the expected result as text
    vector = next(v for v in vectors if v["kind"] == "result")
    request = oracle.read_strict(vector["request_text"])
    tc45 = request["projection"]
    check("TC-J-45 request projection hash", oracle.projection_hash(tc45), request["projection_hash"])
    # Bulma's own projection of the same deal: same participants (Bulma sends a maximum, the vector has none, so the platform_fee differs)
    built = run_projection(
        deal(price=1_000_000, cfg=config(low=4_000 * POUND, high=HUGE // 10**10, threshold=HUGE // 10**10, surcharge=0)),
        [person("p_a", 1, c=10_000_000, d=10_400_000, fee=pct(400, "on_top"), name="Investor A"),
         person("p_b", 2, c=10_000_000, d=10_000_000, fee=pct(400, "deducted"), name="Investor B")],
    )
    check("TC-J-45 derived: Bulma's projection has the vector's participants", built["projection"]["participants"], tc45["participants"])
    # the vector leaves out the optional money_held; Bulma always sends it (SCHEMA: money_held = N)
    check("TC-J-45 derived: bookkeeping as the vector's plus money_held", built["bookkeeping"],
          {"participants": [p | {"money_held": m} for p, m in zip(request["bookkeeping"]["participants"], ("10400000", "10000000"))]})
    expected = vector["expected_result"]
    hid, eng = request["handoff_id"], request["engine"]
    check("TC-IO-07 TC-J-45 expected result accepted", read(tc45, json.dumps(expected), hid, eng), {"id": "r", "ok": True, "can_close": True, "cash_used": ["10400000", "10000000"]})
    check("TC-IO-07 TC-J-45 expected result, compact and reordered", read(tc45, json.dumps(expected, separators=(",", ":"), sort_keys=True), hid, eng)["ok"], True)
    refused = {"id": "r", "ok": False}
    tc45_mutations = [
        ("a changed share (S 250,000 -> 250,001, I kept)", setter(["participants", 0, "platform_fee_share"], "250001")),
        ("a changed share with I following it", lambda d: d["participants"][0].update(platform_fee_share="250001", invested="9749999")),
        ("an extra field on a participant", setter(["participants", 1, "note"], "x")),
        ("an extra top-level field", setter(["comment"], "x")),
        ("an extra totals field", setter(["totals", "deal_fees"], [])),
        ("a missing totals field", setter(["totals", "wire"], DELETE)),
        ("a missing platform_fee_payer", setter(["totals", "platform_fee_payer"], DELETE)),
        ("platform_fee_payer not the projection's", setter(["totals", "platform_fee_payer"], "lead")),
        ("a missing top-level deal_fees", setter(["deal_fees"], DELETE)),
        ("deal_fees not empty", setter(["deal_fees"], [{"id": "x", "amount": "1"}])),
        ("micro_shares missing for equity", setter(["participants", 0, "micro_shares"], DELETE)),
        ("micro_shares one too many", setter(["participants", 0, "micro_shares"], "97500000001")),
        ("own fee one penny off (allocation identity kept with refund)", lambda d: d["participants"][0].update(own_fee="399999", refund="1")),
        ("allocation identity broken (refund 1)", setter(["participants", 0, "refund"], "1")),
        ("exclusion set on an allocated person", setter(["participants", 0, "exclusion"], "no-funds")),
        ("allocated not a boolean", setter(["participants", 0, "allocated"], "true")),
        ("format not result/1", setter(["format"], "goten.allocation-request/1")),
        ("handoff_id differs", setter(["handoff_id"], "ho_other")),
        ("engine differs", setter(["engine"], "goten-rules/0.8")),
        ("projection_hash differs", setter(["projection_hash"], "sha256:" + "0" * 64)),
        ("can_close true with a blocker", setter(["blockers"], [{"code": "no-participants", "ids": []}])),
        ("can_close not a boolean", setter(["can_close"], "true")),
        ("participants out of order", lambda d: d["participants"].reverse()),
        ("one participant missing", lambda d: d["participants"].pop()),
        ("an extra participant row at the end", lambda d: d["participants"].append({"id": "p_c", "allocated": False, "exclusion": "not-in-allocation"})),
        ("a participant id changed, numbers kept", setter(["participants", 1, "id"], "p_z")),
        ("received off by one", setter(["totals", "received"], "20400001")),
        ("invested total off by one (wire kept equal)", lambda d: d["totals"].update(invested="19110001", wire="19110001")),
        ("investor_fees off", setter(["totals", "investor_fees"], "800001")),
        ("refunds off", setter(["totals", "refunds"], "1")),
        ("platform_fee off (shares unchanged)", setter(["totals", "platform_fee"], "490001")),
        ("company_fees set when investors pay (wire following)", lambda d: d["totals"].update(company_fees="490000", wire="18620000")),
        ("lead_invoice set when investors pay", setter(["totals", "lead_invoice"], "490000")),
        ("wire not invested - company_fees", setter(["totals", "wire"], "19109999")),
        ("leading zero in a money string", setter(["totals", "refunds"], "00")),
        ("a null amount", setter(["participants", 0, "refund"], None)),
        ("missing can_close", setter(["can_close"], DELETE)),
        ("missing blockers", setter(["blockers"], DELETE)),
        ("both people fully refunded: no one allocated", lambda d: d.update(
            participants=[{"id": "p_a", "allocated": False, "exclusion": "zero-investment", "refund": "10400000"},
                          {"id": "p_b", "allocated": False, "exclusion": "zero-investment", "refund": "10000000"}],
            totals={**d["totals"], "invested": "0", "investor_fees": "0", "platform_fee": "0", "refunds": "20400000", "wire": "0"})),
    ]
    for label, change in tc45_mutations:
        check(f"TC-IO-08 TC-J-45 refused: {label}", read(tc45, json.dumps(mutated(expected, change)), hid, eng), refused)
    text = json.dumps(expected)
    raw_refusals = [
        ("not JSON (truncated)", text[:-1]),
        ("not JSON (trailing text)", text + "x"),
        ("not JSON (single quotes)", text.replace('"ho_TCJ45"', "'ho_TCJ45'")),
        ("a JSON number instead of a string", text.replace('"refund": "0"', '"refund": 0', 1)),
        ("a negative JSON number", text.replace('"refund": "0"', '"refund": -0', 1)),
        ("NaN", text.replace('"refund": "0"', '"refund": NaN', 1)),
        ("a byte-order mark", "\ufeff" + text),
        ("a duplicate key at the top", text[:-1] + ', "engine": "goten-rules/0.9"}'),
        ("a duplicate key deep inside", text.replace('"refund": "0"', '"refund": "0", "refund": "0"', 1)),
        ("an escaped lone high surrogate", text.replace('"ho_TCJ45"', '"ho_TCJ45"', 1).replace('"exclusion": null', '"exclusion": null, "x": "\\ud800"', 1)),
        ("an escaped lone low surrogate in a value that must match", text.replace('"ho_TCJ45"', '"ho_TCJ45\\udc00"', 1)),
        ("a raw lone surrogate", text.replace('"ho_TCJ45"', '"ho_TCJ45\ud800"', 1)),
        ("a raw control character in a string", text.replace('"ho_TCJ45"', '"ho_TCJ45\x01"', 1)),
        ("a top-level array", "[" + text + "]"),
        ("empty text", ""),
    ]
    for label, raw in raw_refusals:
        check(f"TC-IO-08 TC-J-45 refused: {label}", read(tc45, raw, hid, eng), refused)
    # the strict reader alone (inside a result every string is also compared, so these show only here)
    for label, raw in [("byte-order mark", "\ufeff{}"), ("a number", '{"a":1}'), ("a negative number", '{"a":-1}'),
                       ("an escaped lone low surrogate", '{"a":"\\udc00"}'), ("an escaped lone high surrogate", '{"a":"\\ud800x"}'),
                       ("a high surrogate escape then a non-surrogate escape", '{"a":"\\ud800\\u0041"}'),
                       ("a raw lone surrogate", '{"a":"\ud800"}'), ("a raw lone surrogate in a key", '{"\udc00":"a"}'),
                       ("a duplicate key in a nested object", '{"a":[{"b":"1","b":"2"}]}'), ("a bad escape", '{"a":"\\x"}'),
                       ("true in capitals", '{"a":TRUE}'), ("a trailing comma", '{"a":"1",}')]:
        try:
            oracle.read_strict(raw)
            check(f"strict reader refuses {label}", "read", "refused")
        except oracle.Refused:
            check(f"strict reader refuses {label}", "refused", "refused")
    check("strict reader: same key in two objects is not a duplicate", oracle.read_strict('[{"a":"1"},{"a":"2"}]'), [{"a": "1"}, {"a": "2"}])
    check("strict reader: \\/ and short escapes", oracle.read_strict('"\\/\\b\\f\\n\\r\\t\\"\\\\"'), "/\b\f\n\r\t\"\\")
    # an escaped surrogate pair is fine; a \u escape of an ASCII letter equals the letter
    check("strict reader: \\ud83d\\ude00 is one character", oracle.read_strict('{"a":"\\ud83d\\ude00"}'), {"a": "\U0001F600"})
    check("strict reader: escaped handoff_id still matches", read(tc45, text.replace('"ho_TCJ45"', '"\\u0068o_TCJ45"', 1), hid, eng)["ok"], True)
    blocked = {"format": "goten.allocation-result/1", "handoff_id": hid, "engine": eng, "projection_hash": request["projection_hash"],
               "can_close": False, "blockers": [{"code": "platform-fee-exceeds", "ids": ["p_a"]}]}
    check("blocked result accepted with its blockers", read(tc45, json.dumps(blocked), hid, eng),
          {"id": "r", "ok": True, "can_close": False, "blockers": [{"code": "platform-fee-exceeds", "ids": ["p_a"]}]})
    check("blocked result with empty ids accepted", read(tc45, json.dumps(mutated(blocked, setter(["blockers"], [{"code": "scale-back-below-minimum", "ids": []}]))), hid, eng)["ok"], True)
    blocked_mutations = [
        ("can_close false with no blocker", setter(["blockers"], [])),
        ("blocked with participants", setter(["participants"], expected["participants"])),
        ("blocked with totals", setter(["totals"], expected["totals"])),
        ("blocked with deal_fees", setter(["deal_fees"], [])),
        ("blocker code outside the four", setter(["blockers", 0, "code"], "something-else")),
        ("blocker id not in the projection", setter(["blockers", 0, "ids"], ["p_z"])),
        ("blocker with an extra field", setter(["blockers", 0, "amount"], "1")),
        ("blocker without ids", setter(["blockers", 0, "ids"], DELETE)),
    ]
    for label, change in blocked_mutations:
        check(f"TC-IO-08 refused: {label}", read(tc45, json.dumps(mutated(blocked, change)), hid, eng), refused)
    # the fee check needs the projection's fee: with a 2.5% fee whose minimum is £10,000 the same result is a wrong fee
    other = mutated(tc45, setter(["platform_fee", "minimum"], "1000000"))
    check("TC-CLS-05 result for an older projection (hash) refused", read(other, json.dumps(expected), hid, eng), refused)
    other_result = mutated(expected, setter(["projection_hash"], oracle.projection_hash(other)))
    check("platform fee from the projection's config: £4,900 against a £10,000 minimum refused", read(other, json.dumps(other_result), hid, eng), refused)

    # --- projection op (PRD §5.7, SCHEMA projection): scenario S2 worked by hand
    s2 = run_projection(S2_DEAL, S2_PEOPLE)
    check("projection S2: ok", s2["ok"], True)
    check("projection S2: sorted by join_seq, only referenced people, decisions and terms", s2["projection"]["participants"], S2_PARTICIPANTS)
    check("projection S2: whole projection", s2["projection"], S2_PROJECTION)
    check("projection S2: bookkeeping (empty email omitted)", s2["bookkeeping"], S2_BOOKKEEPING)
    check("projection S2: hash is format §4 of the projection", s2["projection_hash"], oracle.projection_hash(S2_PROJECTION))
    s2_result = mutated(S2_RESULT, setter(["projection_hash"], s2["projection_hash"]))
    check("read_result S2: accepted, cash used T + own fee", read(s2["projection"], json.dumps(s2_result), "ho_S2"), {"id": "r", "ok": True, "can_close": True, "cash_used": S2_CASH_USED})
    s2_mutations = [
        ("withdrawn row with a refund", setter(["participants", 1, "refund"], "0")),
        ("withdrawn row with another exclusion", setter(["participants", 1, "exclusion"], "no-funds")),
        ("withdrawn row marked allocated", lambda d: d["participants"].__setitem__(1, S2_RESULT["participants"][0] | {"id": "p2"})),
        ("excluded allocating person with not-in-allocation", lambda d: d["participants"].__setitem__(2, {"id": "p3", "allocated": False, "exclusion": "not-in-allocation"})),
        ("excluded allocating person with an unknown exclusion", setter(["participants", 2, "exclusion"], "absent")),
        ("excluded refund not the allocation_amount", lambda d: (d["participants"][2].update(refund="1"), d["totals"].update(refunds="2"))),
        ("excluded without a refund", setter(["participants", 2, "refund"], DELETE)),
        ("excluded with a target", setter(["participants", 2, "target"], "0")),
        ("company pays but a share is taken", lambda d: d["participants"][0].update(platform_fee_share="1", invested="99999")),
        ("company_fees 0 when the company pays", lambda d: d["totals"].update(company_fees="0", wire="200001")),
        ("lead_invoice set instead", lambda d: d["totals"].update(company_fees="0", lead_invoice="5000", wire="200001")),
        ("platform_fee missing although the projection has one", setter(["totals", "platform_fee"], DELETE)),
        ("micro_shares one short", setter(["participants", 3, "micro_shares"], "800007999")),
        ("refund of the rounding penny dropped", lambda d: (d["participants"][3].update(refund="0"), d["totals"].update(refunds="0"))),
        ("T 0 for an allocated person", lambda d: d["participants"].__setitem__(
            0, {"id": "p4", "allocated": True, "exclusion": None, "target": "0", "own_fee": "4000", "platform_fee_share": "0", "invested": "0", "refund": "100000", "micro_shares": "0"})),
    ]
    for label, change in s2_mutations:
        check(f"TC-IO-08 S2 refused: {label}", read(s2["projection"], json.dumps(mutated(s2_result, change)), "ho_S2"), refused)
    # I < 1 with everything else consistent: investors pay a fee equal to T (also blocked by the fee rule)
    s3 = run_projection(S3_DEAL, S3_PEOPLE)
    check("projection S3: convertible, no price, no cap, no platform fee", {k: v for k, v in s3["projection"].items() if k != "participants"},
          {"currency": "GBP", "instrument": "convertible", "minimum": "0", "deal_fees": []})
    check("projection S3: fixed fee deducted terms", s3["projection"]["participants"][0]["terms"],
          {"fee_mode": "deducted", "fee": {"kind": "fixed", "amount": "25000"}, "carry_bps": "1500"})
    s3_result = mutated(S3_RESULT, setter(["projection_hash"], s3["projection_hash"]))
    check("read_result S3: non-equity, no platform fee: accepted", read(s3["projection"], json.dumps(s3_result), "ho_S3"),
          {"id": "r", "ok": True, "can_close": True, "cash_used": ["1000000"]})
    for label, change in [
        ("micro_shares present for a convertible", setter(["participants", 0, "micro_shares"], "1")),
        ("I not T - S (totals following I)", lambda d: d["participants"][0].update(invested="974999") or d["totals"].update(invested="974999", wire="974999")),
        ("platform_fee in totals with no platform fee", lambda d: d["totals"].update(platform_fee="0", platform_fee_payer="investors")),
        ("a share with no platform fee", lambda d: d["participants"][0].update(platform_fee_share="1", invested="974999") or d["totals"].update(invested="974999", wire="974999")),
        ("own fee as a 2.5% instead of the fixed £250", lambda d: d["participants"][0].update(target="975610", own_fee="24390", invested="975610") or d["totals"].update(invested="975610", investor_fees="24390", wire="975610")),
    ]:
        check(f"TC-IO-08 S3 refused: {label}", read(s3["projection"], json.dumps(mutated(s3_result, change)), "ho_S3"), refused)
    # the cap (tech design §8.1 check 4, PRD C-FEE-2): allocated T summed must not exceed it; S3 has no cap and passes above
    for cap, want, label in [(975_000, {"id": "r", "ok": True, "can_close": True, "cash_used": ["1000000"]}, "allocated T equal to the cap: accepted"),
                             (974_999, refused, "refused: allocated T one minor unit above the cap")]:
        capped = run_projection({**S3_DEAL, "cap_minor": str(cap)}, S3_PEOPLE)
        check(f"projection S3 with cap {cap}: cap carried", capped["projection"].get("cap"), str(cap))
        capped_result = mutated(S3_RESULT, setter(["projection_hash"], capped["projection_hash"]))
        check(f"TC-IO-08 S3 {label}", read(capped["projection"], json.dumps(capped_result), "ho_S3"), want)
    # I < 1: investors pay a flat fee equal to T -> S = T, I = 0
    s4 = run_projection(deal(cfg=flat(1_000_000)), [person("r1", 1)])
    s4_result = {"format": "goten.allocation-result/1", "handoff_id": "ho_S4", "engine": "goten-rules/0.9", "projection_hash": s4["projection_hash"],
                 "can_close": True, "blockers": [],
                 "participants": [{"id": "r1", "allocated": True, "exclusion": None, "target": "1000000", "own_fee": "0", "platform_fee_share": "1000000",
                                   "invested": "0", "refund": "0", "micro_shares": "0"}],
                 "totals": {"received": "1000000", "invested": "0", "investor_fees": "0", "platform_fee": "1000000", "platform_fee_payer": "investors",
                            "refunds": "0", "company_fees": "0", "lead_invoice": "0", "wire": "0"}, "deal_fees": []}
    check("TC-FEE-15 refused: I < 1 (fee equals T)", read(s4["projection"], json.dumps(s4_result), "ho_S4"), refused)
    check("TC-FEE-15 the blocked report for it is accepted",
          read(s4["projection"], json.dumps({k: s4_result[k] for k in ("format", "handoff_id", "engine", "projection_hash")} | {"can_close": False, "blockers": [{"code": "platform-fee-exceeds", "ids": ["r1"]}]}), "ho_S4")["can_close"], False)

    # --- TC-IO-04: N above D enters as D; refunding the over-payment keeps the hash; N below D changes it
    def h(n, d=1_000_000, **kw):
        return run_projection(deal(), [person("a", 1, c=1_000_000, d=d, n=n, **kw)])["projection_hash"]

    def amount(n, d=1_000_000):
        return run_projection(deal(), [person("a", 1, c=1_000_000, d=d, n=n)])["projection"]["participants"][0]["allocation_amount"]

    check("TC-IO-04 N £11,000, D £10,000 -> allocation £10,000", amount(1_100_000), "1000000")
    check("TC-IO-04 N £11,000, D £11,000 -> allocation £11,000", amount(1_100_000, d=1_100_000), "1100000")
    check("TC-IO-04 D £10,000 vs £11,000: hashes differ", h(1_100_000) != h(1_100_000, d=1_100_000), True)
    check("TC-IO-04 over-payment refunded (N £11,000 -> £10,000): hash unchanged", h(1_100_000), h(1_000_000))
    check("TC-IO-04 N £9,000: hash changes", h(1_100_000) != h(900_000), True)
    check("TC-CLS-05 carry changed, same money: hash changes", h(1_000_000) != h(1_000_000, carry=2_000), True)
    check("bookkeeping outside the hash: a new name keeps it", h(1_000_000), h(1_000_000, name="Someone Else"))

    # --- projection refusals (SCHEMA projection list, TC-IO-09), each one alone on a valid base
    base_people = [person("a", 1), person("b", 2, outcome="withdrawn", n=0)]
    check("projection base is ok", run_projection(deal(), base_people)["ok"], True)
    check("projection: empty people is ok with no participants", run_projection(deal(), [])["projection"]["participants"], [])
    nope = {"id": "p", "ok": False}
    utf16_256 = "\U0001F600" * 10 + "a" * 236
    refusals = [
        ("TC-IO-09 N < 0", deal(), [person("a", 1, n=-1)]),
        ("TC-IO-09 N < 0 for a withdrawn person", deal(), [person("a", 1), person("b", 2, outcome="withdrawn", n=-1)]),
        ("TC-IO-09 an open closing decision (active, not allocating)", deal(), [person("a", 1, allocates=False)]),
        ("TC-IO-09 deal cancelled", deal(), [person("a", 1, outcome="deal_cancelled", n=0)]),
        ("deal cancelled: only cancelled and withdrawn people sent", deal(),
         [person("a", 1, outcome="deal_cancelled", n=500), person("b", 2, outcome="withdrawn", n=0), person("c", 3, outcome="deal_cancelled", n=0)]),
        ("deal cancelled: the only active person is not referenced (not sent)", deal(),
         [person("a", 1, outcome="deal_cancelled", n=0), person("z", 2, referenced=False)]),
        ("cancelled person sent with N < 0 beside an active one", deal(), [person("a", 1, outcome="deal_cancelled", n=-1), person("b", 2)]),
        ("TC-IO-09 501 people", deal(), [person(f"p{i}", i) for i in range(501)]),
        ("currency CHF", deal(currency="CHF"), base_people),
        ("currency lower case gbp", deal(currency="gbp"), base_people),
        ("TC-IO-09 equity with no price", deal(price=None), base_people),
        ("equity price 0", deal(price=0), base_people),
        ("TC-IO-09 TC-CLS-07 equity placeholder price", deal(price=1_000_000, placeholder=True), base_people),
        ("cap 0", deal(cap=0), base_people),
        ("negative minimum", deal(minimum=-1), base_people),
        ("invalid config (min above max)", deal(cfg=config(low=2, high=1)), base_people),
        ("invalid config (rate above 10000)", deal(cfg=config(rate=10_001)), base_people),
        ("TC-IO-09 id of 41 characters", deal(), [person("x" * 41, 1)]),
        ("id with a space", deal(), [person("a b", 1)]),
        ("id with non-ASCII", deal(), [person("é", 1)]),
        ("TC-IO-09 name of 257 UTF-16 units", deal(), [person("a", 1, name=utf16_256 + "a")]),
        ("empty name", deal(), [person("a", 1, name="")]),
        ("TC-IO-09 email of 321", deal(), [person("a", 1, email="e" * 321)]),
        ("lone surrogate in a name", deal(), [person("a", 1, name="Ada \ud800")]),
        ("lone surrogate in an email", deal(), [person("a", 1, email="\udc00@example.com")]),
        ("allocating person with C < 1", deal(), [person("a", 1, c=0, d=0)]),
        ("allocating person with D < C", deal(), [person("a", 1, c=100, d=99)]),
        ("carry 10001", deal(), [person("a", 1, carry=10_001)]),
        ("carry -1", deal(), [person("a", 1, carry=-1)]),
        ("carry not a whole number (a string)", deal(), [person("a", 1, carry="2000")]),
    ]
    for label, deal_, people in refusals:
        check(f"projection refused: {label}", run_projection(deal_, people), nope)
    accepted = [
        ("500 people", deal(), [person(f"p{i}", i) for i in range(500)]),
        ("TC-IO-07 name of exactly 256 UTF-16 units with emoji", deal(), [person("a", 1, name=utf16_256)]),
        ("email of 320", deal(), [person("a", 1, email="e" * 320)]),
        ("id of 40 printable ASCII", deal(), [person("!" * 20 + "~" * 20, 1)]),
        ("non-equity with a placeholder flag and no price", deal(instrument="fund_units", price=None, placeholder=True), base_people),
        ("unreferenced person with N < 0 and an open decision is not sent", deal(), base_people + [person("z", 9, n=-5, allocates=False, referenced=False)]),
        ("TC-DRF-02a price £0.015 goes in unchanged", deal(price=15_000), base_people),
        ("carry 10000", deal(), [person("a", 1, carry=10_000)]),
        ("withdrawn person with carry -1 (not checked)", deal(), [person("a", 1), person("b", 2, outcome="withdrawn", n=0, carry=-1)]),
        ("removed person with carry 10001 (not checked)", deal(), [person("a", 1), person("b", 2, outcome="removed", n=0, carry=10_001)]),
        ("D = C allowed", deal(), [person("a", 1, c=5, d=5)]),
    ]
    for label, deal_, people in accepted:
        check(f"projection accepted: {label}", run_projection(deal_, people)["ok"], True)
    # R-CLS-06.1: after a payout on a cancelled deal some people are brought back to active; the rest stay deal_cancelled and go
    # out as refund_closed with only id/order/status/decision, and in bookkeeping with their money held
    restored = run_projection(deal(), [person("k2", 7, c=2_000_000), person("k1", 3, outcome="deal_cancelled", n=150_000, carry=99_999, c=0, d=0)])
    check("R-CLS-06.1 restored deal: ok", restored["ok"], True)
    check("R-CLS-06.1 restored deal: cancelled person out as refund_closed, in join order", restored["projection"]["participants"], [
        {"id": "k1", "order": "1", "status": "deal_cancelled", "decision": "refund_closed"},
        {"id": "k2", "order": "2", "status": "active", "decision": "allocate", "terms": {"fee_mode": "on_top", "fee": None, "carry_bps": "0"},
         "commitment": "2000000", "cash_due": "2000000", "allocation_amount": "2000000", "scheme": "none"},
    ])
    check("R-CLS-06.1 restored deal: bookkeeping keeps the cancelled person's money held", restored["bookkeeping"], {"participants": [
        {"id": "k1", "name": "Investor k1", "money_held": "150000"},
        {"id": "k2", "name": "Investor k2", "money_held": "2000000"},
    ]})
    check("TC-DRF-02a price string", run_projection(deal(price=15_000), base_people)["projection"]["share_price_micros"], "15000")
    full = run_projection(deal(cap=30_000_000, minimum=100_000, cfg=config(), payer="lead"), [person("a", 1, c=1_000_000, d=1_040_000, fee=pct(400, "on_top"), carry=2_000)])["projection"]
    check("projection: cap, minimum and all six platform_fee fields", {k: full[k] for k in ("cap", "minimum", "platform_fee")},
          {"cap": "30000000", "minimum": "100000", "platform_fee": {"rate_bps": "250", "minimum": "400000", "maximum": "2000000", "add_on_threshold": "500000000", "add_on_rate_bps": "10", "payer": "lead"}})
    closed = [person(f"c{i}", i, outcome=o, n=0) for i, o in enumerate(("removed", "rejected_kyc", "excluded_at_close"))]
    check("projection: removed / rejected_kyc / excluded_at_close are refund_closed",
          [(p["status"], p["decision"]) for p in run_projection(deal(), closed)["projection"]["participants"]],
          [("removed", "refund_closed"), ("rejected_kyc", "refund_closed"), ("excluded_at_close", "refund_closed")])
    check("projection: a non-allocate row has only four fields", run_projection(deal(), base_people)["projection"]["participants"][1], {"id": "b", "order": "2", "status": "withdrawn", "decision": "refund_withdrawn"})
    check_rejected("projection unknown instrument", json.dumps({"cases": [{"id": "x", "op": "projection", "deal": deal(instrument="bond"), "people": []}]}))
    check_rejected("projection two people with the same join_seq", json.dumps({"cases": [{"id": "x", "op": "projection", "deal": deal(), "people": [person("a", 1), person("b", 1)]}]}))
    check_rejected("read_result result_text not a string", '{"cases":[{"id":"x","op":"read_result","projection":{},"handoff_id":"h","engine":"e","result_text":null}]}')


def main():
    for label, numerator, denominator, expected in ROUND_CASES:
        check(label, oracle.round_half_up(oracle.Fraction(numerator, denominator)), expected)

    for label, cfg, base, expected in FEE_CASES:
        check(label, oracle.platform_fee(base_minor=base, **cfg), expected)

    for label, cfg, expected in VALID_CASES:
        check(label, oracle.validate_fee_config(**cfg), expected)

    # The JSON path, in process: every case above, strings in and strings out.
    cases = [
        {"id": f"f{i}", "op": "platform_fee", "config": as_json_config(cfg), "base_minor": str(base)}
        for i, (_, cfg, base, _) in enumerate(FEE_CASES)
    ] + [{"id": f"v{i}", "op": "validate_fee_config", "config": as_json_config(cfg)} for i, (_, cfg, _) in enumerate(VALID_CASES)]
    expected_results = [{"id": f"f{i}", "fee_minor": str(fee)} for i, (_, _, _, fee) in enumerate(FEE_CASES)] + [
        {"id": f"v{i}", "valid": valid} for i, (_, _, valid) in enumerate(VALID_CASES)
    ]
    check("JSON path matches every case, in order", oracle.run({"cases": cases})["results"], expected_results)

    # The command in SCHEMA.md, with its own example input.
    schema_example = {
        "cases": [
            {
                "id": "any-string",
                "op": "platform_fee",
                "config": {
                    "rate_bps": 250,
                    "min_minor": "400000",
                    "max_minor": "2000000",
                    "surcharge_threshold_minor": "500000000",
                    "surcharge_bps": 10,
                },
                "base_minor": "10000000",
            },
            {
                "id": "another",
                "op": "validate_fee_config",
                "config": {"rate_bps": 250, "min_minor": "1", "max_minor": "0", "surcharge_threshold_minor": "0", "surcharge_bps": 0},
            },
        ]
    }
    script = pathlib.Path(__file__).with_name("oracle.py")
    process = subprocess.run([sys.executable, str(script)], input=json.dumps(schema_example), capture_output=True, text=True)
    check("command exit code", process.returncode, 0)
    check(
        "command output is the SCHEMA.md example output",
        json.loads(process.stdout) if process.returncode == 0 else process.stderr,
        {"results": [{"id": "any-string", "fee_minor": "400000"}, {"id": "another", "valid": False}]},
    )

    # Malformed input is a driver bug.
    good_config = '{"rate_bps":250,"min_minor":"1","max_minor":"2","surcharge_threshold_minor":"0","surcharge_bps":0}'
    check_rejected("float rate", '{"cases":[{"id":"x","op":"validate_fee_config","config":{"rate_bps":2.5,"min_minor":"1","max_minor":"2","surcharge_threshold_minor":"0","surcharge_bps":0}}]}')
    check_rejected("amount as a JSON number", '{"cases":[{"id":"x","op":"validate_fee_config","config":{"rate_bps":250,"min_minor":1,"max_minor":"2","surcharge_threshold_minor":"0","surcharge_bps":0}}]}')
    check_rejected("decimal amount string", '{"cases":[{"id":"x","op":"platform_fee","config":' + good_config + ',"base_minor":"1.5"}]}')
    check_rejected("unknown op", '{"cases":[{"id":"x","op":"other","config":' + good_config + "}]}")
    check_rejected("platform_fee with negative base", '{"cases":[{"id":"x","op":"platform_fee","config":' + good_config + ',"base_minor":"-1"}]}')
    bad_config = '{"rate_bps":250,"min_minor":"2","max_minor":"1","surcharge_threshold_minor":"0","surcharge_bps":0}'
    check_rejected("platform_fee with invalid config", '{"cases":[{"id":"x","op":"platform_fee","config":' + bad_config + ',"base_minor":"1"}]}')

    # --- D3
    for label, c, fee, d, t, shown, rounding in DUE_CASES:
        result = oracle.run_case({"id": "d", "op": "due", "commitment_minor": str(c), "fee": fee})
        expected = {"id": "d", "due_minor": str(d), "invest_minor": str(t), "lead_fee_minor": str(shown), "rounding_minor": str(rounding)}
        check(label, result, expected)
        check(label + " (D = T + fee + rounding)", d, t + shown + rounding)
    label, c, fee, expected = EXTREME_DUE
    check(label, oracle.due(c, fee), expected)

    for label, c, fee, minimum, ok in COMMIT_CASES:
        result = oracle.run_case({"id": "c", "op": "commitment_ok", "commitment_minor": str(c), "fee": fee, "minimum_minor": str(minimum)})
        check(label, result, {"id": "c", "ok": ok})

    for label, cfg, payer, allocation, t, total, stage, share, expected in EXPECTED_CASES:
        case = {
            "id": "e",
            "op": "expected_investment",
            "config": as_json_config(cfg),
            "payer": payer,
            "allocation_minor": str(allocation),
            "invest_minor": str(t),
            "total_invest_minor": str(total),
            "stage": stage,
        }
        check(label, oracle.run_case(case), {"id": "e", "share_minor": str(share), "expected_minor": str(expected)})

    for label, cfg, payer, allocation, min_raise, t, least in LEAST_CASES:
        case = {
            "id": "l",
            "op": "least_investment",
            "config": as_json_config(cfg),
            "payer": payer,
            "allocation_minor": str(allocation),
            "min_raise_minor": None if min_raise is None else str(min_raise),
            "invest_minor": str(t),
        }
        check(label, oracle.run_case(case), {"id": "l", "least_minor": None if least is None else str(least)})

    # TC-FEE-21 rounding: actual T £10,000, £1,000.10, £1,000.10 at 2.5% min 0 -> fee £300.01;
    # A's exact share 250.0083 is at most £250.01, so A's investment £9,749.99 is not below the number shown.
    check("TC-FEE-21 actual fee on £12,000.20", oracle.platform_fee(base_minor=1_200_020, **config(low=0)), 30_001)
    check("TC-FEE-21 A's share ceiling", -((-30_001 * 1_000_000) // 1_200_020), 25_001)

    check_rejected("R-LNK-02 percent 50.01% refused", '{"cases":[{"id":"x","op":"due","commitment_minor":"100","fee":{"kind":"percent","bps":5001,"mode":"on_top"}}]}')
    check_rejected("percent 0bp refused", '{"cases":[{"id":"x","op":"due","commitment_minor":"100","fee":{"kind":"percent","bps":0,"mode":"on_top"}}]}')
    check_rejected("unknown fee mode", '{"cases":[{"id":"x","op":"due","commitment_minor":"100","fee":{"kind":"fixed","minor":"1","mode":"sideways"}}]}')
    check_rejected("due with C 0", '{"cases":[{"id":"x","op":"due","commitment_minor":"0","fee":{"kind":"none"}}]}')
    check_rejected(
        "expected_investment with total below T",
        '{"cases":[{"id":"x","op":"expected_investment","config":' + good_config + ',"payer":"investors","allocation_minor":"10","invest_minor":"5","total_invest_minor":"4","stage":"live"}]}',
    )
    check_rejected(
        "least_investment with invalid config",
        '{"cases":[{"id":"x","op":"least_investment","config":' + bad_config + ',"payer":"investors","allocation_minor":"10","min_raise_minor":null,"invest_minor":"5"}]}',
    )

    # --- D4
    for label, e, fee, expected in LEAD_FEE_CASES:
        check(label, oracle.run_case({"id": "f", "op": "lead_fee", "effective_minor": str(e), "fee": fee}), {"id": "f", "fee_minor": str(expected)})
    check("C-FEE-4 4% on top, E £10,400: gross £10,000", 1_040_000 - oracle.lead_fee(1_040_000, ("percent", 400, "on_top")), 1_000_000)
    check("C-FEE-4 fixed £250, E £5,125: gross £4,875", 512_500 - oracle.lead_fee(512_500, ("fixed", 25_000, "on_top")), 487_500)

    for label, allocation, entries, over, scaled in SCALE_CASES:
        case = {"id": "s", "op": "scale_back", "allocation_minor": str(allocation), "entries": [{"id": i, "invest_minor": str(t)} for i, t in entries]}
        if scaled is None:
            expected = {"id": "s", "over_minor": None, "scaled": None}
        else:
            expected = {"id": "s", "over_minor": str(over), "scaled": [{"id": i, "invest_minor": str(v)} for (i, _), v in zip(entries, scaled)]}
            check(label + " (sums to the allocation)", sum(scaled), allocation)
        check(label, oracle.run_case(case), expected)

    for label, outcome, d, given, rows in SEQ_CASES:
        allocated, settled = (None, False) if given is None else given
        case = {
            "id": "m",
            "op": "money_sequence",
            "outcome": outcome,
            "due_minor": str(d),
            "allocated_cash_minor": None if allocated is None else str(allocated),
            "settled": settled,
            "events": [event for event, _ in rows],
        }
        steps = oracle.run_case(case)["steps"]
        expected = []
        for _, (accepted, n, r, h, due_) in rows:
            to_minor = lambda v: str(int(v) if isinstance(v, Pence) else v * K)  # noqa: E731
            expected.append(
                {
                    "accepted": accepted,
                    "on_hand_minor": to_minor(n),
                    "usable_minor": to_minor(r),
                    "hold_minor": to_minor(h),
                    "refund_due_minor": None if due_ is None else to_minor(due_),
                    "needs_check": n < 0,
                }
            )
        for i, (got, want) in enumerate(zip(steps, expected)):
            check(f"{label} [step {i + 1}]", got, want)
        check(f"{label} [step count]", len(steps), len(rows))

    check_rejected("lead_fee with negative E", '{"cases":[{"id":"x","op":"lead_fee","effective_minor":"-1","fee":{"kind":"none"}}]}')
    check_rejected("scale_back with negative T", '{"cases":[{"id":"x","op":"scale_back","allocation_minor":"1","entries":[{"id":"a","invest_minor":"-1"}]}]}')
    check_rejected(
        "money_sequence without settled",
        '{"cases":[{"id":"x","op":"money_sequence","outcome":"active","due_minor":"1","allocated_cash_minor":null,"events":[]}]}',
    )
    check_rejected(
        "money_sequence settled not a boolean (string)",
        '{"cases":[{"id":"x","op":"money_sequence","outcome":"active","due_minor":"1","allocated_cash_minor":"1","settled":"true","events":[]}]}',
    )
    check_rejected(
        "money_sequence settled not a boolean (1)",
        '{"cases":[{"id":"x","op":"money_sequence","outcome":"active","due_minor":"1","allocated_cash_minor":"1","settled":1,"events":[]}]}',
    )
    check_rejected(
        "money_sequence settled null",
        '{"cases":[{"id":"x","op":"money_sequence","outcome":"active","due_minor":"1","allocated_cash_minor":"1","settled":null,"events":[]}]}',
    )
    check_rejected(
        "money_sequence settled true with allocated cash null",
        '{"cases":[{"id":"x","op":"money_sequence","outcome":"active","due_minor":"1","allocated_cash_minor":null,"settled":true,"events":[]}]}',
    )
    check_rejected(
        "money_sequence unknown outcome",
        '{"cases":[{"id":"x","op":"money_sequence","outcome":"other","due_minor":"1","allocated_cash_minor":null,"settled":false,"events":[]}]}',
    )
    check_rejected(
        "money_sequence unknown event kind",
        '{"cases":[{"id":"x","op":"money_sequence","outcome":"active","due_minor":"1","allocated_cash_minor":null,"settled":false,"events":[{"kind":"teleport"}]}]}',
    )
    check_rejected(
        "money_sequence refund id used twice",
        '{"cases":[{"id":"x","op":"money_sequence","outcome":"withdrawn","due_minor":"1","allocated_cash_minor":null,"settled":false,"events":['
        '{"kind":"receive","id":"a","amount_minor":"10"},{"kind":"approve_refund","id":"r","amount_minor":"1"},'
        '{"kind":"record_refund","refund":"r","id":null,"actual_minor":"1"},{"kind":"approve_refund","id":"r","amount_minor":"1"}]}]}',
    )

    for label, account, row, memo, holders, (kind, participation) in MATCH_CASES:
        case = {
            "id": "s",
            "op": "statement_match",
            "account_currency": account,
            "row_currency": row,
            "memo": memo,
            "holders": [{"participation": p, "reference": r, "currency": c} for p, r, c in holders],
        }
        if kind == "match":
            want = {"id": "s", "kind": "match", "participation": participation}
        else:
            want = {"id": "s", "kind": "unallocated", "reason": kind, "participation": None}
        check(label, oracle.run_case(case), want)
    check_rejected(
        "statement_match participation twice",
        '{"cases":[{"id":"x","op":"statement_match","account_currency":"GBP","row_currency":null,"memo":"a",'
        '"holders":[{"participation":"p","reference":"AB1","currency":"GBP"},{"participation":"p","reference":"AB2","currency":"GBP"}]}]}',
    )
    check_rejected("statement_match memo not a string", '{"cases":[{"id":"x","op":"statement_match","account_currency":"GBP","row_currency":null,"memo":null,"holders":[]}]}')

    # --- D5
    check_d5()

    print(f"\n{'FAILED: ' + str(failures) if failures else 'ALL PASS'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
