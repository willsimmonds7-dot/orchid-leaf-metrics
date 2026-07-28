"""Final diagnostic overlays: mask, tap-seeded leaf, and the repeatability
envelope across a grid of taps."""
import cv2, numpy as np, os, itertools
from orchid_pipeline import load, vegetation_mask
from seeded_measure import segment_at, measure

U = '/sessions/inspiring-awesome-euler/mnt/uploads/'
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'output')
os.makedirs(OUT, exist_ok=True)
CASES = {'IMG_2373': (0.44, 0.60), 'IMG_2371': (0.53, 0.51)}
GRID = list(itertools.product([-0.015, 0, 0.015], [-0.012, 0, 0.012]))


def panel(img, title, colour=(255, 255, 255)):
    img = img.copy()
    cv2.rectangle(img, (0, 0), (img.shape[1], 40), (0, 0, 0), -1)
    cv2.putText(img, title, (12, 28), cv2.FONT_HERSHEY_SIMPLEX, 0.72, colour, 2)
    return img


for name, base in CASES.items():
    bgr = load(U + name + '.jpeg'); h, w = bgr.shape[:2]
    veg = vegetation_mask(bgr)
    tap = (base[0] * w, base[1] * h)

    # --- zoom window around the crown
    R = int(0.20 * w)
    x0, y0 = max(0, int(tap[0]) - R), max(0, int(tap[1]) - R)
    x1, y1 = min(w, int(tap[0]) + R), min(h, int(tap[1]) + R)

    def crop(im):
        return im[y0:y1, x0:x1].copy()

    p1 = panel(crop(bgr), '1. crown region (grower taps heart leaf)')

    vv = cv2.cvtColor(crop(veg), cv2.COLOR_GRAY2BGR)
    p2 = panel(vv, '2. vegetation mask')

    m = segment_at(bgr, tap, veg)
    r = measure(m)
    seg = crop(bgr)
    ov = seg.copy(); ov[crop(m) > 0] = (0, 0, 255)
    seg = cv2.addWeighted(ov, 0.4, seg, 0.6, 0)
    c = r['contour'].copy(); c[:, 0, 0] -= x0; c[:, 0, 1] -= y0
    cv2.drawContours(seg, [c], -1, (0, 0, 255), 3)
    a, b = r['endpoints']
    cv2.line(seg, (int(a[0]-x0), int(a[1]-y0)), (int(b[0]-x0), int(b[1]-y0)), (0, 255, 255), 3)
    a2, b2 = r['side_points']
    cv2.line(seg, (int(a2[0]-x0), int(a2[1]-y0)), (int(b2[0]-x0), int(b2[1]-y0)), (255, 255, 0), 3)
    cv2.drawMarker(seg, (int(tap[0]-x0), int(tap[1]-y0)), (255, 255, 255),
                   cv2.MARKER_CROSS, 30, 2)
    p3 = panel(seg, f'3. single tap -> L={r["length_px"]:.0f}px W={r["width_px"]:.0f}px')

    # --- repeatability envelope
    env = crop(bgr)
    Ls = []
    heat = np.zeros((h, w), np.float32)
    nok = 0
    for dx, dy in GRID:
        t = ((base[0] + dx) * w, (base[1] + dy) * h)
        mm = segment_at(bgr, t, veg)
        if mm is None:
            continue
        heat += (mm > 0); nok += 1
        Ls.append(measure(mm)['length_px'])
    heat = crop(heat) / max(nok, 1)
    hm = cv2.applyColorMap((heat * 255).astype(np.uint8), cv2.COLORMAP_INFERNO)
    env = cv2.addWeighted(hm, 0.65, env, 0.35, 0)
    for dx, dy in GRID:
        cv2.drawMarker(env, (int((base[0]+dx)*w - x0), int((base[1]+dy)*h - y0)),
                       (255, 255, 255), cv2.MARKER_CROSS, 16, 1)
    Ls = np.array(Ls)
    p4 = panel(env, f'4. {len(Ls)} taps: L {Ls.min():.0f}-{Ls.max():.0f}px '
                    f'(CV {Ls.std()/Ls.mean()*100:.0f}%)', (0, 220, 255))

    grid = np.vstack([np.hstack([p1, p2]), np.hstack([p3, p4])])
    s = 1400 / grid.shape[1]
    cv2.imwrite(f'{OUT}/final_{name}.png',
                cv2.resize(grid, (1400, int(grid.shape[0] * s))))
    print(f'{name}: L={r["length_px"]:.0f}px  spread {Ls.min():.0f}-{Ls.max():.0f}px  '
          f'CV={Ls.std()/Ls.mean()*100:.1f}%')
