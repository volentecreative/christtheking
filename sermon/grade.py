#!/usr/bin/env python3
"""Automatic, steady colour grade for a pulpit camera segment.

Samples a frame every STEP seconds, then computes ONE correction for the whole
segment (no frame-to-frame changes, so nothing pumps):
  white balance  gray-world on near-neutral surfaces, capped at +-10% per channel
  levels         darkest 0.5% to black, brightest 0.5% to white (broadcast
                 16-235 once encoded), stretch capped so it never clips hard
  exposure       midtone gamma so the speaker's face (YuNet face detector)
                 lands near FACE_TARGET; capped at about half a stop either way,
                 so darker or lighter skin is nudged, never forced to one value
  saturation     median colourfulness toward SAT_TARGET, factor 0.9-1.35
Same targets every week and every venue, so faces read the same over months.

Usage: python3 sermon/grade.py CAM.mp4 START DURATION > grade.json
Prints {"filter": "<ffmpeg filter chain>", "stats": {...}}. Needs numpy, opencv.
"""
import json
import math
import os
import subprocess
import sys

import cv2
import numpy as np

STEP = 5  # s between sampled frames
W, H = 960, 540
FACE_TARGET = 0.56  # face luma after grading, 0-1 full range (about 60 IRE)
MAX_STOPS = 0.5  # exposure correction limit
SAT_TARGET = 0.30
MODEL = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'models', 'face_detection_yunet_2023mar.onnx')


def frames(path, start, duration):
    raw = subprocess.run(
        ['ffmpeg', '-v', 'error', '-ss', str(start), '-t', str(duration), '-i', path,
         '-vf', f'fps=1/{STEP},scale={W}:{H}', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'],
        capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(-1, H, W, 3)


def luma(rgb):
    return rgb @ np.array([0.2126, 0.7152, 0.0722])


def main():
    path, start, duration = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
    imgs = frames(path, start, duration)
    f = imgs[:, ::2, ::2].astype(np.float64) / 255  # every other pixel is plenty for statistics

    # white balance from near-neutral, mid-brightness pixels
    mx, mn = f.max(-1), f.min(-1)
    # near-neutral surfaces (screen, gray clothing, trim) including ones a
    # colour cast has tinted; balanced fully back to gray
    neutral = ((mx - mn) < 0.20) & (f.mean(-1) > 0.25) & (mx < 0.97)
    means = f[neutral].mean(0) if neutral.sum() > 1000 else np.ones(3)
    gains = np.clip(means.mean() / means, 0.90, 1.10)
    gains /= gains[1]
    f = np.clip(f * gains, 0, 1)

    y = luma(f)
    black = float(min(np.percentile(y, 0.5), 0.10))
    white = float(max(np.percentile(y, 99.5), 0.85))

    # faces: largest confident face per sampled frame, luma of its central area
    det = cv2.FaceDetectorYN.create(MODEL, '', (W, H), 0.8)
    face_y = []
    for img in imgs:
        yy = luma(np.clip(img.astype(np.float32) / 255 * gains, 0, 1))
        _, faces = det.detect(cv2.cvtColor(img, cv2.COLOR_RGB2BGR))
        if faces is None:
            continue
        x, top, w, h = max(faces, key=lambda r: r[2] * r[3])[:4].astype(int)
        cx, cy = x + w // 2, top + h // 2
        patch = yy[max(0, cy - h // 4):cy + h // 4, max(0, cx - w // 4):cx + w // 4]
        if patch.size:
            face_y.append(float(np.median(patch)))
    leveled = lambda v: min(max((v - black) / (white - black), 1e-3), 1)  # noqa: E731
    gamma = 1.0
    face = float(np.median(face_y)) if face_y else None
    if face is not None:
        fl = leveled(face)
        target = fl * min(max(FACE_TARGET / fl, 2 ** -MAX_STOPS), 2 ** MAX_STOPS)
        gamma = math.log(target) / math.log(fl)

    # curve: levels + gamma, sampled for ffmpeg's curves filter
    pts = []
    for x in np.linspace(0, 1, 11):
        v = leveled(x) if x > black else 0.0
        pts.append(f'{x:.3f}/{min(1.0, v ** gamma):.3f}')

    hsv = cv2.cvtColor((np.clip(f, 0, 1) * 255).astype(np.uint8).reshape(-1, W // 2, 3), cv2.COLOR_RGB2HSV)
    s, v = hsv[..., 1].astype(np.float32) / 255, hsv[..., 2]
    sat = float(np.median(s[v > 40]))
    sat_factor = float(np.clip(SAT_TARGET / max(sat, 1e-3), 0.9, 1.35))

    chain = (f'colorchannelmixer=rr={gains[0]:.4f}:gg={gains[1]:.4f}:bb={gains[2]:.4f},'
             f"curves=master='{' '.join(pts)}',eq=saturation={sat_factor:.3f}")
    json.dump({'filter': chain, 'stats': {
        'frames': len(imgs), 'faces_found': len(face_y), 'face_luma': face, 'black': black, 'white': white,
        'gamma': gamma, 'wb_gains': [round(float(g), 4) for g in gains], 'saturation': sat,
        'saturation_factor': sat_factor}}, sys.stdout, indent=1)
    print()


if __name__ == '__main__':
    main()
