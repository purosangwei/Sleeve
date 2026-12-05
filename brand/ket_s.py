"""Sleeve brand, ket S: the letter S written as a quantum state, |S>. Same set as quantum_s.py
(logo, transparent mark, wordmark, static 3:1 banner), drawn with this mark instead.
    python3 ket_s.py OUTDIR
"""
import sys, os
from PIL import Image, ImageDraw
import quantum_s as q

def ket_layer(size, ring=True, k=1.0):
    L = Image.new("RGBA", (size, size), (0, 0, 0, 0)); d = ImageDraw.Draw(L)
    f = q.font(size * 0.62, 230)
    bb = d.textbbox((0, 0), "S", font=f, anchor="ls"); sw, sh = bb[2] - bb[0], -bb[1]   # cap height above the baseline
    lw = max(2, int(size * 0.024)); gap = size * 0.07; depth = sh * 0.30
    total = lw + gap + sw + gap + depth + lw
    x0 = size / 2 - total / 2; cy = size / 2
    top, bot = cy - sh * 0.62, cy + sh * 0.62
    xL = x0 + lw / 2
    d.line([(xL, top), (xL, bot)], fill=q.ACC + (255,), width=lw)
    xs = x0 + lw + gap
    d.text((xs - bb[0], cy + sh / 2), "S", font=f, fill=q.INK + (255,), anchor="ls")
    xR = xs + sw + gap
    d.line([(xR, top), (xR + depth, cy), (xR, bot)], fill=q.ACC + (255,), width=lw, joint="curve")
    return L, size * 0.018

q.mark_layer = ket_layer

if __name__ == "__main__":
    o = sys.argv[1] if len(sys.argv) > 1 else "."; os.makedirs(o, exist_ok=True)
    q.logo(f"{o}/Sleeve logo (ket).png"); q.mark_png(f"{o}/Sleeve mark (ket, transparent).png"); q.wordmark(f"{o}/Sleeve wordmark (ket).png")
    q.banner(f"{o}/Sleeve banner 3x1 (ket).png")
