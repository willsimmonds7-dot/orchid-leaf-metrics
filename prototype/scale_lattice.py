"""
Scale from the pot lattice rather than from a single pot rim.

Pots sit on the bench at a fixed pitch. That pitch is a bench constant known to
the nursery, and it is a periodic signal spanning the whole frame - so it can
be recovered by autocorrelation even when every individual rim is broken up by
overhanging leaves. A single rim, by contrast, is worst-occluded exactly at the
plant being measured.
"""
import cv2
import numpy as np
from orchid_pipeline import vegetation_mask

POT_PITCH_MM = 130.0     # TODO: set to the grower's actual bench pitch


def lattice_pitch_px(bgr, veg=None):
    h, w = bgr.shape[:2]
    if veg is None:
        veg = vegetation_mask(bgr)

    grey = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
    # Pot rims are bright achromatic structure; blank the leaves so the
    # periodic bench signal is what is left.
    fill = float(np.median(grey[veg == 0])) if (veg == 0).any() else float(grey.mean())
    g = np.where(veg > 0, fill, grey)
    g = cv2.GaussianBlur(g, (0, 0), 2.0)
    g -= g.mean()
    win = np.outer(np.hanning(h), np.hanning(w))
    g *= win

    F = np.fft.fftshift(np.abs(np.fft.fft2(g)) ** 2)
    ac = np.fft.fftshift(np.real(np.fft.ifft2(np.fft.ifftshift(F))))
    ac /= ac.max()

    cy, cx = h // 2, w // 2
    # radial profile of the autocorrelation
    yy, xx = np.mgrid[0:h, 0:w]
    r = np.hypot(yy - cy, xx - cx).astype(np.int32)
    rmax = int(min(h, w) * 0.45)
    prof = np.bincount(r.ravel(), ac.ravel(), rmax + 1) / np.maximum(
        np.bincount(r.ravel(), None, rmax + 1), 1)

    lo = int(w * 0.06)          # ignore the central self-correlation peak
    seg = prof[lo:rmax]
    if len(seg) < 10:
        return None
    seg = seg - cv2.GaussianBlur(seg.astype(np.float32).reshape(-1, 1),
                                 (1, 61), 0).ravel()
    ki = int(np.argmax(seg))
    k = ki + lo
    # A genuine lattice peak is an interior local maximum that stands clear of
    # the surrounding profile. Landing on the first or last bin means no
    # periodic structure was found and the "pitch" is just the search boundary.
    interior = 0 < ki < len(seg) - 1
    prominence = float(seg.max() / (seg.std() + 1e-9))
    valid = interior and prominence > 4.0
    return dict(pitch_px=float(k), profile=prof, peak_strength=float(seg.max()),
                prominence=prominence, valid=valid,
                px_per_mm=(float(k) / POT_PITCH_MM) if valid else None)


if __name__ == '__main__':
    from orchid_pipeline import load, detect_pot_rim
    import glob, os
    for f in sorted(glob.glob('/sessions/inspiring-awesome-euler/mnt/uploads/*.jpeg')):
        bgr = load(f)
        veg = vegetation_mask(bgr)
        lat = lattice_pitch_px(bgr, veg)
        pot = detect_pot_rim(bgr, veg)
        frame_mm = bgr.shape[1] / pot['px_per_mm']
        print(f'{os.path.basename(f):16s} '
              f'lattice pitch={lat["pitch_px"]:6.1f}px valid={lat["valid"]} '
              f'prom={lat["prominence"]:.2f} | '
              f'hough r={pot["r"]:.0f}px ({2*pot["r"]/bgr.shape[1]*100:.0f}% of frame) '
              f'-> implies frame is {frame_mm:.0f} mm wide')
