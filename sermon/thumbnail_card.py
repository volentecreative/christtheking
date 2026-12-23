#!/usr/bin/env python3
"""Branded YouTube thumbnail: the picked speaker frame, the title, the speaker, and the crest badge.

    thumbnail_card.py FRAME.jpg --title "The Serpent-Striking Seed of the Woman" --speaker "Andy Naselli" -o card.jpg

Layout: speaker framed right of center, darkened toward the lower left, big serif title
bottom-left with the speaker under it, gold crest badge hanging from the top right.
A trailing "Part N of M" moves from the title to the speaker line, and very long titles are
shortened (see shorten); pass --short-title to set the wording yourself.
"""
import argparse
import sys
import os
import re
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

import typeset

HERE = Path(__file__).parent
W, H = 1280, 720
GOLD = (205, 170, 102)  # --_brand---gold-500
MARGIN = 64   # one padding for every edge, measured to the visible ink
BADGE = (31, 29, 27)  # --_brand---black-400
# Tiller is a licensed font: point CTK_TITLE_FONT at its file on any other machine.
TITLE_FONT = os.environ.get('CTK_TITLE_FONT', str(Path.home() / 'Library/Fonts/Tiller-Bold.otf'))
NAME_FONT = str(HERE / 'assets/fonts/SourceSerif4-Regular.ttf')
CREST = HERE / 'assets/ctk-crest.png'
FACE_MODEL = HERE / 'models/face_detection_yunet_2023mar.onnx'


def split_part(title):
    # "Should a Church Baptize Infants? (Baptize Believers: Part 3 of 4)" -> the question, "Part 3 of 4"
    m = re.match(r'^(.*?)\s*\([^()]*?Part (\d+) of (\d+)\)$', title.strip(), re.I)
    if m and m.group(1):
        return m.group(1).strip(), f'Part {m.group(2)} of {m.group(3)}'
    # "Pray and Give (Congregational Worship: Part 4)" -> "Pray and Give", "Part 4"
    m = re.match(r'^(.*?)\s*\([^()]*?Part (\d+)\)$', title.strip(), re.I)
    if m and m.group(1):
        return m.group(1).strip(), f'Part {m.group(2)}'
    m = re.match(r'^(.*?)[\s:,(-]+Part (\d+) of (\d+)\)?$', title.strip(), re.I)
    return (m.group(1).strip(), f'Part {m.group(2)} of {m.group(3)}') if m else (title.strip(), None)


FACE_H = 0.21        # target face height as a share of the card
FACE_RANGE = (0.19, 0.23)
MAX_UPSCALE = 2.0    # most the source may be enlarged
FACE_X = 0.66        # default face centre across, used when no layout search runs
ZONE_XS = (0.64, 0.69, 0.74)   # face zone: positions tried across, left first
ZONE_Y = 0.32        # face centre down the card: about the top thirds line
MAX_MOVE = 0.12      # most the picture moves (share of card) past what the source covers
MAX_SLIDE = 0.2     # most the picture may slide right when it can't pan
MAX_FACE_X = 0.78    # furthest right the speaker moves to clear the title
FACE_TARGET = 0.42   # average face brightness after exposure (0-1)
TITLE_SIZE_SHORT = 88   # px at 1280x720, titles of one or two lines
TITLE_SIZE_LONG = 72    # titles of three lines


def shorten(title):
    """Trim very long titles for the thumbnail; the full title stays on YouTube and the site.

    Drops a trailing "in a ... Worship Service" setting and a subtitle after a colon, then, if
    still over 60 characters,
    keeps only the part before the first " and ", keeping a closing question mark.
    """
    t = re.sub(r"\s+in a (church[’']s )?worship service(?=\??$)", '', title, flags=re.I)
    # "Main Title: Subtitle" over 35 characters keeps the main title.
    if len(t) > 35 and ': ' in t and len(t.split(': ', 1)[0].split()) >= 3:
        t = t.split(': ', 1)[0]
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


def frame_speaker(img, face, face_x=FACE_X, slide=False, max_slide=MAX_SLIDE, face_y=None):
    """Crop and scale so the face sits right of center (face_x across), about a fifth of the frame tall."""
    h, w = img.shape[:2]
    if face is None:
        z, cx, top = 1.0, w / 2, 0.0
    else:
        fx, fy, fw, fh = face
        cx, top = fx + fw / 2, fy
        # Face height: aim for FACE_H of the card, stay inside FACE_RANGE. Within that range,
        # zoom a little more if it lets the speaker sit at FACE_X. Never upscale the source more
        # than MAX_UPSCALE, so a small face in a low-resolution video doesn't go soft.
        frac = fh / h
        lo, hi = FACE_RANGE
        z = max(FACE_H / frac, (h * W / H) * face_x / max(cx, 1))
        z = min(max(z, lo / frac), hi / frac, MAX_UPSCALE * h / H)
        z = max(z, 1.0)
    ch = h / z
    cw = min(w, ch * W / H)
    x0 = float(np.clip(cx - face_x * cw, 0, w - cw))
    head = 0.17 if face_y is None or face is None else face_y - (fh / 2) / ch   # face_y = face centre, 0-1 down
    y0 = float(np.clip(top - head * ch, 0, h - ch)) if face is not None else (h - ch) / 2
    crop = img[int(y0):int(y0 + ch), int(x0):int(x0 + cw)]
    out = cv2.resize(crop, (W, H), interpolation=cv2.INTER_LANCZOS4)
    box = None
    if face is not None:
        s = W / cw
        box = ((fx - x0) * s, (fy - y0) * s, fw * s, fh * s)
        # Out of room to pan or zoom: slide the picture right and fill the strip it leaves on the
        # left with a blurred stretch of its own edge, which sits under the title fade.
        dx = int(min(face_x * W - (box[0] + box[2] / 2), max_slide * W))
        if slide and dx > 4:
            # Mirror the photo's own left edge into the strip (continuous at the seam), then fade
            # from a heavy blur to sharp across a wide band so there is no visible edge.
            slid = np.concatenate([out[:, :dx][:, ::-1], out[:, :W - dx]], axis=1)
            soft = cv2.GaussianBlur(slid, (0, 0), 30)
            feather = max(240, dx)
            x = np.clip((np.arange(W) - dx * 0.4) / (dx * 0.6 + feather), 0, 1)
            ramp = (x * x * (3 - 2 * x))[None, :, None]                         # smoothstep
            out = (slid * ramp + soft * (1 - ramp)).astype(np.uint8)
            box = (box[0] + dx, box[1], box[2], box[3])
    if box is not None:
        print(f'face {box[3] / H:.0%} tall, centre {(box[0] + box[2] / 2) / W:.0%} across, zoom {z:.2f}', file=sys.stderr)
    return out, box


def nudge(img, box, dx=0.0, dy=0.0, zoom=1.0):
    """Move the framed picture by (dx, dy) of the card size and zoom it about the centre.
    Edges the picture no longer covers are filled by stretching the photo's own edge outward,
    softened only along the direction it was stretched, so lines that run that way (a screen's
    edge, wall trim) carry straight on and the fill is hard to spot."""
    if not (dx or dy or zoom != 1.0):
        return img, box
    m = np.float32([[zoom, 0, (1 - zoom) * W / 2 + dx * W], [0, zoom, (1 - zoom) * H / 2 + dy * H]])
    moved = cv2.warpAffine(img, m, (W, H), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_REPLICATE)
    cover = cv2.warpAffine(np.full((H, W), 255, np.uint8), m, (W, H), flags=cv2.INTER_LINEAR, borderValue=0)
    if box is not None:
        bx, by, bw, bh = box
        box = (bx * zoom + m[0, 2], by * zoom + m[1, 2], bw * zoom, bh * zoom)
    if cover.min() == 255:
        return moved, box
    f = moved.astype(np.float32)
    inside = (cover > 128).astype(np.uint8)
    # Fill left/right gaps with a sideways blur and top/bottom gaps with an up-down one.
    cols, rows = inside.min(axis=0), inside.min(axis=1)
    # Sides mirror the photo (bricks, trim and windows carry on naturally); top and bottom stretch
    # it, since a mirror there would copy the speaker's head.
    ih, iw = img.shape[:2]
    padded = cv2.copyMakeBorder(img, 0, 0, iw, iw, cv2.BORDER_REFLECT)            # sideways only
    pm = m.copy()
    pm[0, 2] -= zoom * iw
    mirror = cv2.warpAffine(padded, pm, (W, H), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_REPLICATE).astype(np.float32)
    side = cv2.GaussianBlur(mirror, (0, 0), 4)
    # A mirror reaching past the background would copy the speaker: past the clear space beside
    # them it fades into a plain wash of the photo's colours.
    out = cv2.distanceTransform(1 - inside, cv2.DIST_L2, 5)
    if box is not None:
        x0, x1 = m[0, 2], m[0, 2] + zoom * iw
        clear = max(min(box[0] - box[2] * 0.9 - x0, x1 - (box[0] + box[2] * 1.9)), 1.0)
        mw = np.clip(1 - out / (0.7 * clear), 0, 1)
        mw = (mw * mw * (3 - 2 * mw))[..., None]
        wash = cv2.GaussianBlur(f, (0, 0), 40)
        side = side * mw + wash * (1 - mw)
    updown = cv2.GaussianBlur(f, (0, 0), sigmaX=1.5, sigmaY=24)
    gap_x = np.broadcast_to((cols == 0)[None, :], (H, W)) & (inside == 0)
    gap_y = np.broadcast_to((rows == 0)[:, None], (H, W)) & (inside == 0)
    wx = cv2.GaussianBlur(gap_x.astype(np.float32), (0, 0), 30)
    wy = cv2.GaussianBlur(gap_y.astype(np.float32), (0, 0), 30)
    tot = wx + wy
    fill = np.where((tot > 1e-3)[..., None], (side * wx[..., None] + updown * wy[..., None]) / np.maximum(tot, 1e-3)[..., None], side)
    # Blend from the sharp photo into the fill across a short band at the photo's edge.
    dist = cv2.distanceTransform(inside, cv2.DIST_L2, 5)
    x = np.clip(dist / 40.0, 0, 1)
    ramp = np.where(inside > 0, x * x * (3 - 2 * x), 0.0)
    if box is not None:   # keep the head and shoulders sharp
        keep = np.zeros((H, W), np.float32)
        cx, cy = int(box[0] + box[2] / 2), int(box[1] + box[3] / 2)
        cv2.ellipse(keep, (cx, cy + int(box[3] * 0.3)), (int(box[2] * 1.1), int(box[3] * 1.3)), 0, 0, 360, 1.0, -1)
        keep = cv2.GaussianBlur(keep, (0, 0), box[2] * 0.25)
        ramp = np.maximum(ramp, keep * inside)
    r = ramp[..., None]
    return np.clip(f * r + fill * (1 - r), 0, 255).astype(np.uint8), box


def place(img, face, tx, ty):
    """Frame so the face centre lands at (tx, ty) of the card. Pan and zoom first; whatever the
    source has no room for, move the picture and soften the uncovered edge (nudge)."""
    framed, box = frame_speaker(img, face, tx, face_y=ty)
    if box is None:
        return framed, box
    cx, cy = box[0] + box[2] / 2, box[1] + box[3] / 2
    fx, fy = cx / W, cy / H
    # A face sitting low can't simply be lifted (the body would turn to blur), so zoom in a
    # little: the enlarged picture covers the bottom edge as it moves up.
    lift = fy - ty
    z = float(np.clip(1 + 2 * (lift - 0.06), 1.0, 1.25)) if lift > 0.08 else 1.0
    fx2, fy2 = 0.5 + (fx - 0.5) * z, 0.5 + (fy - 0.5) * z
    dx = float(np.clip(tx - fx2, -0.3, 0.3))
    dy = float(np.clip(ty - fy2, -(0.06 + (z - 1) / 2), MAX_MOVE))
    if abs(dx) * W < 6:
        dx = 0.0
    if abs(dy) * H < 6:
        dy = 0.0
    return nudge(framed, box, dx, dy, z)


def expose(rgb, face):
    """Even out exposure: a gentle gamma lifts a dark face toward FACE_TARGET (never darkens),
    with a small contrast boost so the lift doesn't look washed out. Returns floats 0-1."""
    f = rgb.astype(np.float32) / 255
    luma = f @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    if face is not None:
        fx, fy, fw, fh = (int(v) for v in face)
        region = luma[max(fy, 0):fy + fh, max(fx, 0):fx + fw]
    else:
        region = luma[H // 4:3 * H // 4, W // 4:3 * W // 4]
    level = float(np.clip(region.mean() if region.size else luma.mean(), 0.05, 0.95))
    gamma = float(np.clip(np.log(FACE_TARGET) / np.log(level), 0.75, 1.0))
    f = np.clip(0.5 + (f ** gamma - 0.5) * 1.08, 0, 1)
    grey = f.mean(axis=2, keepdims=True)
    return grey + (f - grey) * 0.9


def shade(rgb, face):
    """Exposure fix, then darken toward the lower left for the text, stopping short of the face."""
    f = expose(rgb, face)
    # Full fades from the left and the bottom, with a soft opening around the head so the face
    # keeps its light.
    x = np.linspace(0, 1, W)[None, :, None]
    y = np.linspace(0, 1, H)[:, None, None]
    left = 0.72 * np.clip(1 - x / 0.66, 0, 1) ** 1.4
    bottom = 0.6 * np.clip((y - 0.42) / 0.58, 0, 1) ** 1.3
    a = 1 - (1 - left) * (1 - bottom)
    if face is not None:
        fx, fy, fw, fh = face
        keep = Image.new('L', (W, H), 0)
        ImageDraw.Draw(keep).ellipse((fx - 0.45 * fw, fy - 0.7 * fh, fx + 1.45 * fw, fy + 1.35 * fh), fill=255)
        keep = np.asarray(keep.filter(ImageFilter.GaussianBlur(float(fw) * 0.45)), np.float32)[:, :, None] / 255
        a = a * (1 - keep)
    return Image.fromarray((np.clip(f * (1 - a), 0, 1) * 255).astype(np.uint8))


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


def split_lines(text, size, n, maxw):
    """Best split of the title into exactly n lines: the one whose widest line is narrowest.
    None if it can't be done within maxw or would leave a lone short word on a line."""
    from itertools import combinations
    words = text.split()
    if len(words) < n:
        return None
    best = None
    for cuts in combinations(range(1, len(words)), n - 1):
        b = (0,) + cuts + (len(words),)
        lines = [' '.join(words[b[i]:b[i + 1]]) for i in range(n)]
        if n > 1 and any(' ' not in l and len(l) < 5 for l in lines):
            continue
        w = max(typeset.width(l, TITLE_FONT, size) for l in lines)
        if w <= maxw and (best is None or w < best[0]):
            best = (w, lines)
    return best and best[1]


def layout_title(title, name_top, face):
    """One fixed size per line count, so every card with the same number of lines matches:
    TITLE_SIZE_SHORT for one or two lines, TITLE_SIZE_LONG for three. One line, then two, then three,
    each tried at the normal measure and then a wider one, until the title keeps clear of the head and collar.
    """
    keep_out = None
    if face is not None:
        fx, fy, fw, fh = face
        keep_out = (fx - 0.35 * fw, fy - 0.5 * fh, fx + 1.35 * fw, fy + 2.2 * fh)   # head, beard, and collar
    fallback = None
    for n, size in ((1, TITLE_SIZE_SHORT), (2, TITLE_SIZE_SHORT), (3, TITLE_SIZE_LONG)):
        for measure in (0.6, 0.7):
            lines = split_lines(title, size, n, measure * W)
            if not lines:
                continue
            lh = round(size * 0.98)
            top = name_top - 18 - lh * n
            width = max(typeset.width(l, TITLE_FONT, size) for l in lines)
            if top < 140:
                continue
            fallback = fallback or (size, lines, lh, top)
            if keep_out and top < keep_out[3] and MARGIN + width > keep_out[0]:
                continue
            return size, lines, lh, top
    if fallback:
        return fallback
    lines = wrap(title, TITLE_SIZE_LONG, 0.7 * W)
    lh = round(TITLE_SIZE_LONG * 0.98)
    return TITLE_SIZE_LONG, lines, lh, name_top - 18 - lh * len(lines)


def card(frame_path, title, speaker, out_path, short_title=None, kind=None, face_x=None, adjust=None, clean=False):
    img = cv2.imread(str(frame_path))
    face = find_face(img)
    if clean:
        # Stripped version: no text, no tag, no fades; same framing and exposure fix as the card.
        framed, face_box = frame_speaker(img, face, 0.56, face_y=ZONE_Y)   # pan/zoom only: no blurred fill
        framed, face_box = nudge(framed, face_box, *(adjust or (0.0, 0.0, 1.0)))
        f = expose(cv2.cvtColor(framed, cv2.COLOR_BGR2RGB), face_box)
        Image.fromarray((f * 255).astype(np.uint8)).save(out_path, quality=90)
        return out_path
    title, part = split_part(title)
    title = short_title or shorten(title)
    name_line = f'{speaker}  ·  {part}' if part else speaker
    name_font = typeset.pil_font(NAME_FONT, 38)
    ink = name_font.getbbox(name_line, anchor='ls')
    name_base = H - MARGIN - ink[3]
    name_top = name_base - name_font.getmetrics()[0]

    # Set the title as if the speaker weren't there (one line, then two), then move the
    # speaker right until that layout clears the head and collar. The first layout the frame has
    # room for wins; the text only reflows around the face if none does.
    framed, face_box = frame_speaker(img, face)
    chosen = None
    if face_box is not None and face_x is not None:
        # Hand-set position (manifest face_x): put the head there, sliding as far as it takes.
        framed, face_box = place(img, face, face_x, ZONE_Y)
        for n in (1, 2):
            lines = split_lines(title, TITLE_SIZE_SHORT, n, 0.62 * W)
            lh = round(TITLE_SIZE_SHORT * 0.98)
            top = name_top - 18 - lh * n
            if lines and top >= 140 and face_box[0] - 0.35 * face_box[2] >= MARGIN + 12 + max(
                    typeset.width(l, TITLE_FONT, TITLE_SIZE_SHORT) for l in lines):
                chosen = (TITLE_SIZE_SHORT, lines, lh, top)
                break
    elif face_box is not None:
        # Face zone: aim the face centre at about (ZONE_X, ZONE_Y), the upper-right thirds point,
        # drifting right only as far as the title needs. Fewer lines win at each position; three
        # lines only once one or two can't fit anywhere in the zone.
        tries = [(tx, n, TITLE_SIZE_SHORT) for n in (1, 2) for tx in ZONE_XS]
        tries = sorted(tries, key=lambda t: (t[0], t[1])) + [(tx, 3, TITLE_SIZE_LONG) for tx in ZONE_XS]
        for tx, n, size in tries:
            lines = split_lines(title, size, n, 0.6 * W) or split_lines(title, size, n, 0.7 * W)
            lh = round(size * 0.98)
            top = name_top - 18 - lh * n
            if not lines or top < 140:
                continue
            width = max(typeset.width(l, TITLE_FONT, size) for l in lines)
            f2, b2 = place(img, face, tx, ZONE_Y)
            fx, fy, fw2, fh2 = b2
            if fx - 0.35 * fw2 >= MARGIN + width + 12 or top >= fy + 2.2 * fh2:
                framed, face_box, chosen = f2, b2, (size, lines, lh, top)
                break
        if not chosen:
            framed, face_box = place(img, face, ZONE_XS[-1], ZONE_Y)
    framed, face_box = nudge(framed, face_box, *(adjust or (0.0, 0.0, 1.0)))
    if face_box is not None:
        print(f'final face {(face_box[0] + face_box[2] / 2) / W:.3f} {(face_box[1] + face_box[3] / 2) / H:.3f} {face_box[3] / H:.3f}', file=sys.stderr)
    base = shade(cv2.cvtColor(framed, cv2.COLOR_BGR2RGB), face_box).convert('RGBA')

    text = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(text)
    # The name's lowest ink (descenders included) sits MARGIN above the bottom edge, and every
    # line starts its first visible stroke at MARGIN from the left.
    size, lines, lh, top = chosen or layout_title(title, name_top, face_box)
    title_font = typeset.pil_font(TITLE_FONT, size)
    for i, line in enumerate(lines):
        typeset.draw(d, (MARGIN - title_font.getbbox(line[0])[0], top + i * lh), line, TITLE_FONT, size, (255, 255, 255, 255))
    typeset.draw(d, (MARGIN - ink[0], name_base), name_line, NAME_FONT, 38, (240, 238, 233, 235), anchor='ls')


    shadow = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    shadow.putalpha(text.getchannel('A').point(lambda v: v * 0.45).filter(ImageFilter.GaussianBlur(7)))
    base = Image.alpha_composite(base, shadow)
    base = Image.alpha_composite(base, text)

    return badge(base, kind, out_path)


def badge(base, kind, out_path):
    badge_w, badge_h = 150, 186
    bx = W - MARGIN - badge_w
    # Dark tag with rounded bottom corners, drawn at 4x and scaled down for smooth edges.
    tag = Image.new('L', (badge_w * 4, badge_h * 4), 0)
    ImageDraw.Draw(tag).rounded_rectangle((0, -80, badge_w * 4 - 1, badge_h * 4 - 1), 18 * 4, fill=255)
    exhortation = (kind or '').lower() == 'exhortation'
    fill = Image.new('RGBA', (badge_w, badge_h), (GOLD if exhortation else BADGE) + (255,))
    fill.putalpha(tag.resize((badge_w, badge_h), Image.LANCZOS))
    base.alpha_composite(fill, (bx, 0))
    crest = Image.open(CREST).convert('RGBA')
    ch = 128
    crest = crest.resize((round(crest.width * ch / crest.height), ch), Image.LANCZOS)
    if exhortation:
        # Exhortations: gold tag with the crest in brand black.
        ink = Image.new('RGBA', crest.size, BADGE + (255,))
        ink.putalpha(crest.getchannel('A'))
        crest = ink
    base.alpha_composite(crest, (bx + (badge_w - crest.width) // 2, (badge_h - ch) // 2 + 4))

    base.convert('RGB').save(out_path, quality=90)
    return out_path


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('frame')
    ap.add_argument('--title', required=True)
    ap.add_argument('--speaker', required=True)
    ap.add_argument('--short-title', help='thumbnail wording, in place of the automatic shortening')
    ap.add_argument('--kind', help='Sermon or Exhortation; exhortations get the gold tag')
    ap.add_argument('--face-x', type=float, help='hand override: face centre this far across (0-1), and on the top third line')
    ap.add_argument('--nudge', nargs=3, type=float, metavar=('DX', 'DY', 'ZOOM'),
                    help='hand adjustment after framing: move by DX, DY (share of card size), zoom about centre')
    ap.add_argument('--clean', action='store_true', help='stripped version: photo with the exposure fix only (no text, tag, or fades)')
    ap.add_argument('-o', '--out', required=True)
    a = ap.parse_args()
    print(card(a.frame, a.title, a.speaker, a.out, a.short_title, a.kind, a.face_x, a.nudge, a.clean))
