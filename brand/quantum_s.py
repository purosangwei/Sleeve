"""Sleeve brand, quantum S: an S traced as a qubit's path inside a Bloch sphere, one bright state point.
Makes the logo, transparent mark, wordmark and the static 3:1 banner (1500x500 and 3000x1000).
    python3 quantum_s.py OUTDIR
"""
import math, sys, os
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

BG = (2, 4, 11); ACC = (143, 193, 255); ACC2 = (61, 123, 255); INK = (232, 241, 255); DIM = (140, 155, 184)
OX = "/home/claude/Oxanium.ttf"

def font(sz, w):
    f = ImageFont.truetype(OX, int(sz)); f.set_variation_by_axes([w]); return f

def glow(base, layer, r, a=0.75):
    g = layer.filter(ImageFilter.GaussianBlur(r))
    if a != 1: g.putalpha(g.split()[3].point(lambda v: int(v * a)))
    return Image.alpha_composite(Image.alpha_composite(base, g), layer)

def s_path(cx, cy, r, n=160):
    """One smooth S: the top loop runs from upper right, over the top and left, to the centre; the bottom loop
    carries on from the centre, round the right side, and ends lower left."""
    pts = []
    for i in range(n + 1):                      # top circle, centre (cx, cy - r), 320 deg down to 90 deg
        t = math.radians(320 - 230 * i / n); pts.append((cx + r * math.cos(t), cy - r + r * math.sin(t)))
    for i in range(1, n + 1):                   # bottom circle, centre (cx, cy + r), 270 deg up to 500 (=140) deg
        t = math.radians(270 + 230 * i / n); pts.append((cx + r * math.cos(t), cy + r + r * math.sin(t)))
    return pts

def mark_layer(size, ring=True, k=1.0):
    """The mark on a transparent square of `size` px. Returns (layer, glow radius)."""
    L = Image.new("RGBA", (size, size), (0, 0, 0, 0)); d = ImageDraw.Draw(L)
    cx = cy = size / 2; R = size * 0.40
    if ring:
        d.ellipse((cx - R, cy - R, cx + R, cy + R), outline=ACC2 + (235,), width=max(2, int(size * 0.0118)))
        d.ellipse((cx - R, cy - R * 0.26, cx + R, cy + R * 0.26), outline=ACC2 + (105,), width=max(1, int(size * 0.006)))
    r = R * 0.36; w = max(3, int(size * 0.03))
    pts = s_path(cx, cy, r, n=max(400, int(size * 1.2)))
    for (x, y) in pts:                          # a smooth tube: round stamps packed along the path
        d.ellipse((x - w / 2, y - w / 2, x + w / 2, y + w / 2), fill=INK + (255,))
    px, py = pts[0]; pr = size * 0.036          # the state point, at the start of the path
    d.ellipse((px - pr, py - pr, px + pr, py + pr), fill=ACC + (255,))
    return L, size * 0.016

def backdrop(W, H, cx, cy, rad, strength=0.8, tint=(18, 40, 110)):
    y, x = np.mgrid[0:H, 0:W].astype(np.float32)
    dd = np.sqrt(((x - cx) / rad) ** 2 + ((y - cy) / rad) ** 2); g = np.clip(1 - dd, 0, 1) ** 2.0 * strength
    return np.array(BG, np.float32) + g[..., None] * (np.array(tint, np.float32) - np.array(BG, np.float32))

def logo(out, S=1024, K=2):
    W = S * K
    im = Image.fromarray(np.clip(backdrop(W, W, W * .5, W * .46, W * .62), 0, 255).astype(np.uint8)).convert("RGBA")
    L, gr = mark_layer(W)
    glow(im, L, gr).convert("RGB").resize((S, S), Image.LANCZOS).save(out, optimize=True)

def mark_png(out, S=1024, K=2):
    L, gr = mark_layer(S * K)
    g = L.filter(ImageFilter.GaussianBlur(gr)); g.putalpha(g.split()[3].point(lambda v: int(v * .6)))
    Image.alpha_composite(g, L).resize((S, S), Image.LANCZOS).save(out, optimize=True)

def wordmark(out, W=2400, H=600, K=2):
    WW, HH = W * K, H * K
    im = Image.new("RGBA", (WW, HH), (0, 0, 0, 0))
    L, gr = mark_layer(HH)
    g = L.filter(ImageFilter.GaussianBlur(gr)); g.putalpha(g.split()[3].point(lambda v: int(v * .6)))
    im.alpha_composite(Image.alpha_composite(g, L), (0, 0))
    d = ImageDraw.Draw(im); f = font(HH * 0.34, 300); x0 = HH * 1.05; yb = HH * 0.62
    for ch in "SLEEVE":
        d.text((x0, yb), ch, font=f, fill=INK + (255,), anchor="ls"); x0 += d.textlength(ch, font=f) + HH * 0.07
    im.crop((0, 0, int(x0 + HH * 0.05), HH)).resize((int((x0 + HH * 0.05) / K), H), Image.LANCZOS).save(out, optimize=True)

def banner(out, W=1500, H=500, K=4):
    WW, HH = W * K, H * K
    base = backdrop(WW, HH, WW * 0.31, HH * 0.5, WW * 0.40, 0.75) + backdrop(WW, HH, WW * 0.9, -HH * 0.1, WW * 0.35, 0.35) - np.array(BG, np.float32)
    y, x = np.mgrid[0:HH:4, 0:WW:4].astype(np.float32)        # one still diagonal light behind the wordmark
    band = np.exp(-(((x + y * 0.35) - WW * 0.56) / (WW * 0.09)) ** 2) * 6.0
    band = np.array(Image.fromarray(band).resize((WW, HH), Image.BILINEAR))
    im = Image.fromarray(np.clip(base + band[..., None] * np.array([0.6, 0.8, 1.0], np.float32), 0, 255).astype(np.uint8)).convert("RGBA")
    grid = Image.new("RGBA", (WW, HH), (0, 0, 0, 0)); gd = ImageDraw.Draw(grid)
    for gx in range(int(WW * 0.42), WW, 26 * K):
        for gy in range(18 * K, HH, 26 * K):
            gd.ellipse((gx - K, gy - K, gx + K, gy + K), fill=ACC + (int(34 * (gx - WW * 0.42) / (WW * 0.58)),))
    im.alpha_composite(grid)
    d = ImageDraw.Draw(im); m = 22 * K
    d.rounded_rectangle((m, m, WW - m, HH - m), radius=22 * K, outline=ACC2 + (60,), width=K)
    for (cx, cy, dx, dy) in ((m, m, 1, 1), (WW - m, m, -1, 1), (m, HH - m, 1, -1), (WW - m, HH - m, -1, -1)):
        d.line([(cx + dx * 12 * K, cy), (cx + dx * 40 * K, cy)], fill=ACC + (200,), width=K)
        d.line([(cx, cy + dy * 12 * K), (cx, cy + dy * 40 * K)], fill=ACC + (200,), width=K)
    ms = int(380 * K); L, gr = mark_layer(ms)
    layer = Image.new("RGBA", (WW, HH), (0, 0, 0, 0)); layer.alpha_composite(L, (int(265 * K), int(60 * K)))
    im = glow(im, layer, gr)
    d = ImageDraw.Draw(im)
    f_word = font(104 * K, 300); f_tag = font(30 * K, 300); f_small = font(18 * K, 400)
    x0, yb = 700 * K, 300 * K
    for ch in "SLEEVE":
        d.text((x0, yb), ch, font=f_word, fill=INK + (255,), anchor="ls"); x0 += d.textlength(ch, font=f_word) + 22 * K
    d.line([(704 * K, 324 * K), (704 * K + 120 * K, 324 * K)], fill=ACC2 + (255,), width=2 * K)
    d.text((704 * K, 378 * K), "Memecoins with a quantum-safe backup key", font=f_tag, fill=DIM + (255,), anchor="ls")
    cxr, cyr = WW - 70 * K, 70 * K; txt = "Q-DAY ALARM ARMED"; tw = d.textlength(txt, font=f_small)
    d.ellipse((cxr - tw - 30 * K, cyr - 6 * K, cxr - tw - 18 * K, cyr + 6 * K), fill=(127, 231, 196, 255))
    d.text((cxr, cyr), txt, font=f_small, fill=ACC + (220,), anchor="rm")
    d.text((WW - 70 * K, HH - 66 * K), "ETHEREUM", font=f_small, fill=DIM + (200,), anchor="rm")
    big = im.convert("RGB")
    big.resize((W * 2, H * 2), Image.LANCZOS).save(out.replace(".png", " (3000x1000).png"), optimize=True)
    big.resize((W, H), Image.LANCZOS).save(out, optimize=True)

if __name__ == "__main__" and "anim" not in sys.argv:
    o = sys.argv[1] if len(sys.argv) > 1 else "."; os.makedirs(o, exist_ok=True)
    logo(f"{o}/Sleeve logo.png"); mark_png(f"{o}/Sleeve mark (transparent).png"); wordmark(f"{o}/Sleeve wordmark.png")
    banner(f"{o}/Sleeve banner 3x1.png")

# ---------- animated banner: the state point travels the S, the equator turns, one light sweeps ----------
def banner_anim(out_mp4, W=1500, H=500, FPS=30, SECS=6, K=2):
    import subprocess
    WW, HH = W * K, H * K
    base = backdrop(WW, HH, WW * 0.31, HH * 0.5, WW * 0.40, 0.75) + backdrop(WW, HH, WW * 0.9, -HH * 0.1, WW * 0.35, 0.35) - np.array(BG, np.float32)
    static = Image.new("RGBA", (WW, HH), (0, 0, 0, 0)); gd = ImageDraw.Draw(static)
    for gx in range(int(WW * 0.42), WW, 26 * K):
        for gy in range(18 * K, HH, 26 * K):
            gd.ellipse((gx - K, gy - K, gx + K, gy + K), fill=ACC + (int(34 * (gx - WW * 0.42) / (WW * 0.58)),))
    m = 22 * K
    gd.rounded_rectangle((m, m, WW - m, HH - m), radius=22 * K, outline=ACC2 + (60,), width=K)
    for (cx, cy, dx, dy) in ((m, m, 1, 1), (WW - m, m, -1, 1), (m, HH - m, 1, -1), (WW - m, HH - m, -1, -1)):
        gd.line([(cx + dx * 12 * K, cy), (cx + dx * 40 * K, cy)], fill=ACC + (200,), width=K)
        gd.line([(cx, cy + dy * 12 * K), (cx, cy + dy * 40 * K)], fill=ACC + (200,), width=K)
    f_word = font(104 * K, 300); f_tag = font(30 * K, 300); f_small = font(18 * K, 400)
    x0, yb = 700 * K, 300 * K
    for ch in "SLEEVE":
        gd.text((x0, yb), ch, font=f_word, fill=INK + (255,), anchor="ls"); x0 += gd.textlength(ch, font=f_word) + 22 * K
    gd.line([(704 * K, 324 * K), (704 * K + 120 * K, 324 * K)], fill=ACC2 + (255,), width=2 * K)
    gd.text((704 * K, 378 * K), "Memecoins with a quantum-safe backup key", font=f_tag, fill=DIM + (255,), anchor="ls")
    gd.text((WW - 70 * K, HH - 66 * K), "ETHEREUM", font=f_small, fill=DIM + (200,), anchor="rm")
    ms = int(380 * K); mx, my = int(265 * K), int(60 * K)
    cx = cy = ms / 2; R = ms * 0.40; r = R * 0.36; w = max(3, int(ms * 0.03))
    pts = s_path(cx, cy, r, n=max(400, int(ms * 1.2)))
    N = FPS * SECS
    proc = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
                             "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "slow", "-crf", "18", "-movflags", "+faststart", "-an", out_mp4], stdin=subprocess.PIPE)
    frames = []
    y, x = np.mgrid[0:HH:4, 0:WW:4].astype(np.float32)
    for k in range(N):
        t = k / N
        sweep = -0.3 * WW + t * 1.6 * WW
        band = np.exp(-(((x + y * 0.35) - sweep) / (WW * 0.06)) ** 2) * 7.0
        band = np.array(Image.fromarray(band).resize((WW, HH), Image.BILINEAR))
        im = Image.fromarray(np.clip(base + band[..., None] * np.array([0.6, 0.8, 1.0], np.float32), 0, 255).astype(np.uint8)).convert("RGBA")
        im.alpha_composite(static)
        # the mark: sphere + an equator that slowly turns (its tilt breathes), the S, and the state point travelling along it
        L = Image.new("RGBA", (ms, ms), (0, 0, 0, 0)); d = ImageDraw.Draw(L)
        d.ellipse((cx - R, cy - R, cx + R, cy + R), outline=ACC2 + (235,), width=max(2, int(ms * 0.0118)))
        tilt = 0.26 + 0.10 * math.sin(2 * math.pi * t)
        d.ellipse((cx - R, cy - R * tilt, cx + R, cy + R * tilt), outline=ACC2 + (105,), width=max(1, int(ms * 0.006)))
        for (px, py) in pts:
            d.ellipse((px - w / 2, py - w / 2, px + w / 2, py + w / 2), fill=INK + (255,))
        # point eases along the S and back, so the loop is seamless
        u = 0.5 - 0.5 * math.cos(2 * math.pi * t)
        px, py = pts[int(u * (len(pts) - 1))]; pr = ms * 0.036
        d.ellipse((px - pr, py - pr, px + pr, py + pr), fill=ACC + (255,))
        layer = Image.new("RGBA", (WW, HH), (0, 0, 0, 0)); layer.alpha_composite(L, (mx, my))
        im = glow(im, layer, ms * 0.016)
        dd = ImageDraw.Draw(im)
        ph = 0.5 + 0.5 * math.sin(2 * math.pi * t * 2)
        cxr, cyr = WW - 70 * K, 70 * K; txt = "Q-DAY ALARM ARMED"; tw = dd.textlength(txt, font=f_small)
        dd.ellipse((cxr - tw - 30 * K, cyr - 6 * K, cxr - tw - 18 * K, cyr + 6 * K), fill=(127, 231, 196, int(140 + 115 * ph)))
        dd.text((cxr, cyr), txt, font=f_small, fill=ACC + (220,), anchor="rm")
        fr = im.convert("RGB").resize((W, H), Image.LANCZOS)
        proc.stdin.write(fr.tobytes())
        if k % 2 == 0: frames.append(fr)
    proc.stdin.close(); proc.wait()
    pal = frames[0].quantize(colors=128, method=Image.Quantize.MEDIANCUT)
    gq = [f.quantize(palette=pal, dither=Image.Dither.NONE) for f in frames]
    gq[0].save(out_mp4.rsplit(".", 1)[0] + ".gif", save_all=True, append_images=gq[1:], duration=int(1000 / 15), loop=0, optimize=True)

if __name__ == "__main__" and "anim" in sys.argv:
    banner_anim("/root/brand/qs/Sleeve banner 3x1 (animated).mp4")
