"""Pick a video thumbnail from a finished cut, and learn from Josh's labels.

Hard rules (a frame that breaks one is never picked):
  eyes closed, looking down at notes, grin or "EEE" mouth, jaw wide open,
  hand over the face, head turned well off the speaker's usual angle.
Ranking: a small logistic model trained on every frame Josh has labeled good or
no-go (sermon/thumbnail-labels.jsonl), plus a nudge for sharpness and stillness.

How a frame is measured: the speaker's face is found with YuNet; MediaPipe's
face landmarker on a crop around it gives 52 expression scores and head pose;
MediaPipe's hand landmarker on the upper body finds hands (and hands on the face).

Usage:
  python3 sermon/thumbnail.py pick CUT.mp4 OUT.jpg [SHOTS.json] > scan.json
      scan every camera stretch, write the best frame, print every candidate
  python3 sermon/thumbnail.py label CUT.mp4 SCAN.json NAME T:good T:bad ...
      measure frames at those times and add them to the labels file
  python3 sermon/thumbnail.py check
      leave-one-out accuracy of the model on the labels so far
SHOTS.json: slide-shot spans [[a, b], ...] to skip (seconds in the cut).
Needs Python with mediapipe (3.12 works) and opencv.
"""
import json
import subprocess
import sys
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
from mediapipe.tasks.python import BaseOptions, vision

STEP = 2.0
EDGE = 3.0  # keep away from the start, the end, and slide-shot edges (fades)
W, H = 1920, 1080
HERE = Path(__file__).parent
MODELS = HERE / 'models'
LABELS = HERE / 'thumbnail-labels.jsonl'

# hard limits, calibrated on Josh's labels
MAX_BLINK = 0.35
MAX_LOOK_DOWN = 0.35
MAX_SMILE = 0.35
MAX_STRETCH = 0.30
MAX_JAW = 0.50
MAX_HAND_ON_FACE = 0.10
MAX_TURN = 12  # degrees off this speaker's usual head angle


def frame_at(path, t, w=W, h=H):
    raw = subprocess.run(
        ['ffmpeg', '-v', 'error', '-ss', f'{t:.3f}', '-i', path, '-frames:v', '1',
         '-vf', f'scale={w}:{h}', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-'],
        capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(h, w, 3) if len(raw) == w * h * 3 else None


def duration(path):
    out = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration',
                          '-of', 'csv=p=0', path], capture_output=True, text=True, check=True)
    return float(out.stdout)


def crop(img, x0, y0, x1, y1):
    x0, y0 = max(0, int(x0)), max(0, int(y0))
    return img[y0:int(y1), x0:int(x1)], x0, y0


class Judge:
    def __init__(self):
        self.yunet = cv2.FaceDetectorYN.create(
            str(MODELS / 'face_detection_yunet_2023mar.onnx'), '', (W, H), 0.6)
        self.face = vision.FaceLandmarker.create_from_options(vision.FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(MODELS / 'face_landmarker.task')),
            output_face_blendshapes=True, output_facial_transformation_matrixes=True, num_faces=1))
        self.hands = vision.HandLandmarker.create_from_options(vision.HandLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(MODELS / 'hand_landmarker.task')), num_hands=2))

    def measure(self, path, t):
        img, prev = frame_at(path, t), frame_at(path, t - 0.33)
        if img is None or prev is None:
            return None
        _, faces = self.yunet.detect(img)
        if faces is None:
            return None
        x, y, w, h = max(faces, key=lambda f: f[2] * f[3])[:4]
        cx, cy, s = x + w / 2, y + h / 2, max(w, h) * 1.6
        head, _, _ = crop(img, cx - s, cy - s, cx + s, cy + s)
        if head.size == 0:
            return None
        r = self.face.detect(mp.Image(image_format=mp.ImageFormat.SRGB,
                                      data=cv2.cvtColor(cv2.resize(head, (512, 512)), cv2.COLOR_BGR2RGB)))
        if not r.face_blendshapes:
            return None
        bs = {c.category_name: round(c.score, 4) for c in r.face_blendshapes[0] if c.category_name != '_neutral'}
        m = np.array(r.facial_transformation_matrixes[0])[:3, :3]
        yaw = float(np.degrees(np.arctan2(-m[2, 0], np.hypot(m[0, 0], m[1, 0]))))
        pitch = float(np.degrees(np.arctan2(m[2, 1], m[2, 2])))
        roll = float(np.degrees(np.arctan2(m[1, 0], m[0, 0])))
        body, bx, by = crop(img, cx - s * 2.5, cy - s, cx + s * 2.5, cy + s * 4)
        hr = self.hands.detect(mp.Image(image_format=mp.ImageFormat.SRGB,
                                        data=cv2.cvtColor(body, cv2.COLOR_BGR2RGB)))
        on_face, hand_height = 0.0, 0.0
        for hand in hr.hand_landmarks:
            px = np.array([[p.x * body.shape[1] + bx, p.y * body.shape[0] + by] for p in hand])
            inside = (px[:, 0] > x) & (px[:, 0] < x + w) & (px[:, 1] > y) & (px[:, 1] < y + h)
            on_face = max(on_face, float(inside.mean()))
            hand_height = max(hand_height, float((y + h * 4 - px[:, 1].mean()) / (h * 4)))  # 1 = at the chin
        face_px = cv2.cvtColor(crop(img, x, y, x + w, y + h)[0], cv2.COLOR_BGR2GRAY)
        small, small_prev = (cv2.resize(i, (480, 270)).astype(np.int16) for i in (img, prev))
        pair = lambda k: (bs[k + 'Left'] + bs[k + 'Right']) / 2
        return dict(
            t=t, blink=pair('eyeBlink'), look_down=pair('eyeLookDown'), smile=pair('mouthSmile'),
            stretch=pair('mouthStretch'), jaw=bs['jawOpen'], yaw=yaw, pitch=pitch, roll=roll,
            hands=len(hr.hand_landmarks), hand_height=hand_height, hand_on_face=on_face,
            sharp=float(cv2.Laplacian(face_px, cv2.CV_64F).var()),
            still=float(np.abs(small - small_prev).mean()), bs=bs)


def features(r):
    """The few measurements that separate Josh's good frames from his no-gos (2026-12-21,
    27 labels): eyes open, eyes up and not reading, head level not tipped down, still."""
    bs = r['bs']
    return np.array([
        r['blink'], r['look_down'], (bs['eyeLookUpLeft'] + bs['eyeLookUpRight']) / 2,
        r['pitch'] / 30, min(r['still'], 10) / 10])


def rejected(r):
    why = []
    if r['blink'] > MAX_BLINK: why.append('eyes closed')
    if r['look_down'] > MAX_LOOK_DOWN: why.append('looking down')
    if r['smile'] > MAX_SMILE or r['stretch'] > MAX_STRETCH: why.append('grin')
    if r['jaw'] > MAX_JAW: why.append('mouth wide open')
    if r['hand_on_face'] > MAX_HAND_ON_FACE: why.append('hand on face')
    if r['turn'] > MAX_TURN: why.append('turned away')
    return why


def load_labels():
    if not LABELS.exists():
        return []
    return [json.loads(line) for line in LABELS.read_text().splitlines() if line.strip()]


def fit(labels, l2=1.0):
    """Logistic regression on standardized features (numpy only; tiny data, strong L2)."""
    X = np.array([features(l) for l in labels])
    y = np.array([{'good': 1.0, 'ok': 0.5}.get(l['label'], 0.0) for l in labels])  # 'ok' = decent
    mu, sd = X.mean(0), X.std(0) + 1e-6
    Z = (X - mu) / sd
    w, b = np.zeros(Z.shape[1]), 0.0
    for _ in range(3000):
        p = 1 / (1 + np.exp(-(Z @ w + b)))
        w -= 0.05 * (Z.T @ (p - y) / len(y) + l2 * w / len(y))
        b -= 0.05 * float((p - y).mean())
    return lambda r: float(1 / (1 + np.exp(-(((features(r) - mu) / sd) @ w + b))))


def pick(path, out, skip):
    judge = Judge()
    rows, t = [], EDGE
    while t < duration(path) - EDGE:
        if not any(a - EDGE < t < b + EDGE for a, b in skip):
            m = judge.measure(path, t)
            if m:
                rows.append(m)
        t += STEP
    if not rows:
        sys.exit('no usable face found')
    usual_yaw = float(np.median([r['yaw'] for r in rows]))
    for r in rows:
        r['usual_yaw'] = usual_yaw
        r['turn'] = abs(r['yaw'] - usual_yaw)
        r['rejected'] = rejected(r)
    labels = load_labels()
    model = fit(labels) if {'good', 'bad'} <= {l['label'] for l in labels} else (lambda r: 0.5)
    ok = [r for r in rows if not r['rejected']] or rows
    sharp = np.array([r['sharp'] for r in ok])
    for r in ok:
        r['liked'] = model(r)
        r['score'] = r['liked'] + 0.1 * float((sharp < r['sharp']).mean())
    rows.sort(key=lambda r: (bool(r['rejected']), -r.get('score', 0)))
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', f"{rows[0]['t']:.3f}", '-i', path,
                    '-frames:v', '1', '-q:v', '2', out], check=True)
    json.dump(rows, sys.stdout, indent=1)
    print(f"\n{len(rows)} frames, {len(ok)} pass the rules, model from {len(labels)} labels; "
          f"picked {rows[0]['t']:.1f}s -> {out}", file=sys.stderr)


def label(path, scan, name, marks):
    usual_yaw = json.load(open(scan))[0]['usual_yaw']
    judge = Judge()
    with LABELS.open('a') as f:
        for mark in marks:
            t, verdict = mark.split(':')
            m = judge.measure(path, float(t))
            if not m:
                print(f'{t}: no face, skipped', file=sys.stderr)
                continue
            m.update(source=name, label=verdict, usual_yaw=usual_yaw, turn=abs(m['yaw'] - usual_yaw))
            f.write(json.dumps(m) + '\n')
            print(f'{name} {t} {verdict}', file=sys.stderr)


def check():
    labels = load_labels()
    sure = [i for i, l in enumerate(labels) if l['label'] != 'ok']
    hits = sum((fit(labels[:i] + labels[i + 1:])(labels[i]) > 0.5) == (labels[i]['label'] == 'good')
               for i in sure)
    print(f'leave-one-out: {hits}/{len(sure)} good/no-go labels predicted right '
          f'({len(labels) - len(sure)} decent labels also used)')


if __name__ == '__main__':
    cmd, args = sys.argv[1], sys.argv[2:]
    if cmd == 'pick':
        pick(args[0], args[1], json.load(open(args[2])) if len(args) > 2 else [])
    elif cmd == 'label':
        label(args[0], args[1], args[2], args[3:])
    elif cmd == 'check':
        check()
