"""Sleeve logo and 3:1 animated banner, in the site's look: near-black navy, electric blue, Oxanium."""
import math, subprocess, sys
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

BG = (2, 4, 11); ACC = (143, 193, 255); ACC2 = (61, 123, 255); INK = (232, 241, 255); DIM = (140, 155, 184)
OX = "/home/claude/Oxanium.ttf"

def font(size, w):
    f = ImageFont.truetype(OX, int(size)); f.set_variation_by_axes([w]); return f

def glow(layer, r, a=1.0):
    g = layer.filter(ImageFilter.GaussianBlur(r))
    if a != 1.0:
        al = g.split()[3].point(lambda v: int(v * a)); g.putalpha(al)
    return g

def mark(S, slide=0.0, tilt=12, pulse=0.0):
    """The mark on a transparent S x S canvas: a card slipping into its sleeve. slide 0 = resting, 1 = lifted out."""
    im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    u = S / 100.0
    lw = max(2, int(2.1 * u))
    card = Image.new("RGBA", (S, S), (0, 0, 0, 0)); d = ImageDraw.Draw(card)
    cw, ch = 34 * u, 50 * u; cx, cy = 50 * u, 40 * u - slide * 16 * u
    d.rounded_rectangle((cx - cw / 2, cy - ch / 2, cx + cw / 2, cy + ch / 2), radius=4.5 * u, outline=ACC + (255,), width=lw,
                        fill=ACC2 + (34,))
    # the qubit on the card: a dot riding its orbit
    ox, oy = cx, cy - 8 * u
    d.ellipse((ox - 9 * u, oy - 3.4 * u, ox + 9 * u, oy + 3.4 * u), outline=ACC + (190,), width=max(1, int(1.3 * u)))
    r = (2.3 + 0.5 * math.sin(2 * math.pi * pulse)) * u
    a = math.radians(-35 + 360 * pulse)
    px, py = ox + 9 * u * math.cos(a), oy + 3.4 * u * math.sin(a)
    d.ellipse((px - r, py - r, px + r, py + r), fill=INK + (255,))
    card = card.rotate(-tilt, resample=Image.BICUBIC, center=(cx, cy + ch / 2))
    # the sleeve: a slim pocket just wider than the card, with a notch in its mouth
    pocket = Image.new("RGBA", (S, S), (0, 0, 0, 0)); p = ImageDraw.Draw(pocket)
    l, r_, top, bot = 27 * u, 73 * u, 56 * u, 90 * u
    # body with rounded bottom corners only: draw it taller, then cut everything above the mouth
    p.rounded_rectangle((l, top - 12 * u, r_, bot), radius=4.5 * u, fill=(6, 12, 30, 255), outline=ACC2 + (255,), width=lw)
    a = np.array(pocket); a[: int(top), :, 3] = 0; pocket = Image.fromarray(a); p = ImageDraw.Draw(pocket)
    # the mouth, with a thumb notch
    p.line([(l, top), (43 * u, top)], fill=ACC2 + (255,), width=lw)
    p.arc((43 * u, top - 5 * u, 57 * u, top + 5 * u), 0, 180, fill=ACC2 + (255,), width=lw)
    p.line([(57 * u, top), (r_, top)], fill=ACC2 + (255,), width=lw)
    im = Image.alpha_composite(im, glow(card, 3.5 * u, 0.85))
    im = Image.alpha_composite(im, card)
    im = Image.alpha_composite(im, glow(pocket, 3 * u, 0.55))
    im = Image.alpha_composite(im, pocket)
    return im


def bg(W, H, cx, cy, rad, strength=0.55):
    y, x = np.mgrid[0:H, 0:W].astype(np.float32)
    dd = np.sqrt(((x - cx) / rad) ** 2 + ((y - cy) / (rad * 0.8)) ** 2)
    g = np.clip(1 - dd, 0, 1) ** 2.2 * strength
    base = np.array(BG, np.float32); col = np.array((20, 46, 120), np.float32)
    return base + g[..., None] * (col - base)

# ---------- logo ----------
def logo(path, S=1024):
    arr = bg(S, S, S * 0.5, S * 0.42, S * 0.75, 0.75)
    im = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8)).convert("RGBA")
    m = mark(int(S * 0.86), pulse=0.1)
    im.alpha_composite(m, (int(S * 0.07), int(S * 0.06)))
    im.convert("RGB").save(path)

def logo_mark(path, S=1024):
    mark(S, pulse=0.15).save(path)

def wordmark(path, W=2400, H=600):
    im = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    m = mark(int(H * 0.92), pulse=0.15); im.alpha_composite(m, (0, int(H * 0.04)))
    d = ImageDraw.Draw(im); f = font(H * 0.42, 300)
    x = H * 0.98
    for ch in "SLEEVE":
        d.text((x, H * 0.62), ch, font=f, fill=INK + (255,), anchor="ls"); x += d.textlength(ch, font=f) + H * 0.16
    im.save(path)

# ---------- banner ----------
def banner(out_mp4, W=1500, H=500, FPS=30, SECS=6, K=2):
    WW, HH = W * K, H * K
    base = bg(WW, HH, WW * 0.31, HH * 0.48, WW * 0.42, 0.7) + bg(WW, HH, WW * 0.9, -HH * 0.1, WW * 0.35, 0.35) - np.array(BG, np.float32)
    # faint dot grid, fading in towards the right
    grid = Image.new("RGBA", (WW, HH), (0, 0, 0, 0)); gd = ImageDraw.Draw(grid)
    for gx in range(int(WW * 0.42), WW, 26 * K):
        for gy in range(18 * K, HH, 26 * K):
            a = int(34 * (gx - WW * 0.42) / (WW * 0.58))
            gd.ellipse((gx - K, gy - K, gx + K, gy + K), fill=ACC + (a,))
    f_word = font(104 * K, 300); f_tag = font(30 * K, 300); f_small = font(18 * K, 400)
    N = FPS * SECS
    proc = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
                             "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "slow", "-crf", "18", "-movflags", "+faststart", "-an", out_mp4],
                            stdin=subprocess.PIPE)
    frames = []
    for k in range(N):
        t = k / N
        # card lifts out and drops back in once per loop; the qubit orbits
        lift = max(0.0, math.sin(2 * math.pi * t)) ** 2 * 0.5
        sweep = -0.3 * WW + ((t * 1.0) % 1.0) * 1.6 * WW
        y, x = np.mgrid[0:HH:4, 0:WW:4].astype(np.float32)
        band = np.exp(-(((x + y * 0.35) - sweep) / (WW * 0.05)) ** 2) * 9.0
        band = np.array(Image.fromarray(band).resize((WW, HH), Image.BILINEAR))
        arr = np.clip(base + band[..., None] * np.array([0.6, 0.8, 1.0], np.float32), 0, 255).astype(np.uint8)
        im = Image.fromarray(arr).convert("RGBA")
        im.alpha_composite(grid)
        d = ImageDraw.Draw(im)
        # hairline frame with corner ticks
        m = 22 * K
        d.rounded_rectangle((m, m, WW - m, HH - m), radius=22 * K, outline=ACC2 + (60,), width=K)
        for (cx, cy, dx, dy) in ((m, m, 1, 1), (WW - m, m, -1, 1), (m, HH - m, 1, -1), (WW - m, HH - m, -1, -1)):
            d.line([(cx + dx * 12 * K, cy), (cx + dx * 40 * K, cy)], fill=ACC + (200,), width=K)
            d.line([(cx, cy + dy * 12 * K), (cx, cy + dy * 40 * K)], fill=ACC + (200,), width=K)
        mk = mark(int(330 * K), slide=lift, pulse=t)
        im.alpha_composite(mk, (int(300 * K), int(80 * K)))
        # wordmark, letter-spaced
        x0, yb = 680 * K, 300 * K
        for i, ch in enumerate("SLEEVE"):
            d.text((x0, yb), ch, font=f_word, fill=INK + (255,), anchor="ls"); x0 += d.textlength(ch, font=f_word) + 22 * K
        d.line([(684 * K, 324 * K), (684 * K + 120 * K, 324 * K)], fill=ACC2 + (255,), width=2 * K)
        d.text((684 * K, 378 * K), "Memecoins with a quantum-safe backup key", font=f_tag, fill=DIM + (255,), anchor="ls")
        # live alarm chip, top right
        ph = 0.5 + 0.5 * math.sin(2 * math.pi * t * 2)
        cxr, cyr = WW - 70 * K, 70 * K
        txt = "Q-DAY ALARM ARMED"
        tw = d.textlength(txt, font=f_small)
        d.ellipse((cxr - tw - 30 * K, cyr - 6 * K, cxr - tw - 18 * K, cyr + 6 * K), fill=(127, 231, 196, int(140 + 115 * ph)))
        d.text((cxr, cyr), txt, font=f_small, fill=ACC + (220,), anchor="rm")
        d.text((WW - 70 * K, HH - 66 * K), "ETHEREUM", font=f_small, fill=DIM + (200,), anchor="rm")
        fr = im.convert("RGB").resize((W, H), Image.LANCZOS)
        proc.stdin.write(fr.tobytes())
        if k % 2 == 0: frames.append(fr)
        if k == 0: fr.save(out_mp4.rsplit(".", 1)[0] + "-still.png")
    proc.stdin.close(); proc.wait()
    # GIF (15 fps) for places that won't take video
    pal = frames[0].quantize(colors=128, method=Image.Quantize.MEDIANCUT)
    gq = [f.quantize(palette=pal, dither=Image.Dither.NONE) for f in frames]
    gq[0].save(out_mp4.rsplit(".", 1)[0] + ".gif", save_all=True, append_images=gq[1:], duration=int(1000 / 15), loop=0, optimize=True)

# ---------- static banner (one still image, made for it rather than a video frame) ----------
def banner_still(out_png, W=1500, H=500, K=4, lift=0.32):
    WW, HH = W * K, H * K
    base = bg(WW, HH, WW * 0.31, HH * 0.48, WW * 0.42, 0.7) + bg(WW, HH, WW * 0.9, -HH * 0.1, WW * 0.35, 0.35) - np.array(BG, np.float32)
    # one soft diagonal light, held still behind the wordmark
    y, x = np.mgrid[0:HH:4, 0:WW:4].astype(np.float32)
    band = np.exp(-(((x + y * 0.35) - WW * 0.56) / (WW * 0.09)) ** 2) * 6.0
    band = np.array(Image.fromarray(band).resize((WW, HH), Image.BILINEAR))
    arr = np.clip(base + band[..., None] * np.array([0.6, 0.8, 1.0], np.float32), 0, 255).astype(np.uint8)
    im = Image.fromarray(arr).convert("RGBA")
    grid = Image.new("RGBA", (WW, HH), (0, 0, 0, 0)); gd = ImageDraw.Draw(grid)
    for gx in range(int(WW * 0.42), WW, 26 * K):
        for gy in range(18 * K, HH, 26 * K):
            a = int(34 * (gx - WW * 0.42) / (WW * 0.58))
            gd.ellipse((gx - K, gy - K, gx + K, gy + K), fill=ACC + (a,))
    im.alpha_composite(grid)
    d = ImageDraw.Draw(im)
    m = 22 * K
    d.rounded_rectangle((m, m, WW - m, HH - m), radius=22 * K, outline=ACC2 + (60,), width=K)
    for (cx, cy, dx, dy) in ((m, m, 1, 1), (WW - m, m, -1, 1), (m, HH - m, 1, -1), (WW - m, HH - m, -1, -1)):
        d.line([(cx + dx * 12 * K, cy), (cx + dx * 40 * K, cy)], fill=ACC + (200,), width=K)
        d.line([(cx, cy + dy * 12 * K), (cx, cy + dy * 40 * K)], fill=ACC + (200,), width=K)
    im.alpha_composite(mark(int(330 * K), slide=lift, pulse=0.25), (int(300 * K), int(80 * K)))
    f_word = font(104 * K, 300); f_tag = font(30 * K, 300); f_small = font(18 * K, 400)
    x0, yb = 680 * K, 300 * K
    for ch in "SLEEVE":
        d.text((x0, yb), ch, font=f_word, fill=INK + (255,), anchor="ls"); x0 += d.textlength(ch, font=f_word) + 22 * K
    d.line([(684 * K, 324 * K), (684 * K + 120 * K, 324 * K)], fill=ACC2 + (255,), width=2 * K)
    d.text((684 * K, 378 * K), "Memecoins with a quantum-safe backup key", font=f_tag, fill=DIM + (255,), anchor="ls")
    cxr, cyr = WW - 70 * K, 70 * K
    txt = "Q-DAY ALARM ARMED"; tw = d.textlength(txt, font=f_small)
    d.ellipse((cxr - tw - 30 * K, cyr - 6 * K, cxr - tw - 18 * K, cyr + 6 * K), fill=(127, 231, 196, 255))
    d.text((cxr, cyr), txt, font=f_small, fill=ACC + (220,), anchor="rm")
    d.text((WW - 70 * K, HH - 66 * K), "ETHEREUM", font=f_small, fill=DIM + (200,), anchor="rm")
    big = im.convert("RGB")
    big.resize((W * 2, H * 2), Image.LANCZOS).save(out_png.replace(".png", " (3000x1000).png"), optimize=True)
    big.resize((W, H), Image.LANCZOS).save(out_png, optimize=True)

if __name__ == "__main__":
    if "still" in sys.argv:
        banner_still("/root/brand/Sleeve banner 3x1.png"); sys.exit()
    import sys
    logo("/root/brand/Sleeve logo.png"); logo_mark("/root/brand/Sleeve mark (transparent).png"); wordmark("/root/brand/Sleeve wordmark.png")
    if "banner" in sys.argv:
        banner("/root/brand/Sleeve banner 3x1.mp4")
