#!/usr/bin/env python3
"""Remove pole vibration from the pulpit camera, zooming only when needed.

Tracks the whole-frame shift between consecutive frames (phase correlation in
several still regions at half resolution, sub-pixel peaks, median across
regions) and keeps only the fast part (slower than SMOOTH seconds passes
through). Small jitter (under MIN_SHAKE px) is left alone with no zoom. For
each bigger bump the crop eases in over RAMP seconds beforehand, holds just
deep enough for that bump (capped at MAX_MARGIN px per edge, about 6% zoom),
and eases back out over RAMP seconds after. Stretches listed in SKIP.json
(slide shots, where the speaker is a small inset) are not tracked or corrected.

Usage: python3 sermon/stabilize.py CAM.mp4 START DURATION OUT [SKIP.json]
Writes OUT.filter (the ffmpeg filter chain for the camera), OUT.cmd and
OUT.shake.npy (tracking, reused on re-runs).
Needs numpy.
"""
import json
import subprocess
import sys

import numpy as np

FPS = 30
SMOOTH = 2  # s
MIN_SHAKE = 4  # px
MAX_MARGIN = 32  # px per edge
PAD = 64  # px, room for the shake shift before the zoom hides it
RAMP = 10  # s
HALF_W, HALF_H = 960, 540
# x, y, w, h at half resolution: lower wall and screen edges on both sides,
# kept clear of the pulpit, where the speaker moves
REGIONS = [(0, 280, 256, 128), (704, 280, 256, 128), (20, 50, 128, 256), (812, 50, 128, 256), (300, 280, 360, 128)]


def phase_shift(a, b):
    h, w = a.shape
    win = np.outer(np.hanning(h), np.hanning(w))
    r = np.fft.fft2((a - a.mean()) * win) * np.conj(np.fft.fft2((b - b.mean()) * win))
    r = np.fft.ifft2(r / (np.abs(r) + 1e-9)).real
    y, x = np.unravel_index(r.argmax(), r.shape)
    peak = r[y, x]

    def refine(line, c):
        left, right = line[(c - 1) % len(line)], line[(c + 1) % len(line)]
        return c + (left - right) / (2 * (left - 2 * peak + right) + 1e-9)

    xs, ys = refine(r[y, :], x), refine(r[:, x], y)
    return (xs - w if xs > w / 2 else xs), (ys - h if ys > h / 2 else ys), peak


def track(path, start, duration):
    proc = subprocess.Popen(
        ['ffmpeg', '-v', 'error', '-ss', str(start), '-t', str(duration), '-i', path,
         '-vf', f'scale={HALF_W}:{HALF_H},format=gray', '-f', 'rawvideo', '-'],
        stdout=subprocess.PIPE)
    size = HALF_W * HALF_H
    prev, steps = None, []
    assert proc.stdout
    while True:
        buf = proc.stdout.read(size)
        if len(buf) < size:
            break
        frame = np.frombuffer(buf, np.uint8).reshape(HALF_H, HALF_W).astype(np.float32)
        if prev is None:
            steps.append((0.0, 0.0))
        else:
            est = []
            for x, y, w, h in REGIONS:
                sx, sy, peak = phase_shift(frame[y:y + h, x:x + w], prev[y:y + h, x:x + w])
                if peak > 0.05:
                    est.append((sx, sy))
            steps.append(tuple(np.median(est, 0)) if est else (0.0, 0.0))
        prev = frame
    proc.wait()
    return np.cumsum(np.array(steps), 0) * 2  # full-resolution px


def main():
    path, start, duration, out = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), sys.argv[4]
    skip = json.load(open(sys.argv[5])) if len(sys.argv) > 5 else []
    n = int(round(duration * FPS))
    # camera stretches between slide shots
    spans, t = [], 0.0
    for a, b in sorted(skip) + [[duration, duration]]:
        if a > t:
            spans.append((t, a))
        t = max(t, b)
    cache = out + '.shake.npy'
    try:
        shake = np.load(cache)
        assert len(shake) == n
        spans = []
    except (OSError, AssertionError):
        shake = np.zeros((n, 2))
    k = int(FPS * SMOOTH)
    for a, b in spans:
        i0, i1 = int(round(a * FPS)), min(n, int(round(b * FPS)))
        path_px = track(path, start + a, b - a)[: i1 - i0]
        padded = np.pad(path_px, ((k, k), (0, 0)), mode='edge')
        kernel = np.ones(2 * k + 1) / (2 * k + 1)
        slow = np.stack([np.convolve(padded[:, i], kernel, mode='same')[k:-k] for i in range(2)], 1)
        shake[i0:i0 + len(path_px)] = path_px - slow
    for a, b in skip:  # the camera is hidden during slide shots: never zoom for them
        shake[int(a * FPS):int(b * FPS)] = 0
    np.save(cache, shake)
    need = np.abs(shake).max(1)
    need = np.where(need >= MIN_SHAKE, np.minimum(need, MAX_MARGIN), 0)
    # margin(t) = max over bumps of need * (1 - distance / RAMP): eases in and out
    r = int(FPS * RAMP)
    margin = need.copy()
    for d in range(1, r + 1):
        w = 1 - d / r
        margin[d:] = np.maximum(margin[d:], need[:-d] * w)
        margin[:-d] = np.maximum(margin[:-d], need[d:] * w)
    # Zoom: a smooth curve of the margin over time, simplified to a few
    # breakpoints and applied with sub-pixel interpolation (perspective), so it
    # glides instead of stepping a pixel at a time.
    pts = simplify(margin, 0.25)
    margin = np.interp(np.arange(n), pts[:, 0], pts[:, 1])
    limit = np.stack([np.floor(margin * 16 / 9), np.floor(margin)], 1)
    corr = np.clip(shake, -limit, limit).round().astype(int)
    # Shake: whole-pixel shifts at a constant frame size (pad, then a moving crop)
    last = None
    with open(out + '.cmd', 'w') as f:
        for i in range(n):
            dx, dy = corr[i]
            if (dx, dy) != last:
                # half a frame early, so each crop is in place when its frame arrives
                f.write(f'{max(0.0, (i - 0.5) / FPS):.4f} crop x {PAD + dx}, crop y {PAD + dy};\n')
                last = (dx, dy)
    segs = [(int(a), int(b), ma, (mb - ma) / (b - a)) for (a, ma), (b, mb) in zip(pts[:-1], pts[1:])]

    def tree(lo, hi):  # balanced if-tree: ffmpeg's expression parser fails on long flat sums
        if hi - lo == 1:
            a, _, ma, slope = segs[lo]
            return f'({ma:.3f}+{slope:.6f}*(in-{a}))' if ma or slope else '0'
        mid = (lo + hi) // 2
        return f'if(lt(in,{segs[mid][0]}),{tree(lo, mid)},{tree(mid, hi)})'

    my = f'max(0,{tree(0, len(segs))})' if segs else '0'
    mx = f'{my}*16/9'
    persp = (f"perspective=x0='{mx}':y0='{my}':x1='W-{mx}':y1='{my}':x2='{mx}':y2='H-{my}':"
             f"x3='W-{mx}':y3='H-{my}':interpolation=cubic:eval=frame")
    with open(out + '.filter', 'w') as f:
        f.write(f'pad=iw+{2 * PAD}:ih+{2 * PAD}:{PAD}:{PAD},sendcmd=f={out}.cmd,crop=iw-{2 * PAD}:ih-{2 * PAD}:{PAD}:{PAD},{persp}')
    deepest = margin.max()
    print(f'{n} frames: zoomed {(margin > 0.01).mean() * 100:.0f}% of the time, deepest {deepest:.1f} px '
          f'({1080 / (1080 - 2 * deepest) * 100 - 100:.1f}% zoom), {len(pts)} zoom breakpoints, '
          f'{int((np.abs(shake) > MAX_MARGIN).any(1).sum())} frames past the cap', file=sys.stderr)


def simplify(y, tol):
    """Ramer-Douglas-Peucker: the fewest (frame, value) points within tol of y."""
    keep = {0, len(y) - 1}
    stack = [(0, len(y) - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        xs = np.arange(a + 1, b)
        line = y[a] + (y[b] - y[a]) * (xs - a) / (b - a)
        i = int(np.argmax(np.abs(y[a + 1:b] - line)))
        if abs(y[a + 1 + i] - line[i]) > tol:
            keep.add(a + 1 + i)
            stack += [(a, a + 1 + i), (a + 1 + i, b)]
    idx = sorted(keep)
    return np.array([[i, y[i]] for i in idx])

if __name__ == '__main__':
    main()
