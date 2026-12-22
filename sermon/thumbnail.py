"""Pick a video thumbnail from a finished cut.

Samples the camera-only stretches every STEP seconds, finds the speaker's face
(YuNet), and scores each frame on:
  facing      the nose sits between the eyes (not turned away)
  head up     the nose sits high between eyes and mouth (not reading notes)
  sharpness   Laplacian variance inside the face
  stillness   small difference from the frame a third of a second earlier
Writes the best frame as a 1920x1080 JPEG and prints the top candidates.

Usage: python3 sermon/thumbnail.py CUT.mp4 OUT.jpg [SHOTS.json]
  SHOTS.json: slide-shot spans [[a, b], ...] to skip (seconds in the cut).
"""
import json
import subprocess
import sys
from pathlib import Path

import cv2
import numpy as np

STEP = 2.0
EDGE = 3.0  # keep away from the start, the end, and slide-shot edges (fades)
W, H = 960, 540
MODEL = str(Path(__file__).with_name('models') / 'face_detection_yunet_2023mar.onnx')


def frame_at(path, t):
    raw = subprocess.run(
        ['ffmpeg', '-v', 'error', '-ss', f'{t:.3f}', '-i', path, '-frames:v', '1',
         '-vf', f'scale={W}:{H}', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-'],
        capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(H, W, 3) if len(raw) == W * H * 3 else None


def duration(path):
    out = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration',
                          '-of', 'csv=p=0', path], capture_output=True, text=True, check=True)
    return float(out.stdout)


def score(img, prev, det):
    _, faces = det.detect(img)
    if faces is None:
        return None
    f = max(faces, key=lambda f: f[2] * f[3])
    x, y, w, h = (int(v) for v in f[:4])
    if f[14] < 0.8 or w < 40:
        return None
    reye, leye, nose, rmouth, lmouth = f[4:14].reshape(5, 2)
    eye_d = np.linalg.norm(leye - reye)
    mid_eye = (leye + reye) / 2
    facing = 1 - min(1, abs(nose[0] - mid_eye[0]) / (0.35 * eye_d))
    # nose height between eye line and mouth line: the nose drops toward the
    # mouth when the head tips down to read notes
    mouth_y = (rmouth[1] + lmouth[1]) / 2
    head_up = 1 - (nose[1] - mid_eye[1]) / max(1.0, mouth_y - mid_eye[1])
    face = cv2.cvtColor(img[max(0, y):y + h, max(0, x):x + w], cv2.COLOR_BGR2GRAY)
    sharp = cv2.Laplacian(face, cv2.CV_64F).var()
    still = float(np.abs(img.astype(np.int16) - prev.astype(np.int16)).mean()) if prev is not None else 99
    return dict(facing=float(facing), head_up=float(head_up), sharp=float(sharp), still=still, box=[x, y, w, h])


def main():
    path, out = sys.argv[1], sys.argv[2]
    skip = json.load(open(sys.argv[3])) if len(sys.argv) > 3 else []
    dur = duration(path)
    det = cv2.FaceDetectorYN.create(MODEL, '', (W, H), 0.7)
    rows = []
    t = EDGE
    while t < dur - EDGE:
        if not any(a - EDGE < t < b + EDGE for a, b in skip):
            img, prev = frame_at(path, t), frame_at(path, t - 0.33)
            s = img is not None and score(img, prev, det)
            if s:
                rows.append(dict(t=t, **s))
        t += STEP
    if not rows:
        sys.exit('no usable face found')
    # rank each measure across the candidates so no unit dominates
    def rank(key, reverse=False):
        vals = np.array([r[key] for r in rows])
        order = np.argsort(-vals if not reverse else vals)
        rk = np.empty(len(vals))
        rk[order] = np.linspace(1, 0, len(vals))
        return rk
    total = (rank('facing') + 3 * rank('head_up') + rank('sharp') + rank('still', reverse=True))
    for r, s in zip(rows, total):
        r['score'] = float(s)
    rows.sort(key=lambda r: -r['score'])
    best = rows[0]
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', f"{best['t']:.3f}", '-i', path,
                    '-frames:v', '1', '-q:v', '2', out], check=True)
    json.dump(rows[:8], sys.stdout, indent=1)
    print(f"\n{len(rows)} candidates; picked {best['t']:.1f}s -> {out}", file=sys.stderr)


if __name__ == '__main__':
    main()
