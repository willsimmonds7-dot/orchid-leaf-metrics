#!/usr/bin/env python3
"""
Generate the PWA icons.

Checked in as a script rather than as three opaque PNGs so the next person can
change the mark without redrawing it by hand, and so the maskable variant cannot
drift out of step with the plain one.

Two things here are requirements rather than taste:

  * The maskable icon must keep everything meaningful inside the inner 80% —
    Android crops to a circle, a squircle or a teardrop depending on the
    launcher, and art drawn to the edge loses its edge on most of them. So the
    artwork is scaled to 60% of the canvas and the background bleeds to the
    full square.
  * The plain icon is the one iOS uses for the home screen, and iOS applies its
    own rounded-rectangle mask with NO safe-zone allowance. It therefore gets
    the same bleeding background rather than a transparent margin, or the home
    screen would show a small mark floating in a white tile.

The mark is a top-down Phalaenopsis rosette with the emerging heart leaf picked
out at the centre, because that leaf is what the app measures.
"""

import math
from PIL import Image, ImageDraw

SS = 4  # supersample factor; drawn large, resized down, which is the antialiasing

BACKGROUND = (31, 107, 58)      # theme_color, so the splash and the icon agree
LEAF_BACK = (150, 191, 162)
LEAF_FRONT = (215, 232, 217)
HEART = (245, 215, 110)


def leaf(draw, cx, cy, angle_deg, length, width, fill):
    """One leaf: a lens shape with its base at the rosette centre."""
    a = math.radians(angle_deg)
    ca, sa = math.cos(a), math.sin(a)
    pts = []
    # Two arcs, out along one side and back along the other. `t` runs base->tip.
    for side in (1, -1):
        steps = 24
        for i in range(steps + 1):
            t = i / steps if side == 1 else 1 - i / steps
            # Widest a little past halfway, tapering to a rounded tip.
            w = width * math.sin(math.pi * t) ** 0.7 * side
            x, y = t * length, w
            pts.append((cx + x * ca - y * sa, cy + x * sa + y * ca))
    draw.polygon(pts, fill=fill)


def rosette(size, scale):
    """The mark on a transparent canvas of `size`, artwork occupying `scale`."""
    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    c = size / 2
    r = size * scale / 2

    # Back rank first, offset from the front rank so both are visible. Six
    # leaves rather than four: four reads as a cross at small sizes.
    for i in range(3):
        leaf(d, c, c, 30 + i * 120, r * 0.98, r * 0.30, LEAF_BACK)
    for i in range(3):
        leaf(d, c, c, 90 + i * 120, r * 0.88, r * 0.28, LEAF_FRONT)

    # The heart leaf. Small, central, and the only warm colour in the icon, so
    # it survives being scaled to 48px in a notification tray.
    hr = r * 0.22
    d.ellipse([c - hr, c - hr, c + hr, c + hr], fill=HEART)
    return img


def rounded_square(size, radius, fill):
    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(img).rounded_rectangle([0, 0, size - 1, size - 1], radius, fill=fill)
    return img


def render(path, size, *, maskable):
    big = size * SS
    if maskable:
        # Full bleed. The launcher supplies the shape.
        base = Image.new('RGBA', (big, big), BACKGROUND + (255,))
        art_scale = 0.60
    else:
        base = rounded_square(big, int(big * 0.22), BACKGROUND + (255,))
        art_scale = 0.78
    base.alpha_composite(rosette(big, art_scale))
    base.resize((size, size), Image.LANCZOS).save(path)
    print('wrote', path)


if __name__ == '__main__':
    import os
    out = os.path.join(os.path.dirname(__file__), '..', 'public')
    render(os.path.join(out, 'icon-192.png'), 192, maskable=False)
    render(os.path.join(out, 'icon-512.png'), 512, maskable=False)
    render(os.path.join(out, 'icon-maskable-512.png'), 512, maskable=True)
