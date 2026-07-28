"""Repeatability test: how much does the measurement move when the grower's
tap moves? This is the number that decides whether the method can resolve
week-on-week growth."""
import itertools, numpy as np
from orchid_pipeline import load, vegetation_mask
from seeded_measure import segment_at, segment_consensus, measure

U = '/sessions/inspiring-awesome-euler/mnt/uploads/'
GRID = list(itertools.product([-0.015, 0, 0.015], [-0.012, 0, 0.012]))

for n, base in {'IMG_2373': (0.44, 0.60), 'IMG_2371': (0.53, 0.51)}.items():
    bgr = load(U + n + '.jpeg'); h, w = bgr.shape[:2]
    veg = vegetation_mask(bgr)
    for label, fn in [('single', segment_at), ('consensus', segment_consensus)]:
        L, A = [], []
        for dx, dy in GRID:
            t = ((base[0] + dx) * w, (base[1] + dy) * h)
            m = fn(bgr, t, veg)
            if m is None:
                continue
            r = measure(m)
            L.append(r['length_px']); A.append(r['area_px'])
        L, A = np.array(L), np.array(A)
        print(f'{n} {label:9s} n={len(L)} '
              f'len med={np.median(L):6.1f} CV={L.std()/L.mean()*100:5.1f}% '
              f'range=[{L.min():.0f},{L.max():.0f}] | '
              f'area CV={A.std()/A.mean()*100:5.1f}%')
