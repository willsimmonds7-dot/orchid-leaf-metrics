"""
Tap-seeded heart-leaf measurement.

The grower taps the heart leaf once in the app; this segments that one leaf and
measures it. It sidesteps the hard part - instance-associating every leaf in a
dense canopy - while still removing human error from the measurement itself,
and every tap produces a labelled example for training the automatic model.

Seeded segmentation: GrabCut initialised from a small foreground disc at the
tap, a background ring further out, and the vegetation mask as a prior.
Measured with PCA rather than an ellipse fit, so a cupped or asymmetric heart
leaf still yields a sensible length and width.
"""
import cv2
import numpy as np
from orchid_pipeline import vegetation_mask, detect_pot_rim, load


def segment_at(bgr, tap_xy, veg=None, fg_r=0.010, bg_r=0.060):
    """Marker watershed in a local ROI around the tap.

    GrabCut is the obvious choice but fails here: every leaf in the frame is
    the same green, so its colour model finds no reason to stop and it floods
    the whole canopy. Watershed keys on the image gradient instead, so it halts
    at the dark seam where the next leaf overlaps.
    """
    h, w = bgr.shape[:2]
    x, y = int(tap_xy[0]), int(tap_xy[1])
    if veg is None:
        veg = vegetation_mask(bgr)

    # local window: a heart leaf is small, so a wide window only invites leaks
    R = int(bg_r * w * 1.6)
    x0, y0 = max(0, x - R), max(0, y - R)
    x1, y1 = min(w, x + R), min(h, y + R)
    roi = bgr[y0:y1, x0:x1]
    rh, rw = roi.shape[:2]
    cxr, cyr = x - x0, y - y0

    # Colour prior learned from the tapped pixels themselves, not the global
    # green threshold. Emerging heart leaves are paler and carry whitish sheath
    # remnants, so they fall outside a mask tuned to mature leaf tissue - using
    # that mask as a hard gate throws the target leaf away.
    labf = cv2.cvtColor(cv2.bilateralFilter(roi, 9, 60, 60),
                        cv2.COLOR_BGR2LAB).astype(np.float32)
    # Sample the prior from an ANNULUS, not a disc. The heart leaf's centre is
    # where the old sheath and root fuzz sit, so a disc at the tap learns the
    # colour of the fuzz and then segments only the fuzz. The annulus lands on
    # blade tissue either side of it.
    seed = np.zeros((rh, rw), np.uint8)
    cv2.circle(seed, (cxr, cyr), max(6, int(fg_r * w * 1.8)), 255, -1)
    cv2.circle(seed, (cxr, cyr), max(3, int(fg_r * w * 0.7)), 0, -1)
    sp = labf[seed > 0]
    mu = np.median(sp, axis=0)
    sd = np.maximum(1.4826 * np.median(np.abs(sp - mu), axis=0), [6.0, 2.5, 2.5])
    z = np.abs(labf - mu) / sd
    similar = ((z[:, :, 0] < 3.2) & (z[:, :, 1] < 3.0) & (z[:, :, 2] < 3.0))
    vroi = (similar | (veg[y0:y1, x0:x1] > 0)).astype(np.uint8) * 255

    # Boost the seams so watershed has a strong ridge to stop on.
    lab = cv2.cvtColor(roi, cv2.COLOR_BGR2LAB)
    L = cv2.bilateralFilter(lab[:, :, 0], 9, 75, 75)
    valleys = cv2.morphologyEx(
        L, cv2.MORPH_BLACKHAT,
        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (21, 21)))
    guide = cv2.cvtColor(cv2.subtract(L, valleys), cv2.COLOR_GRAY2BGR)

    markers = np.zeros((rh, rw), np.int32)
    markers[vroi == 0] = 1                                  # non-plant = bg
    markers[:2, :] = 1; markers[-2:, :] = 1
    markers[:, :2] = 1; markers[:, -2:] = 1
    cv2.circle(markers, (cxr, cyr), int(bg_r * w), 0, -1)   # unknown band
    cv2.circle(markers, (cxr, cyr), int(bg_r * w), 1, 3)    # bg ring
    cv2.circle(markers, (cxr, cyr), max(3, int(fg_r * w)), 2, -1)  # fg seed

    cv2.watershed(guide, markers)

    m = np.zeros((h, w), np.uint8)
    m[y0:y1, x0:x1] = ((markers == 2) & (vroi > 0)).astype(np.uint8) * 255
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN,
                         cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE,
                         cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))

    n, lbl = cv2.connectedComponents(m)
    if lbl[y, x] == 0:
        return None
    return (lbl == lbl[y, x]).astype(np.uint8) * 255


def segment_consensus(bgr, tap_xy, veg=None, jitter_frac=0.008, n=9, keep=0.5):
    """Segment from a ring of jittered seeds and keep pixels that most runs
    agree on.

    A single seed is unstable: the seam ridges bounding a heart leaf are faint
    and partly open, so growth leaks through a gap or halts early depending on
    exactly where the seed lands. Voting across seeds suppresses the runs that
    leaked without shrinking the consistent core.
    """
    h, w = bgr.shape[:2]
    if veg is None:
        veg = vegetation_mask(bgr)
    j = jitter_frac * w
    offs = [(0.0, 0.0)] + [(j * np.cos(t), j * np.sin(t))
                           for t in np.linspace(0, 2 * np.pi, n - 1, endpoint=False)]
    acc = np.zeros((h, w), np.float32)
    ok = 0
    for dx, dy in offs:
        m = segment_at(bgr, (tap_xy[0] + dx, tap_xy[1] + dy), veg)
        if m is None:
            continue
        # drop runs that clearly flooded into the canopy
        if m.sum() / 255 > 0.06 * h * w:
            continue
        acc += (m > 0)
        ok += 1
    if ok < 3:
        return None
    cons = ((acc / ok) >= keep).astype(np.uint8) * 255
    cons = cv2.morphologyEx(cons, cv2.MORPH_CLOSE,
                            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
    nlbl, lbl = cv2.connectedComponents(cons)
    x, y = int(tap_xy[0]), int(tap_xy[1])
    if lbl[y, x] == 0:
        if nlbl <= 1:
            return None
        sizes = [(lbl == i).sum() for i in range(1, nlbl)]
        return (lbl == (1 + int(np.argmax(sizes)))).astype(np.uint8) * 255
    return (lbl == lbl[y, x]).astype(np.uint8) * 255


def measure(leaf_mask, px_per_mm=None):
    """PCA extents: length along the leaf axis, width perpendicular to it."""
    ys, xs = np.nonzero(leaf_mask)
    pts = np.column_stack([xs, ys]).astype(np.float64)
    c = pts.mean(0)
    u, s, vt = np.linalg.svd(pts - c, full_matrices=False)
    ax1, ax2 = vt[0], vt[1]
    p1 = (pts - c) @ ax1
    p2 = (pts - c) @ ax2
    length, width = p1.max() - p1.min(), p2.max() - p2.min()

    cnts, _ = cv2.findContours(leaf_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    cnt = max(cnts, key=cv2.contourArea)
    area = float(cv2.contourArea(cnt))

    out = dict(centroid=tuple(c), axis=ax1, axis2=ax2,
               length_px=float(length), width_px=float(width),
               area_px=area, aspect=float(length / max(width, 1)),
               endpoints=(tuple(c + ax1 * p1.min()), tuple(c + ax1 * p1.max())),
               side_points=(tuple(c + ax2 * p2.min()), tuple(c + ax2 * p2.max())),
               contour=cnt)
    if px_per_mm:
        out.update(length_mm=length / px_per_mm,
                   width_mm=width / px_per_mm,
                   area_mm2=area / px_per_mm ** 2,
                   px_per_mm=px_per_mm)
    return out


def analyse_tap(path, tap_frac):
    bgr = load(path)
    h, w = bgr.shape[:2]
    veg = vegetation_mask(bgr)
    pot = detect_pot_rim(bgr, veg)
    ppm = pot['px_per_mm'] if pot else None
    tap = (tap_frac[0] * w, tap_frac[1] * h)
    m = segment_at(bgr, tap, veg)
    if m is None:
        return dict(bgr=bgr, veg=veg, pot=pot, tap=tap, leaf=None,
                    error='tap did not land on leaf tissue')
    res = measure(m, ppm)
    return dict(bgr=bgr, veg=veg, pot=pot, tap=tap, leaf=m, m=res, px_per_mm=ppm)
