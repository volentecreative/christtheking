#!/usr/bin/env python3
"""Branded YouTube thumbnail: the picked speaker frame, the title, the speaker, and the crest badge.

    thumbnail_card.py FRAME.jpg --title "The Serpent-Striking Seed of the Woman" --speaker "Andy Naselli" -o card.jpg

Layout: speaker framed right of center, darkened toward the lower left, big serif title
bottom-left with the speaker under it, gold crest badge hanging from the top right.
A trailing "Part N of M" moves from the title to the speaker line, and very long titles are
shortened (see shorten); pass --short-title to set the wording yourself.
"""
import argparse
import os
import re
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

import typeset

HERE = Path(__file__).parent
W, H = 1280, 720
MARGIN = 72
BADGE = (31, 29, 27)  # --_brand---black-400
# Tiller is a licensed font: point CTK_TITLE_FONT at its file on any other machine.
TITLE_FONT = os.environ.get('CTK_TITLE_FONT', str(Path.home() / 'Library/Fonts/Tiller-Bold.otf'))
NAME_FONT = str(HERE / 'assets/fonts/SourceSerif4-Regular.ttf')
CREST = HERE / 'assets/ctk-crest.png'
FACE_MODEL = HERE / 'models/face_detection_yunet_2023mar.onnx'


def split_part(title):
    m = re.match(r'^(.*?)[\s:,(-]+Part (\d+) of (\d+)\)?$', title.strip(), re.I)
    return (m.group(1).strip(), f'Part {m.group(2)} of {m.group(3)}') if m else (title.strip(), None)


FACE_TARGET = 0.5    # average face brightness after exposure (0-1)
TITLE_SIZES = range(100, 71, -4)   # largest to smallest title size, px at 1280x720


def shorten(title):
    """Trim very long titles for the thumbnail; the full title stays on YouTube and the site.

    Drops a trailing "in a ... Worship Service" setting, then, if still over 60 characters,
    keeps only the part before the first " and ", keeping a closing question mark.
    """
    t = re.sub(r"\s+in a (church[’']s )?worship service(?=\??$)", '', title, flags=re.I)
    if len(t) > 60 and ' and ' in t:
        head = t.split(' and ', 1)[0].rstrip(',;:')
        if len(head.split()) >= 3:
            t = head + ('?' if title.rstrip().endswith('?') else '')
    return t


def find_face(img):
    h, w = img.shape[:2]
    det = cv2.FaceDetectorYN.create(str(FACE_MODEL), '', (w, h), 0.6)
    _, faces = det.detect(img)
    if faces is None:
        return None
    return max(faces, key=lambda f: f[2] * f[3])[:4]


def frame_speaker(img, face):
    """Crop and scale so the face sits right of center, about a fifth of the frame tall."""
    h, w = img.shape[:2]
    if face is None:
        z, cx, top = 1.0, w / 2, 0.0
    else:
        fx, fy, fw, fh = face
        z = float(np.clip(0.2 * h / fh, 1.0, 1.8))
        cx, top = fx + fw / 2, fy
    ch = h / z
    cw = min(w, ch * W / H)
    x0 = float(np.clip(cx - 0.64 * cw, 0, w - cw))
    y0 = float(np.clip(top - 0.17 * ch, 0, h - ch)) if face is not None else (h - ch) / 2
    crop = img[int(y0):int(y0 + ch), int(x0):int(x0 + cw)]
    out = cv2.resize(crop, (W, H), interpolation=cv2.INTER_LANCZOS4)
    box = None
    if face is not None:
        s = W / cw
        box = ((fx - x0) * s, (fy - y0) * s, fw * s, fh * s)
    return out, box


def shade(rgb, face):
    """Bring the face to a steady brightness and settle the bottom edge slightly.

    Exposure: a gamma curve lifts the face's average brightness toward FACE_TARGET (dark old
    recordings come up; it never darkens by more than a touch). The text gets its own scrim.
    """
    f = rgb.astype(np.float32) / 255
    luma = f @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    if face is not None:
        fx, fy, fw, fh = (int(v) for v in face)
        region = luma[max(fy, 0):fy + fh, max(fx, 0):fx + fw]
    else:
        region = luma[H // 4:3 * H // 4, W // 4:3 * W // 4]
    level = float(np.clip(region.mean() if region.size else luma.mean(), 0.05, 0.95))
    gamma = float(np.clip(np.log(FACE_TARGET) / np.log(level), 0.55, 1.1))
    f = f ** gamma
    grey = f.mean(axis=2, keepdims=True)
    f = grey + (f - grey) * 0.9

    y = np.linspace(0, 1, H)[:, None, None]
    bottom = 0.35 * np.clip((y - 0.6) / 0.4, 0, 1) ** 1.4
    return Image.fromarray((np.clip(f * (1 - bottom), 0, 1) * 255).astype(np.uint8))


def scrim(text_box, face):
    """Soft dark patch behind the title block only, kept off the speaker's face."""
    x0, y0, x1, y1 = text_box
    m = Image.new('L', (W, H), 0)
    ImageDraw.Draw(m).rounded_rectangle((x0 - 140, y0 - 70, x1 + 90, H + 100), 120, fill=255)
    m = np.asarray(m.filter(ImageFilter.GaussianBlur(70)), np.float32) / 255
    if face is not None:
        fx, fy, fw, fh = face
        keep = Image.new('L', (W, H), 0)
        ImageDraw.Draw(keep).ellipse((fx - 0.4 * fw, fy - 0.6 * fh, fx + 1.4 * fw, fy + 1.4 * fh), fill=255)
        m *= 1 - np.asarray(keep.filter(ImageFilter.GaussianBlur(30)), np.float32) / 255
    a = (m * 0.68 * 255).astype(np.uint8)
    out = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    out.putalpha(Image.fromarray(a))
    return out


def wrap(text, size, maxw):
    lines, cur = [], ''
    for word in text.split():
        trial = f'{cur} {word}'.strip()
        if cur and typeset.width(trial, TITLE_FONT, size) > maxw:
            lines.append(cur)
            cur = word
        else:
            cur = trial
    return lines + [cur]


def balanced(text, size, maxw):
    """Wrap into as few lines as fit maxw, then narrow the measure until the lines are even."""
    lines = wrap(text, size, maxw)
    w = maxw
    while w > maxw * 0.4:
        trial = wrap(text, size, w - 8)
        if len(trial) > len(lines):
            break
        lines, w = trial, w - 8
    return lines


def layout_title(title, name_top, face):
    """Largest size whose wrapped title fits the left side and keeps clear of the head and collar."""
    keep_out = None
    if face is not None:
        fx, fy, fw, fh = face
        keep_out = (fx - 0.35 * fw, fy - 0.5 * fh, fx + 1.35 * fw, fy + 1.6 * fh)
    best = None
    for size in TITLE_SIZES:
        lines = balanced(title, size, 0.6 * W)
        lh = round(size * 0.98)
        top = name_top - 18 - lh * len(lines)
        width = max(typeset.width(l, TITLE_FONT, size) for l in lines)
        best = (size, lines, lh, top)
        if len(lines) > 3 or top < 140:
            continue
        if keep_out and top < keep_out[3] and MARGIN + width > keep_out[0]:
            continue
        return best
    return best


def card(frame_path, title, speaker, out_path, short_title=None):
    img = cv2.imread(str(frame_path))
    face = find_face(img)
    framed, face_box = frame_speaker(img, face)
    base = shade(cv2.cvtColor(framed, cv2.COLOR_BGR2RGB), face_box).convert('RGBA')

    title, part = split_part(title)
    title = short_title or shorten(title)
    name_line = f'{speaker}  ·  {part}' if part else speaker

    text = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(text)
    name_top = H - 62 - 38
    size, lines, lh, top = layout_title(title, name_top, face_box)
    for i, line in enumerate(lines):
        typeset.draw(d, (MARGIN - 4, top + i * lh), line, TITLE_FONT, size, (255, 255, 255, 255))
    typeset.draw(d, (MARGIN, name_top), name_line, NAME_FONT, 38, (240, 238, 233, 235))

    text_right = MARGIN + max(typeset.width(l, TITLE_FONT, size) for l in lines)
    text_right = max(text_right, MARGIN + typeset.width(name_line, NAME_FONT, 38))
    base = Image.alpha_composite(base, scrim((MARGIN, top, text_right, H), face_box))

    shadow = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    shadow.putalpha(text.getchannel('A').point(lambda v: v * 0.45).filter(ImageFilter.GaussianBlur(7)))
    base = Image.alpha_composite(base, shadow)
    base = Image.alpha_composite(base, text)

    badge_w, badge_h = 150, 186
    bx = W - 70 - badge_w
    # Dark tag with rounded bottom corners, drawn at 4x and scaled down for smooth edges.
    tag = Image.new('L', (badge_w * 4, badge_h * 4), 0)
    ImageDraw.Draw(tag).rounded_rectangle((0, -80, badge_w * 4 - 1, badge_h * 4 - 1), 18 * 4, fill=255)
    fill = Image.new('RGBA', (badge_w, badge_h), BADGE + (255,))
    fill.putalpha(tag.resize((badge_w, badge_h), Image.LANCZOS))
    base.alpha_composite(fill, (bx, 0))
    crest = Image.open(CREST).convert('RGBA')
    ch = 128
    crest = crest.resize((round(crest.width * ch / crest.height), ch), Image.LANCZOS)
    base.alpha_composite(crest, (bx + (badge_w - crest.width) // 2, (badge_h - ch) // 2 + 4))

    base.convert('RGB').save(out_path, quality=90)
    return out_path


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('frame')
    ap.add_argument('--title', required=True)
    ap.add_argument('--speaker', required=True)
    ap.add_argument('--short-title', help='thumbnail wording, in place of the automatic shortening')
    ap.add_argument('-o', '--out', required=True)
    a = ap.parse_args()
    print(card(a.frame, a.title, a.speaker, a.out, a.short_title))
