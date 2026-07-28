"""
Orchid heart-leaf measurement prototype.

Pipeline (classical CV, zero training data):
  1. vegetation_mask   - isolate green leaf tissue, reject bark / pots / yellow labels
  2. detect_pot_rim    - Hough circle on the centre pot -> px/mm scale
  3. leaf_instances    - edge-cut + distance-transform watershed -> per-leaf masks
  4. find_crown        - converge leaf major axes to locate the rosette centre
  5. select_heart_leaf - associate leaves to the centre plant, pick smallest
"""
import cv2
import numpy as np
from skimage.feature import peak_local_max

# ---------------------------------------------------------------- config
PROC_WIDTH = 1600          # working resolution
POT_DIAMETER_MM = 120.0    # TODO: set to the grower's actual pot spec

A_STAR_MAX = -10           # green tissue has negative a*
HUE_RANGE = (30, 95)       # OpenCV hue; yellow labels sit at ~24-26
MIN_LEAF_AREA_FRAC = 0.0004
MAX_LEAF_AREA_FRAC = 0.15


def load(path):
    im = cv2.imread(path)
    h, w = im.shape[:2]
    s = PROC_WIDTH / w
    return cv2.resize(im, (PROC_WIDTH, int(h * s)), interpolation=cv2.INTER_AREA)


# ---------------------------------------------------------------- 1. mask
def vegetation_mask(bgr):
    """Green tissue only. Rejects bark (a*>0), pot rims (achromatic),
    and yellow labels (high b*)."""
    blur = cv2.bilateralFilter(bgr, 9, 60, 60)
    lab = cv2.cvtColor(blur, cv2.COLOR_BGR2LAB)
    hsv = cv2.cvtColor(blur, cv2.COLOR_BGR2HSV)
    a = lab[:, :, 1].astype(np.int16) - 128
    b = lab[:, :, 2].astype(np.int16) - 128
    hue = hsv[:, :, 0].astype(np.int16)

    green = a < A_STAR_MAX
    hue_ok = (hue >= HUE_RANGE[0]) & (hue <= HUE_RANGE[1])
    # yellow label: very high b* without the strong negative a* of leaf tissue
    yellow = (b > 50) & (a > -16)
    mask = (green & hue_ok & ~yellow).astype(np.uint8) * 255

    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, k, iterations=2)
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, k, iterations=3)
    return mask


# ---------------------------------------------------------------- 2. scale
def detect_pot_rim(bgr, mask):
    """Pot rims are bright achromatic circles on a regular bench lattice.

    We detect ALL of them and take the median radius, which is far more robust
    than trusting the centre pot alone - the centre pot is usually the most
    occluded one in the frame, since it holds the plant being measured.
    """
    h, w = bgr.shape[:2]
    grey = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    grey = cv2.GaussianBlur(grey, (9, 9), 2)
    grey[mask > 0] = int(np.median(grey))      # suppress leaf texture

    circles = cv2.HoughCircles(
        grey, cv2.HOUGH_GRADIENT, dp=1.5, minDist=int(w * 0.14),
        param1=90, param2=45,
        minRadius=int(w * 0.08), maxRadius=int(w * 0.28))
    if circles is None:
        return None
    circles = circles[0]
    r_med = float(np.median(circles[:, 2]))
    # keep only circles consistent with the lattice pitch
    keep = circles[np.abs(circles[:, 2] - r_med) < 0.25 * r_med]
    if len(keep) == 0:
        keep = circles
    r_med = float(np.median(keep[:, 2]))
    cx, cy = w / 2, h / 2
    nearest = min(keep, key=lambda c: (c[0] - cx) ** 2 + (c[1] - cy) ** 2)
    return dict(x=float(nearest[0]), y=float(nearest[1]), r=r_med,
                n_circles=int(len(keep)), all=keep,
                px_per_mm=2 * r_med / POT_DIAMETER_MM)


# ---------------------------------------------------------------- 3. leaves
def leaf_instances(bgr, mask):
    """Cut the merged green blob at leaf-to-leaf boundaries, then regrow with
    watershed so each leaf becomes its own label."""
    h, w = bgr.shape[:2]
    lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB)
    L = cv2.bilateralFilter(lab[:, :, 0], 9, 75, 75)

    # Cut ONLY on dark grooves. Where one leaf overlaps another the boundary is
    # a shadow line (darker than both leaves); a leaf's own midrib is a bright
    # ridge. Canny fires on both, which shreds each leaf along its midrib - so
    # we use a black-tophat instead and keep only the dark valleys.
    kk = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (25, 25))
    valleys = cv2.morphologyEx(L, cv2.MORPH_BLACKHAT, kk)
    _, seams = cv2.threshold(valleys, 0, 255,
                             cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    seams = cv2.dilate(seams, np.ones((3, 3), np.uint8), iterations=1)

    core = mask.copy()
    core[seams > 0] = 0
    core = cv2.morphologyEx(core, cv2.MORPH_OPEN,
                            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))

    dist = cv2.distanceTransform(core, cv2.DIST_L2, 5)
    if dist.max() == 0:
        return np.zeros_like(mask, np.int32), []

    # Seed from local maxima with a prominence floor, NOT a global threshold.
    # A global cut is set by the largest leaf and leaves small emerging leaves
    # with no seed at all, so they get absorbed into whatever they touch.
    # The prominence floor stops one leaf spawning many seeds.
    coords = peak_local_max(dist, min_distance=int(w * 0.045),
                            threshold_abs=max(6.0, 0.06 * dist.max()),
                            labels=(core > 0), exclude_border=False)
    sure_fg = np.zeros_like(core)
    for i, (y0, x0) in enumerate(coords, start=1):
        cv2.circle(sure_fg, (int(x0), int(y0)),
                   max(3, int(dist[y0, x0] * 0.5)), 255, -1)
    sure_fg = cv2.bitwise_and(sure_fg, core)

    n, markers = cv2.connectedComponents(sure_fg)
    markers += 1
    unknown = cv2.subtract(mask, sure_fg)
    markers[unknown > 0] = 0
    markers = cv2.watershed(bgr, markers)

    img_area = h * w
    leaves = []
    for lbl in range(2, markers.max() + 1):
        m = (markers == lbl).astype(np.uint8)
        area = int(m.sum())
        if not (MIN_LEAF_AREA_FRAC * img_area < area < MAX_LEAF_AREA_FRAC * img_area):
            continue
        cnts, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        c = max(cnts, key=cv2.contourArea)
        if len(c) < 5:
            continue
        (ex, ey), (MA, ma), ang = cv2.fitEllipse(c)
        major, minor = max(MA, ma), min(MA, ma)
        if minor < 1:
            continue
        aspect = major / minor
        solidity = cv2.contourArea(c) / max(cv2.contourArea(cv2.convexHull(c)), 1)
        if solidity < 0.75 or aspect > 7.0:
            continue                       # not leaf-shaped
        # Ellipse must actually explain the blob, else it is a fragment.
        fill = cv2.contourArea(c) / max(np.pi * major * minor / 4.0, 1)
        if fill < 0.62:
            continue
        leaves.append(dict(label=lbl, mask=m, area=area, cx=ex, cy=ey,
                           major=major, minor=minor, angle=ang, fill=fill,
                           aspect=aspect, solidity=solidity, contour=c))
    return markers, leaves


# ---------------------------------------------------------------- 4. crown
def find_crown(leaves, shape, prior=None, prior_weight=6.0):
    """Leaves radiate from the crown, so their major axes roughly concur.
    Least-squares intersection of those axis lines, pulled toward a prior
    (the pot centre if we found one, else the image centre)."""
    h, w = shape[:2]
    if prior is None:
        prior = (w / 2, h / 2)
    A = np.zeros((2, 2))
    bvec = np.zeros(2)
    for lf in leaves:
        t = np.deg2rad(lf['angle'] + 90.0)          # major-axis direction
        d = np.array([np.cos(t), np.sin(t)])
        nvec = np.array([-d[1], d[0]])              # normal to the axis
        p = np.array([lf['cx'], lf['cy']])
        wgt = np.sqrt(lf['area'])
        A += wgt * np.outer(nvec, nvec)
        bvec += wgt * nvec * (nvec @ p)
    pw = prior_weight * (np.mean([np.sqrt(l['area']) for l in leaves]) if leaves else 1)
    A += pw * np.eye(2)
    bvec += pw * np.array(prior, float)
    try:
        return tuple(np.linalg.solve(A, bvec))
    except np.linalg.LinAlgError:
        return prior


# ---------------------------------------------------------------- 5. select
def _base_point(lf, crown):
    """Endpoint of the leaf's major axis that lies nearer the crown."""
    t = np.deg2rad(lf['angle'] + 90.0)
    d = np.array([np.cos(t), np.sin(t)]) * lf['major'] / 2
    c = np.array([lf['cx'], lf['cy']])
    p1, p2 = c + d, c - d
    cr = np.array(crown)
    return p1 if np.linalg.norm(p1 - cr) < np.linalg.norm(p2 - cr) else p2


def select_heart_leaf(leaves, crown, shape, px_per_mm=None):
    """Associate leaves to the CENTRE plant by how close their base sits to the
    crown, then take the smallest. Rejects small leaves of neighbouring plants,
    which a naive smallest-in-frame rule would wrongly pick."""
    h, w = shape[:2]
    radius = 0.16 * w                     # crown attachment tolerance
    assoc = []
    for lf in leaves:
        bp = _base_point(lf, crown)
        d = float(np.hypot(*(bp - np.array(crown))))
        lf['base_dist'] = d
        lf['base_point'] = bp
        if d < radius:
            assoc.append(lf)

    if not assoc:
        return None, [], 'no leaves associated with centre plant'

    assoc.sort(key=lambda l: l['area'])
    heart = assoc[0]
    others = assoc[1:]

    # "Is an emerging leaf actually present?" A heart leaf is markedly smaller
    # than the mature leaves and much less elongated.
    verdict = 'heart leaf detected'
    if others:
        ratio = heart['area'] / np.median([o['area'] for o in others])
        heart['size_ratio'] = float(ratio)
        if ratio > 0.45:
            verdict = ('no distinct emerging leaf - smallest leaf is '
                       f'{ratio:.0%} of median leaf size (likely already matured)')
    if px_per_mm:
        heart['length_mm'] = heart['major'] / px_per_mm
        heart['width_mm'] = heart['minor'] / px_per_mm
    return heart, others, verdict


# ---------------------------------------------------------------- run
def analyse(path):
    bgr = load(path)
    mask = vegetation_mask(bgr)
    pot = detect_pot_rim(bgr, mask)
    markers, leaves = leaf_instances(bgr, mask)
    prior = (pot['x'], pot['y']) if pot else None
    crown = find_crown(leaves, bgr.shape, prior)
    ppm = pot['px_per_mm'] if pot else None
    heart, others, verdict = select_heart_leaf(leaves, crown, bgr.shape, ppm)
    return dict(bgr=bgr, mask=mask, pot=pot, markers=markers, leaves=leaves,
                crown=crown, heart=heart, others=others, verdict=verdict,
                px_per_mm=ppm)
