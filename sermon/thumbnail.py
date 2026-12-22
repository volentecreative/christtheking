"""Pick a video thumbnail from a finished cut.

Rules (from Josh's picks on the Dec 20 cuts):
  - eyes open, gaze forward, not reading notes
  - natural, composed expression: no grin or "EEE" mouth, jaw not wide open
  - face unobstructed (no hand on the face), head upright and facing the room
  - sharp, no motion blur
Expressive hands are fine.

How: sample the camera-only stretches every STEP seconds; find the speaker's
face (YuNet); measure blink, gaze, smile, mouth stretch, jaw and head turn with
MediaPipe's face landmarker on a crop around it; look for hands over the face
with MediaPipe's hand landmarker. Frames that break a rule are dropped; the rest
are ranked. Writes the best frame as a 1920x1080 JPEG and prints every candidate.

Needs Python with mediapipe (3.12 works) and opencv.

Usage: python3 sermon/thumbnail.py CUT.mp4 OUT.jpg [SHOTS.json]
  SHOTS.json: slide-shot spans [[a, b], ...] to skip (seconds in the cut).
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
MODELS = Path(__file__).with_name('models')

# hard limits, calibrated on Josh's good/no-go labels
MAX_BLINK = 0.35       # eyes closed (no-gos 0.40-0.72, goods <= 0.25)
MAX_LOOK_DOWN = 0.35   # reading notes (no-gos 0.43-0.77, goods <= 0.12)
MAX_SMILE = 0.35       # grin / "EEE" face (no-gos 0.46-0.74, goods ~0)
MAX_STRETCH = 0.30
MAX_JAW = 0.50         # mouth wide open (goods <= 0.30)
MAX_HAND_ON_FACE = 0.10
MAX_TURN = 12          # degrees off this speaker's usual head angle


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

    def measure(self, img, prev):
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
        b = {c.category_name: c.score for c in r.face_blendshapes[0]}
        m = np.array(r.facial_transformation_matrixes[0])[:3, :3]
        yaw = float(np.degrees(np.arctan2(-m[2, 0], np.hypot(m[0, 0], m[1, 0]))))
        # hands over the face, looked for in an upper-body crop
        body, bx, by = crop(img, cx - s * 2.5, cy - s, cx + s * 2.5, cy + s * 4)
        hr = self.hands.detect(mp.Image(image_format=mp.ImageFormat.SRGB,
                                        data=cv2.cvtColor(body, cv2.COLOR_BGR2RGB)))
        on_face = 0.0
        for hand in hr.hand_landmarks:
            px = np.array([[p.x * body.shape[1] + bx, p.y * body.shape[0] + by] for p in hand])
            inside = (px[:, 0] > x) & (px[:, 0] < x + w) & (px[:, 1] > y) & (px[:, 1] < y + h)
            on_face = max(on_face, float(inside.mean()))
        face_px = cv2.cvtColor(crop(img, x, y, x + w, y + h)[0], cv2.COLOR_BGR2GRAY)
        small, small_prev = (cv2.resize(i, (480, 270)).astype(np.int16) for i in (img, prev))
        pair = lambda k: (b[k + 'Left'] + b[k + 'Right']) / 2
        return dict(
            blink=pair('eyeBlink'), look_down=pair('eyeLookDown'), smile=pair('mouthSmile'),
            stretch=pair('mouthStretch'), jaw=b['jawOpen'], yaw=yaw, hand_on_face=on_face,
            sharp=float(cv2.Laplacian(face_px, cv2.CV_64F).var()),
            still=float(np.abs(small - small_prev).mean()))


def rejected(r, usual_yaw):
    why = []
    if r['blink'] > MAX_BLINK: why.append('eyes closed')
    if r['look_down'] > MAX_LOOK_DOWN: why.append('looking down')
    if r['smile'] > MAX_SMILE or r['stretch'] > MAX_STRETCH: why.append('grin')
    if r['jaw'] > MAX_JAW: why.append('mouth wide open')
    if r['hand_on_face'] > MAX_HAND_ON_FACE: why.append('hand on face')
    if abs(r['yaw'] - usual_yaw) > MAX_TURN: why.append('turned away')
    return why


def main():
    path, out = sys.argv[1], sys.argv[2]
    skip = json.load(open(sys.argv[3])) if len(sys.argv) > 3 else []
    dur = duration(path)
    judge = Judge()
    rows = []
    t = EDGE
    while t < dur - EDGE:
        if not any(a - EDGE < t < b + EDGE for a, b in skip):
            img, prev = frame_at(path, t), frame_at(path, t - 0.33)
            m = img is not None and prev is not None and judge.measure(img, prev)
            if m:
                rows.append(dict(t=t, **m))
        t += STEP
    if not rows:
        sys.exit('no usable face found')
    usual_yaw = float(np.median([r['yaw'] for r in rows]))
    for r in rows:
        r['rejected'] = rejected(r, usual_yaw)
        r['turn'] = abs(r['yaw'] - usual_yaw)
    ok = [r for r in rows if not r['rejected']] or rows

    def rank(key, low_is_good=False):  # 1 = best, 0 = worst within the survivors
        vals = np.array([r[key] for r in ok])
        order = np.argsort(vals if low_is_good else -vals)
        rk = np.empty(len(vals))
        rk[order] = np.linspace(1, 0, len(vals))
        return rk
    total = (2 * rank('turn', True) + 2 * rank('look_down', True) + rank('blink', True)
             + rank('jaw', True) + rank('sharp') + rank('still', True))
    for r, s in zip(ok, total):
        r['score'] = float(s)
    rows.sort(key=lambda r: (bool(r['rejected']), -r.get('score', 0)))
    best = rows[0]
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', f"{best['t']:.3f}", '-i', path,
                    '-frames:v', '1', '-q:v', '2', out], check=True)
    json.dump(rows, sys.stdout, indent=1)
    print(f"\n{len(rows)} frames, {len(ok)} pass the rules; picked {best['t']:.1f}s -> {out}",
          file=sys.stderr)


if __name__ == '__main__':
    main()
