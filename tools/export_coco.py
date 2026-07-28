#!/usr/bin/env python3
"""
Export reviewed leaf annotations as a COCO instance-segmentation dataset.

Why this script exists rather than a notebook cell: the QC rules that decide
which captures may enter training are the single most consequential thing in
the whole pipeline, and they need to be versioned, re-runnable and auditable.
A model trained on blurred frames learns that blur is normal.

Splitting is BY PLANT, not by image. The same plant is photographed repeatedly
over weeks, and consecutive captures of one plant are near-duplicates; a random
image split puts those on both sides of the line and the validation score then
measures memorisation. Grouping by plant is the difference between a number you
can trust and a number that flatters you.

Usage:
    export_coco.py --out dataset/ [--db postgresql://...] [--from-json dump.json]
    export_coco.py --self-test        # synthetic data, no database needed
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone
from typing import Any, Iterable

# --------------------------------------------------------------------- QC

# Mirrors app/src/quality/qualityGate.ts. These two MUST agree: the gate decides
# what the grower is allowed to save, this decides what the model is allowed to
# see. If the export were looser, the model would train on frames the app itself
# considers unusable.
QC = {
    "blur_min": 120.0,
    "highlight_max": 0.15,
    "centre_min": 0.25,
    "min_polygon_points": 6,
    "min_area_px": 200.0,
    # A polygon spanning more than this fraction of the frame is a tracing
    # error (usually the whole plant, or a runaway watershed), not a leaf.
    "max_area_frac": 0.25,
}

CATEGORIES = [
    {"id": 1, "name": "heart", "supercategory": "leaf"},
    {"id": 2, "name": "mature", "supercategory": "leaf"},
]

# 'neighbour' and 'unclear' are collected but never exported as positives.
# neighbour = a leaf from an adjacent plant, which is exactly what the model
# must learn NOT to measure; keeping them as a labelled class would need a
# consistent definition of plant ownership that the annotation UI cannot give.
EXCLUDED_CLASSES = {"neighbour", "unclear"}


class Rejection:
    def __init__(self) -> None:
        self.counts: dict[str, int] = defaultdict(int)

    def add(self, reason: str) -> None:
        self.counts[reason] += 1

    def report(self) -> dict[str, int]:
        return dict(sorted(self.counts.items(), key=lambda kv: -kv[1]))


# ------------------------------------------------------------------ filters


def capture_ok(cap: dict[str, Any], rej: Rejection) -> bool:
    if not cap.get("storage_path"):
        rej.add("no_image_uploaded")
        return False
    if not cap.get("quality_passed"):
        rej.add("quality_gate_failed")
        return False

    # A missing metric is a REJECTION, not a pass.
    #
    # These three columns are nullable server-side, and an earlier version of
    # this function guarded each on `is not None` — so a capture with all three
    # NULL sailed through every quality check with zero rejections recorded, and
    # the only thing standing between a blurred frame and the training set was
    # `quality_passed`, a boolean the client supplies. A row that cannot be
    # checked has not passed; it is unverifiable, which is a different thing
    # from good, and the export must be able to tell them apart.
    for key, reason, cmp, limit in (
        ("blur_score", "blurred", "lt", QC["blur_min"]),
        ("highlight_fraction", "overexposed", "gt", QC["highlight_max"]),
        ("centre_occupancy", "centre_not_plant", "lt", QC["centre_min"]),
    ):
        raw = cap.get(key)
        if raw is None:
            rej.add(f"missing_{key}")
            return False
        try:
            v = float(raw)
        except (TypeError, ValueError):
            rej.add(f"unparseable_{key}")
            return False
        if v != v:  # NaN, which compares false against every threshold
            rej.add(f"missing_{key}")
            return False
        if (cmp == "lt" and v < limit) or (cmp == "gt" and v > limit):
            rej.add(reason)
            return False

    if not cap.get("image_width") or not cap.get("image_height"):
        rej.add("missing_dimensions")
        return False
    return True


def annotation_ok(ann: dict[str, Any], cap: dict[str, Any], rej: Rejection) -> bool:
    if ann.get("leaf_class") in EXCLUDED_CLASSES:
        rej.add(f"class_{ann.get('leaf_class')}")
        return False

    # Only agronomist-approved geometry trains a model. An unreviewed polygon is
    # a grower's best guess made in a greenhouse aisle; it is genuinely useful
    # as a measurement and genuinely unsafe as ground truth.
    if ann.get("review_status") != "approved":
        rej.add("not_approved")
        return False

    poly = ann.get("polygon")

    # A two-point annotation is not a defect. The app's fast path -- tap the base
    # of the leaf, tap the tip -- deliberately records exactly two points,
    # because two points are all the information a length measurement contains
    # and inventing an outline around them would fabricate a training label.
    # Those rows are a real measurement and were never meant to be segmentation
    # ground truth, so they are counted under their own name. Filing them as
    # `polygon_too_few_points` would bury the genuine failure -- a grower who
    # tried to trace an outline and stopped at four -- under thousands of rows
    # that are working exactly as designed.
    if isinstance(poly, list) and len(poly) == 2:
        rej.add("length_only_not_a_label")
        return False

    if not isinstance(poly, list) or len(poly) < QC["min_polygon_points"]:
        rej.add("polygon_too_few_points")
        return False

    pts = normalise_polygon(poly)
    if pts is None:
        rej.add("polygon_malformed")
        return False

    # Bounds BEFORE area. A screen-space polygon that escaped the coordinate
    # conversion is small in absolute terms but out of bounds; checking area
    # first files it under `polygon_implausibly_large` or `polygon_too_small`
    # and hides the actual bug, which is a unit error in the app.
    w, h = float(cap["image_width"]), float(cap["image_height"])
    if any(x < -1 or y < -1 or x > w + 1 or y > h + 1 for x, y in pts):
        # Silently clipping these would inject systematically wrong labels, so
        # they are dropped and counted loudly.
        rej.add("polygon_out_of_bounds")
        return False

    # Self-intersection has to be caught explicitly, because the shoelace
    # formula cancels signed sub-areas: a bow-tie spanning the whole frame
    # integrates to ~0. That polygon would be filed as `polygon_too_small` —
    # a wrong diagnosis of a real bug — and a milder bow-tie would pass
    # min_area_px outright and write a materially wrong `area` into the COCO
    # file, which then trains the model and is never questioned again.
    if is_self_intersecting(pts):
        rej.add("polygon_self_intersecting")
        return False

    area = shoelace(pts)
    if area < QC["min_area_px"]:
        rej.add("polygon_too_small")
        return False

    frame = w * h
    if frame > 0 and area / frame > QC["max_area_frac"]:
        rej.add("polygon_implausibly_large")
        return False

    ann["_points"] = pts
    ann["_area"] = area
    return True


def normalise_polygon(poly: Any) -> list[tuple[float, float]] | None:
    """Accept [[x,y],...] or [{'x':..,'y':..},...]."""
    out: list[tuple[float, float]] = []
    try:
        for p in poly:
            if isinstance(p, dict):
                out.append((float(p["x"]), float(p["y"])))
            elif isinstance(p, (list, tuple)) and len(p) >= 2:
                out.append((float(p[0]), float(p[1])))
            else:
                return None
    except (TypeError, ValueError, KeyError):
        return None
    return out if len(out) >= 3 else None


def _segments_cross(
    a: tuple[float, float],
    b: tuple[float, float],
    c: tuple[float, float],
    d: tuple[float, float],
) -> bool:
    """Proper crossing of open segments ab and cd. Shared endpoints do not count."""

    def orient(p, q, r) -> float:
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

    d1, d2 = orient(c, d, a), orient(c, d, b)
    d3, d4 = orient(a, b, c), orient(a, b, d)
    return ((d1 > 0) != (d2 > 0)) and ((d3 > 0) != (d4 > 0))


def is_self_intersecting(pts: list[tuple[float, float]]) -> bool:
    """
    O(n^2), which is fine: a tap-assisted polygon is tens of points, and this
    runs once per annotation at export time rather than on the phone.
    """
    n = len(pts)
    if n < 4:
        return False
    for i in range(n):
        a, b = pts[i], pts[(i + 1) % n]
        # Skip the neighbouring segments, which legitimately share an endpoint.
        for j in range(i + 2, n):
            if i == 0 and j == n - 1:
                continue
            if _segments_cross(a, b, pts[j], pts[(j + 1) % n]):
                return True
    return False


def shoelace(pts: list[tuple[float, float]]) -> float:
    s = 0.0
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        s += x1 * y2 - x2 * y1
    return abs(s) / 2.0


def bbox(pts: list[tuple[float, float]]) -> list[float]:
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    x0, y0 = min(xs), min(ys)
    return [x0, y0, max(xs) - x0, max(ys) - y0]


# ------------------------------------------------------------------- split


def split_by_plant(
    plant_ids: Iterable[str], val_frac: float = 0.2, seed: str = "orchid-v1"
) -> dict[str, str]:
    """
    Deterministic hash split. Deterministic so that re-running the export after
    new data arrives keeps every existing plant on the side it was already on —
    otherwise each export reshuffles the validation set and the metric history
    becomes incomparable.
    """
    assign: dict[str, str] = {}
    for pid in sorted(set(plant_ids)):
        h = hashlib.sha256(f"{seed}:{pid}".encode()).digest()
        frac = int.from_bytes(h[:8], "big") / 2**64
        assign[pid] = "val" if frac < val_frac else "train"
    return assign


# ------------------------------------------------------------------ export


def build(
    captures: list[dict[str, Any]],
    annotations: list[dict[str, Any]],
    val_frac: float = 0.2,
) -> tuple[dict[str, dict], dict[str, Any]]:
    rej = Rejection()
    cat_id = {c["name"]: c["id"] for c in CATEGORIES}

    caps_by_id = {}
    for c in captures:
        if capture_ok(c, rej):
            caps_by_id[c["id"]] = c

    kept: list[tuple[dict, dict]] = []
    for a in annotations:
        cap = caps_by_id.get(a.get("capture_id"))
        if cap is None:
            rej.add("capture_filtered_or_missing")
            continue
        if annotation_ok(a, cap, rej):
            kept.append((a, cap))

    # A capture with no surviving annotation is not an image with no leaves —
    # it is an image whose leaves were not approved. Including it as a negative
    # would teach the model that visible leaves should not be detected.
    used_capture_ids = {cap["id"] for _, cap in kept}

    assign = split_by_plant(
        (c["plant_id"] for c in caps_by_id.values() if c["id"] in used_capture_ids),
        val_frac,
    )

    out: dict[str, dict] = {}
    for split in ("train", "val"):
        out[split] = {
            "info": {
                "description": "Orchid heart-leaf instance segmentation",
                "version": "1.0",
                "date_created": datetime.now(timezone.utc).isoformat(),
                "qc": QC,
                "split": split,
                "split_policy": "grouped by plant_id, deterministic sha256 hash",
            },
            "licenses": [],
            "images": [],
            "annotations": [],
            "categories": CATEGORIES,
        }

    img_index: dict[str, int] = {}
    next_img = 1
    next_ann = 1

    for a, cap in kept:
        split = assign[cap["plant_id"]]
        d = out[split]

        if cap["id"] not in img_index:
            img_index[cap["id"]] = next_img
            d["images"].append(
                {
                    "id": next_img,
                    "file_name": cap["storage_path"],
                    "width": int(cap["image_width"]),
                    "height": int(cap["image_height"]),
                    "date_captured": str(cap.get("captured_at", "")),
                    # Carried through so a training run can filter further, and
                    # so the plant grouping can be re-verified from the file
                    # alone rather than trusted.
                    "plant_id": cap["plant_id"],
                    "session_id": cap.get("session_id"),
                    "px_per_mm": cap.get("px_per_mm"),
                    "scale_method": cap.get("scale_method"),
                    "blur_score": cap.get("blur_score"),
                }
            )
            next_img += 1

        pts = a["_points"]
        flat = [coord for p in pts for coord in p]
        d["annotations"].append(
            {
                "id": next_ann,
                "image_id": img_index[cap["id"]],
                "category_id": cat_id[a["leaf_class"]],
                "segmentation": [flat],
                "area": a["_area"],
                "bbox": bbox(pts),
                "iscrowd": 0,
                "was_corrected": bool(a.get("was_corrected")),
                "source": a.get("source"),
            }
        )
        next_ann += 1

    stats = {
        "captures_in": len(captures),
        "captures_passing_qc": len(caps_by_id),
        "captures_used": len(used_capture_ids),
        "annotations_in": len(annotations),
        "annotations_kept": len(kept),
        "train_images": len(out["train"]["images"]),
        "val_images": len(out["val"]["images"]),
        "train_annotations": len(out["train"]["annotations"]),
        "val_annotations": len(out["val"]["annotations"]),
        "plants_train": sum(1 for v in assign.values() if v == "train"),
        "plants_val": sum(1 for v in assign.values() if v == "val"),
        "rejections": rej.report(),
    }
    return out, stats


def write(out_dir: str, datasets: dict[str, dict], stats: dict[str, Any]) -> None:
    os.makedirs(out_dir, exist_ok=True)
    for split, d in datasets.items():
        with open(os.path.join(out_dir, f"instances_{split}.json"), "w") as f:
            json.dump(d, f)
    with open(os.path.join(out_dir, "export_stats.json"), "w") as f:
        json.dump(stats, f, indent=2)


# -------------------------------------------------------------------- input


def load_from_db(dsn: str) -> tuple[list[dict], list[dict]]:
    import psycopg  # imported lazily so --self-test needs no driver

    with psycopg.connect(dsn) as conn:
        with conn.cursor(row_factory=_dict_row(psycopg)) as cur:
            cur.execute(
                """
                select c.id, c.plant_id, c.session_id, c.storage_path,
                       c.image_width, c.image_height, c.captured_at,
                       c.quality_passed, c.blur_score, c.highlight_fraction,
                       c.centre_occupancy, c.px_per_mm, c.scale_method
                  from captures c
                 where c.storage_path is not null
                """
            )
            captures = [dict(r) for r in cur.fetchall()]

            cur.execute(
                """
                select a.id, a.capture_id, a.leaf_class, a.polygon, a.source,
                       a.was_corrected, a.review_status
                  from leaf_annotations a
                """
            )
            annotations = [dict(r) for r in cur.fetchall()]
    return captures, annotations


def _dict_row(psycopg):
    from psycopg.rows import dict_row

    return dict_row


def load_from_json(path: str) -> tuple[list[dict], list[dict]]:
    with open(path) as f:
        blob = json.load(f)
    return blob["captures"], blob["annotations"]


# ---------------------------------------------------------------- self test


def synthetic() -> tuple[list[dict], list[dict]]:
    """Deliberately includes every rejection path, so the QC is exercised."""

    def leaf(cx, cy, r=40, n=12):
        import math

        return [
            [cx + r * math.cos(2 * math.pi * i / n), cy + r * 0.45 * math.sin(2 * math.pi * i / n)]
            for i in range(n)
        ]

    caps = []
    anns = []
    for i in range(20):
        plant = f"plant-{i % 7}"
        caps.append(
            {
                "id": f"cap-{i}",
                "plant_id": plant,
                "session_id": "sess-1",
                "storage_path": f"org/sess-1/cap-{i}.jpg",
                "image_width": 3024,
                "image_height": 4032,
                "captured_at": "2026-07-01T09:00:00Z",
                "quality_passed": True,
                "blur_score": 800.0,
                "highlight_fraction": 0.03,
                "centre_occupancy": 0.45,
                "px_per_mm": 6.2,
                "scale_method": "fiducial",
            }
        )
        anns.append(
            {
                "id": f"ann-{i}",
                "capture_id": f"cap-{i}",
                "leaf_class": "heart",
                "polygon": leaf(1500, 2000),
                "source": "grower_tap",
                "was_corrected": i % 3 == 0,
                "review_status": "approved",
            }
        )

    # --- rejection cases ---
    caps.append({**caps[0], "id": "cap-blur", "blur_score": 40.0})
    anns.append({**anns[0], "id": "ann-blur", "capture_id": "cap-blur"})

    caps.append({**caps[0], "id": "cap-glare", "highlight_fraction": 0.6})
    anns.append({**anns[0], "id": "ann-glare", "capture_id": "cap-glare"})

    caps.append({**caps[0], "id": "cap-nogate", "quality_passed": False})
    anns.append({**anns[0], "id": "ann-nogate", "capture_id": "cap-nogate"})

    caps.append({**caps[0], "id": "cap-noimg", "storage_path": None})
    anns.append({**anns[0], "id": "ann-noimg", "capture_id": "cap-noimg"})

    # The metrics are nullable server-side. A capture that reports
    # quality_passed=True but carries no measurements to back it up must be
    # rejected, not trusted — quality_passed is client-supplied.
    caps.append({**caps[0], "id": "cap-nullblur", "blur_score": None})
    anns.append({**anns[0], "id": "ann-nullblur", "capture_id": "cap-nullblur"})

    caps.append({**caps[0], "id": "cap-nullhl", "highlight_fraction": None})
    anns.append({**anns[0], "id": "ann-nullhl", "capture_id": "cap-nullhl"})

    caps.append({**caps[0], "id": "cap-nullctr", "centre_occupancy": None})
    anns.append({**anns[0], "id": "ann-nullctr", "capture_id": "cap-nullctr"})

    caps.append({**caps[0], "id": "cap-nanblur", "blur_score": float("nan")})
    anns.append({**anns[0], "id": "ann-nanblur", "capture_id": "cap-nanblur"})

    caps.append({**caps[0], "id": "cap-ok2"})
    anns.append({**anns[0], "id": "ann-unrev", "capture_id": "cap-ok2", "review_status": "unreviewed"})
    anns.append({**anns[0], "id": "ann-neigh", "capture_id": "cap-ok2", "leaf_class": "neighbour"})
    anns.append({**anns[0], "id": "ann-tiny", "capture_id": "cap-ok2", "polygon": leaf(100, 100, r=2)})
    # Implausibly large but IN BOUNDS. An ellipse big enough to breach
    # max_area_frac would also leave the frame, and since bounds are checked
    # first it would be filed as out-of-bounds and the area rule would never be
    # exercised at all — the assertion below would then be passing on the wrong
    # rejection. This traces the frame border instead: 99% of the image, every
    # vertex inside it.
    anns.append({**anns[0], "id": "ann-huge", "capture_id": "cap-ok2", "polygon": [
        [10, 10], [1010, 10], [2010, 10], [3014, 10],
        [3014, 1350], [3014, 2690], [3014, 4022],
        [2010, 4022], [1010, 4022], [10, 4022],
        [10, 2690], [10, 1350],
    ]})
    anns.append({**anns[0], "id": "ann-oob", "capture_id": "cap-ok2", "polygon": leaf(9000, 9000)})
    anns.append({**anns[0], "id": "ann-few", "capture_id": "cap-ok2", "polygon": leaf(1500, 2000, n=4)})

    # The app's fast path: base tap, tip tap. Present here so the self-test pins
    # that it is counted separately from a botched trace rather than merged into
    # the same bucket -- the whole point of the distinction is that one of these
    # numbers is expected to be large and the other is expected to be near zero.
    anns.append({**anns[0], "id": "ann-length-only", "capture_id": "cap-ok2",
                 "polygon": [[1400, 1800], [1600, 2400]]})

    # Bow-tie: the two long segments cross at (1500,1500). Its shoelace area is
    # exactly 0 because the signed halves cancel, so without the explicit
    # crossing test this would be counted as `polygon_too_small` — a real bug
    # reported under a diagnosis that would send anyone reading the rejection
    # histogram looking in the wrong place.
    anns.append({**anns[0], "id": "ann-bowtie", "capture_id": "cap-ok2", "polygon": [
        [1000, 1000], [1500, 1000], [2000, 1000],
        [1000, 2000], [1500, 2000], [2000, 2000],
    ]})
    anns.append({**anns[0], "id": "ann-orphan", "capture_id": "cap-missing"})
    return caps, anns


def self_test() -> int:
    caps, anns = synthetic()
    datasets, stats = build(caps, anns)
    print(json.dumps(stats, indent=2))

    ok = True

    def check(cond: bool, msg: str) -> None:
        nonlocal ok
        print(f"  {'PASS' if cond else 'FAIL'}  {msg}")
        if not cond:
            ok = False

    print("\nassertions:")
    check(stats["annotations_kept"] == 20, "20 good annotations survive")
    r = stats["rejections"]
    check(r.get("blurred") == 1, "blurred capture rejected")
    check(r.get("overexposed") == 1, "overexposed capture rejected")
    check(r.get("quality_gate_failed") == 1, "failed gate rejected")
    check(r.get("no_image_uploaded") == 1, "capture without image rejected")
    check(r.get("not_approved") == 1, "unreviewed annotation rejected")
    check(r.get("class_neighbour") == 1, "neighbour class excluded")
    check(r.get("polygon_too_small") == 1, "tiny polygon rejected")
    check(r.get("polygon_implausibly_large") == 1, "oversized polygon rejected")
    check(r.get("polygon_out_of_bounds") == 1, "out-of-bounds polygon rejected")
    check(r.get("polygon_too_few_points") == 1, "4-point polygon rejected")
    # Both assertions matter together. Before the split, the 2-point annotation
    # landed in polygon_too_few_points and made that count 2; the pair pins that
    # the length-only row is counted AND that it did not come out of the other
    # bucket's total.
    check(r.get("length_only_not_a_label") == 1, "2-point length measurement counted separately")

    # The bow-tie must be counted as self-intersecting and NOT as too-small,
    # which is what it would be filed under if the crossing test were removed.
    check(r.get("polygon_self_intersecting") == 1, "bow-tie polygon rejected as self-intersecting")
    check(r.get("polygon_too_small") == 1, "bow-tie is not miscounted as a small polygon")

    # A NULL metric must be rejected under its own reason rather than passing on
    # the strength of the client-supplied quality_passed flag. NaN maps to the
    # same reason as NULL because it means the same thing: no usable measurement.
    check(r.get("missing_blur_score") == 2, "NULL and NaN blur scores both rejected")
    check(r.get("missing_highlight_fraction") == 1, "NULL highlight fraction rejected")
    check(r.get("missing_centre_occupancy") == 1, "NULL centre occupancy rejected")
    check(not any(k.startswith("unparseable_") for k in r), "no metric was unparseable in the fixture")

    # 9 captures are dropped upstream (blur, glare, gate, no image, 3 NULLs, NaN)
    # and each carries one annotation; the 9th is `ann-orphan`, whose capture
    # never existed. Both are indistinguishable to the annotation loop, which is
    # why they share a counter.
    check(r.get("capture_filtered_or_missing") == 9, "orphan + filtered-capture annotations counted")

    # The load-bearing property: no plant may appear in both splits.
    #
    # `not (tr & va)` alone is vacuously true when one side is empty, so an
    # export that put every plant in train would pass the leak test while
    # producing a val set that cannot detect overfitting at all. Both splits
    # must therefore be asserted non-empty first.
    tr = {i["plant_id"] for i in datasets["train"]["images"]}
    va = {i["plant_id"] for i in datasets["val"]["images"]}
    check(stats["plants_train"] > 0, f"train split is non-empty ({stats['plants_train']} plants)")
    check(stats["plants_val"] > 0, f"val split is non-empty ({stats['plants_val']} plants)")
    check(len(va) > 0, f"val split actually contains images ({len(va)} plants)")
    check(not (tr & va), f"no plant leaks across splits (train={len(tr)}, val={len(va)})")

    # Determinism: same input, same assignment.
    a1 = split_by_plant([f"plant-{i}" for i in range(50)])
    a2 = split_by_plant([f"plant-{i}" for i in range(50)])
    check(a1 == a2, "split is deterministic across runs")

    # The hash split must actually split. A hash that collapsed to a constant
    # would be perfectly deterministic and perfectly useless.
    big = split_by_plant([f"plant-{i}" for i in range(200)])
    frac = sum(1 for v in big.values() if v == "val") / len(big)
    check(0.10 <= frac <= 0.30, f"hash split lands near the 20% target ({frac:.0%} val over 200 plants)")

    # Every annotation must reference an image that exists in the same file.
    for split, d in datasets.items():
        ids = {i["id"] for i in d["images"]}
        check(
            all(a["image_id"] in ids for a in d["annotations"]),
            f"{split}: all annotations reference a present image",
        )
        check(
            all(len(a["segmentation"][0]) >= 12 and len(a["segmentation"][0]) % 2 == 0
                for a in d["annotations"]),
            f"{split}: segmentations are flat even-length coordinate lists",
        )

    print("\n" + ("SELF-TEST PASSED" if ok else "SELF-TEST FAILED"))
    return 0 if ok else 1


# -------------------------------------------------------------------- main


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="dataset")
    ap.add_argument("--db", help="Postgres DSN")
    ap.add_argument("--from-json", help="JSON dump with {captures:[], annotations:[]}")
    ap.add_argument("--val-frac", type=float, default=0.2)
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()

    if args.self_test:
        return self_test()

    if args.db:
        caps, anns = load_from_db(args.db)
    elif args.from_json:
        caps, anns = load_from_json(args.from_json)
    else:
        ap.error("one of --db, --from-json or --self-test is required")
        return 2

    datasets, stats = build(caps, anns, args.val_frac)
    write(args.out, datasets, stats)
    print(json.dumps(stats, indent=2))

    if stats["annotations_kept"] == 0:
        print("\nNo annotations survived QC — nothing to train on.", file=sys.stderr)
        return 1

    # The non-empty-split assertion has to live HERE, not only in the self-test.
    # With few plants the hash split can legitimately put all of them in train,
    # and the export would then write a valid, empty instances_val.json and exit
    # 0. A training run reading that file sees no validation set, reports no
    # validation metric, and nothing anywhere says why. Failing loudly is the
    # only version of this that a person notices.
    if stats["val_images"] == 0 or stats["train_images"] == 0:
        print(
            f"\nDegenerate split: {stats['plants_train']} plant(s) in train, "
            f"{stats['plants_val']} in val ({stats['train_images']} / "
            f"{stats['val_images']} images).\n"
            "With this few plants the deterministic hash split cannot produce "
            "both sides. Collect more plants — do NOT switch to a random image "
            "split, which would put the same plant in both halves and report a "
            "validation score that measures memorisation.",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
