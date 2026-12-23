"""Pick a video thumbnail from a finished cut with plain rules that work for any speaker.

No-go rules (a frame that breaks one is never picked):
  eyes closed or lids lowered, eyes looking down at notes, smiling or grinning
  ("EEE" mouth), mouth wide open, hand on the face, hands blurred mid-gesture,
  big body movement.
Ranking of what's left, all measured within this talk so the camera and speaker
don't matter: stiller than the talk's typical frame, sharper than typical, eyes
open, eyes up toward the room.
Cutoffs were set from Josh's ratings (sermon/thumbnail-labels.jsonl) and checked
across speakers: rules learned on one talk had to hold on the other.

How a frame is measured: the speaker's face is found with YuNet; MediaPipe's
face landmarker on a crop around it gives 52 expression scores and head pose;
MediaPipe's hand landmarker on the upper body finds hands (and hands on the face).

Usage:
  python3 sermon/thumbnail.py pick CUT.mp4 OUT.jpg [SHOTS.json] > scan.json
      scan every camera stretch, write the best frame, print every candidate
  python3 sermon/thumbnail.py label CUT.mp4 SCAN.json NAME T:good T:bad ...
      measure frames at those times and add them to the labels file
  python3 sermon/thumbnail.py check
      how the rules and ranking do on the ratings so far, per talk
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

# no-go cutoffs, set from Josh's ratings (2026-12-22, 119 frames, two speakers)
MAX_BLINK = 0.35         # eyes closed
MAX_LOOK_DOWN = 0.29     # eyes down at notes
MAX_SMILE = 0.19         # smiling or grinning
MAX_STRETCH = 0.30       # "EEE" mouth
MAX_JAW = 0.50           # mouth wide open
MOUTH_WEIGHT = 2.0       # prefer lips parted mid-speech (Josh, Dec 22)
CAMERA_WEIGHT = 1.0      # penalize eye contact with the lens (Josh, Dec 22)
MIN_EYE_OPEN = 0.20      # lid gap / eye width of the less-open eye
MAX_HAND_ON_FACE = 0.10
MAX_HAND_BLUR = 20       # pixel change around a hand over one frame (smeared hand)
MAX_BODY_MOTION = 3.5    # pixel change across the body over one frame (big gesture)
# dropped 2026-12-22 after ratings on 11 past videos: 'brows raised' and 'head turned
# from usual angle' threw out more good frames than bad ones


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
        img, prev, nxt = frame_at(path, t), frame_at(path, t - 0.33), frame_at(path, t + 1 / 30)
        if img is None or prev is None or nxt is None:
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
        lm = np.array([[p.x, p.y] for p in r.face_landmarks[0]])
        lid = lambda a, b, c, d: float(np.linalg.norm(lm[a] - lm[b]) / (np.linalg.norm(lm[c] - lm[d]) + 1e-6))
        eye_open = (lid(159, 145, 33, 133), lid(386, 374, 362, 263))  # lid gap / eye width, per eye
        m = np.array(r.facial_transformation_matrixes[0])[:3, :3]
        yaw = float(np.degrees(np.arctan2(-m[2, 0], np.hypot(m[0, 0], m[1, 0]))))
        pitch = float(np.degrees(np.arctan2(m[2, 1], m[2, 2])))
        roll = float(np.degrees(np.arctan2(m[1, 0], m[0, 0])))
        body, bx, by = crop(img, cx - s * 2.5, cy - s, cx + s * 2.5, cy + s * 4)
        hr = self.hands.detect(mp.Image(image_format=mp.ImageFormat.SRGB,
                                        data=cv2.cvtColor(body, cv2.COLOR_BGR2RGB)))
        on_face, hand_height, hand_blur = 0.0, 0.0, 0.0
        gray, gray_next = (cv2.cvtColor(i, cv2.COLOR_BGR2GRAY).astype(np.int16) for i in (img, nxt))
        for hand in hr.hand_landmarks:
            px = np.array([[p.x * body.shape[1] + bx, p.y * body.shape[0] + by] for p in hand])
            hx0, hy0 = np.maximum(px.min(0) - w * 0.2, 0).astype(int)
            hx1, hy1 = (px.max(0) + w * 0.2).astype(int)
            moved = np.abs(gray[hy0:hy1, hx0:hx1] - gray_next[hy0:hy1, hx0:hx1])
            if moved.size:
                hand_blur = max(hand_blur, float(moved.mean()))  # hand moving fast = smeared
            inside = (px[:, 0] > x) & (px[:, 0] < x + w) & (px[:, 1] > y) & (px[:, 1] < y + h)
            on_face = max(on_face, float(inside.mean()))
            hand_height = max(hand_height, float((y + h * 4 - px[:, 1].mean()) / (h * 4)))  # 1 = at the chin
        face_px = cv2.cvtColor(crop(img, x, y, x + w, y + h)[0], cv2.COLOR_BGR2GRAY)
        bx1, by1 = int(min(W, cx + s * 2.5)), int(min(H, cy + s * 4))
        body_moved = np.abs(gray[int(y + h):by1, bx:bx1] - gray_next[int(y + h):by1, bx:bx1])
        small, small_prev = (cv2.resize(i, (480, 270)).astype(np.int16) for i in (img, prev))
        pair = lambda k: (bs[k + 'Left'] + bs[k + 'Right']) / 2
        return dict(
            t=t, blink=pair('eyeBlink'), look_down=pair('eyeLookDown'), smile=pair('mouthSmile'),
            stretch=pair('mouthStretch'), jaw=bs['jawOpen'], yaw=yaw, pitch=pitch, roll=roll,
            hands=len(hr.hand_landmarks), hand_height=hand_height, hand_on_face=on_face,
            face_w=float(w), sharp=float(cv2.Laplacian(face_px, cv2.CV_64F).var()),
            still=float(np.abs(small - small_prev).mean()), bs=bs,
            eye_open=min(eye_open), eye_open_avg=sum(eye_open) / 2, hand_blur=hand_blur,
            body_motion=float(body_moved.mean()) if body_moved.size else 0.0)


def rejected(r):
    why = []
    if r['blink'] > MAX_BLINK or r.get('eye_open', 1) < MIN_EYE_OPEN: why.append('eyes closed')
    if r['look_down'] > MAX_LOOK_DOWN: why.append('looking down')
    if r['smile'] > MAX_SMILE or r['stretch'] > MAX_STRETCH: why.append('grin')
    if r['jaw'] > MAX_JAW: why.append('mouth wide open')
    if r['hand_on_face'] > MAX_HAND_ON_FACE: why.append('hand on face')
    if r.get('hand_blur', 0) > MAX_HAND_BLUR: why.append('blurry hands')
    if r.get('body_motion', 0) > MAX_BODY_MOTION: why.append('big movement')
    return why


def load_labels():
    if not LABELS.exists():
        return []
    return [json.loads(line) for line in LABELS.read_text().splitlines() if line.strip()]


def facing_camera(r):
    """1 when head and eyes point straight down the lens, 0 when turned to the room."""
    bs = r['bs']
    eye_h = (bs['eyeLookOutLeft'] - bs['eyeLookInLeft'] - bs['eyeLookOutRight'] + bs['eyeLookInRight']) / 2
    return max(0.0, 1 - abs(r['yaw']) / 10) * max(0.0, 1 - abs(eye_h) / 0.4)


def score_talk(rows):
    """Rank frames within one talk (higher = better): stillness, sharpness, eyes open, eyes up,
    mid-speech mouth (closed reads as staring), and turned to the room, not the lens."""
    still = np.array([r['still'] for r in rows])
    sharp = np.array([r['sharp'] for r in rows])
    eyes = np.array([r.get('eye_open', 0) for r in rows])
    for r in rows:
        eyes_up = (r['bs']['eyeLookUpLeft'] + r['bs']['eyeLookUpRight']) / 2
        r['score'] = float((still > r['still']).mean() + 1.5 * (sharp < r['sharp']).mean()
                           + 0.5 * (eyes < r.get('eye_open', 0)).mean() - 2 * r['blink'] + eyes_up
                           + MOUTH_WEIGHT * min(r['jaw'], 0.3) / 0.3 - CAMERA_WEIGHT * facing_camera(r))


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
    score_talk(rows)
    ok = [r for r in rows if not r['rejected']] or rows
    rows.sort(key=lambda r: (bool(r['rejected']), -r.get('score', 0)))
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', f"{rows[0]['t']:.3f}", '-i', path,
                    '-frames:v', '1', '-q:v', '2', out], check=True)
    json.dump(rows, sys.stdout, indent=1)
    print(f"\n{len(rows)} frames, {len(ok)} pass the rules; "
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
    labels = [l for l in load_labels() if l['label'] in ('good', 'bad')]
    for talk in sorted({l['source'] for l in labels}):
        rows = [l for l in labels if l['source'] == talk]
        score_talk(rows)
        good = [r for r in rows if r['label'] == 'good']
        bad = [r for r in rows if r['label'] == 'bad']
        kept = [r for r in good if not rejected(r)]
        dropped = [r for r in bad if rejected(r)]
        pairs = [(g['score'] > b['score']) + 0.5 * (g['score'] == b['score'])
                 for g in kept for b in bad if not rejected(b)]
        print(f"{talk}: rules keep {len(kept)}/{len(good)} good and drop {len(dropped)}/{len(bad)} no-go; "
              f"ranking puts a good above a no-go {np.mean(pairs) if pairs else 0:.0%} of the time")


if __name__ == '__main__':
    cmd, args = sys.argv[1], sys.argv[2:]
    if cmd == 'pick':
        pick(args[0], args[1], json.load(open(args[2])) if len(args) > 2 else [])
    elif cmd == 'label':
        label(args[0], args[1], args[2], args[3:])
    elif cmd == 'check':
        check()
