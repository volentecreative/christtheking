#!/usr/bin/env python3
"""Animated speaker lower third, rendered as a transparent clip and burned into a video.

    lower_third.py clip  --speaker "Andy Naselli" -o lt.mov
    lower_third.py burn  VIDEO --at 4 --speaker "Cole Johnson" -o out.mp4

Line one is the speaker's name; line two is their title from team-roles.json (the site's Team
Members collection). Speakers without a title get the name alone. --line overrides line two.

The clip is 1920x1080 with alpha (QuickTime Animation), so it also drops onto a Resolve timeline.
Motion: a gold rule grows, the name and the second line ease in from the left a beat apart,
hold, then everything eases out together.
"""
import argparse
import json
import math
import os
import re
import subprocess
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

import typeset

HERE = Path(__file__).parent
W, H, FPS = 1920, 1080, 30
GOLD = (205, 170, 102, 255)
BONE = (235, 234, 230)
TITLE_FONT = os.environ.get('CTK_TITLE_FONT', str(Path.home() / 'Library/Fonts/Tiller-Bold.otf'))
# Line two matches the site's eyebrow style: JetBrains Mono Medium, uppercase, 0.08em tracking.
LINE_FONT = str(HERE / 'assets/fonts/JetBrainsMono-Medium.ttf')
LINE_SIZE, LINE_TRACK = 24, 0.08
X, BASE = 110, H - 118          # left edge of the rule, bottom of the block
HOLD = 6.0                      # seconds fully on screen
IN, OUT = 1.1, 0.6


# Site titles, trimmed for the screen: "Deacon for A/V" shows as "Deacon".
ROLES = {k: re.sub(r'\s+for\s+.*$', '', v) for k, v in json.loads((HERE / 'team-roles.json').read_text()).items()
         if not k.startswith('_')}


def ease_out(t):
    t = min(max(t, 0.0), 1.0)
    return 1 - (1 - t) ** 3


def ease_in(t):
    t = min(max(t, 0.0), 1.0)
    return t ** 3


class LowerThird:
    def __init__(self, speaker, line=None):
        self.speaker = speaker
        self.line = (line if line is not None else ROLES.get(speaker, '')).upper()
        self.text_w = max(typeset.width(speaker, TITLE_FONT, 56), typeset.width(self.line, LINE_FONT, LINE_SIZE, LINE_TRACK))
        self.rule_h = 76 if self.line else 62
        # Baselines: with two lines the name's capitals start at the top of the rule and line two
        # sits on its bottom; a name alone is centred on the rule by its cap height.
        cap = typeset.cap_height(TITLE_FONT, 56)
        top = BASE - self.rule_h
        self.name_baseline = top + cap if self.line else top + (self.rule_h + cap) / 2
        # Soft shade behind the block so white text reads on any background.
        shade = Image.new('L', (W, H), 0)
        ImageDraw.Draw(shade).rounded_rectangle(
            (X - 60, BASE - self.rule_h - 50, X + 40 + self.text_w + 90, BASE + 44), 40, fill=150)
        self.shade = shade.filter(ImageFilter.GaussianBlur(46))
        # Each line is drawn once; frames move the whole sprite by fractional pixels, so letters
        # glide together instead of snapping to whole pixels one by one.
        self.sprites = [self._sprite(self.speaker, TITLE_FONT, 56, 0.0, self.name_baseline, (255, 255, 255)),
                        self._sprite(self.line, LINE_FONT, LINE_SIZE, LINE_TRACK, BASE, BONE)]

    @staticmethod
    def _sprite(text, font, size, track, baseline, color):
        if not text:
            return None
        pad, base_in = 8, round(size * 1.2)
        img = Image.new('RGBA', (round(typeset.width(text, font, size, track)) + 2 * pad, round(size * 1.6)), (0, 0, 0, 0))
        typeset.draw(ImageDraw.Draw(img), (pad, base_in), text, font, size, color + (255,), 'ls', track)
        return img, pad, round(baseline) - base_in

    @property
    def duration(self):
        return IN + HOLD + OUT

    def frame(self, t):
        out_t = (t - IN - HOLD) / OUT
        leave = ease_in(out_t)                       # 0 → 1 while leaving
        rule = ease_out(t / 0.55)
        name = ease_out((t - 0.18) / 0.75)
        line = ease_out((t - 0.34) / 0.75)
        img = Image.new('RGBA', (W, H), (0, 0, 0, 0))

        shade_a = 0.75 * ease_out(t / 0.8) * (1 - leave)
        if shade_a > 0:
            img.putalpha(self.shade.point(lambda v: int(v * shade_a)))

        rh = self.rule_h * rule
        if rh > 0.5 and leave < 1:
            # Drawn at 4x height and scaled down so the rule grows smoothly.
            col = Image.new('RGBA', (4, self.rule_h * 4 + 8), (0, 0, 0, 0))
            mid = col.height / 2
            ImageDraw.Draw(col).rectangle((0, mid - rh * 2, 3, mid + rh * 2), fill=GOLD[:3] + (round(255 * (1 - leave)),))
            col = col.resize((4, self.rule_h + 2), Image.BOX)
            img.alpha_composite(col, (X, BASE - self.rule_h - 1))

        shift = -14 * leave
        tx = X + 28
        for prog, sprite in ((name, self.sprites[0]), (line, self.sprites[1])):
            a = prog * (1 - leave)
            if a <= 0 or sprite is None:
                continue
            spr, pad, top = sprite
            x = tx - 26 * (1 - prog) + shift - pad
            ix = math.floor(x)
            moved = spr.transform(spr.size, Image.AFFINE, (1, 0, -(x - ix), 0, 1, 0), resample=Image.BICUBIC)
            moved.putalpha(moved.getchannel('A').point(lambda v: round(v * a)))
            img.alpha_composite(moved, (ix, top))
        return img


def render_clip(speaker, line, out):
    lt = LowerThird(speaker, line)
    n = round(lt.duration * FPS)
    ff = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', f'{W}x{H}',
                           '-r', str(FPS), '-i', '-', '-c:v', 'qtrle', '-pix_fmt', 'argb', str(out)],
                          stdin=subprocess.PIPE)
    for i in range(n):
        ff.stdin.write(lt.frame(i / FPS).tobytes())
    ff.stdin.close()
    if ff.wait():
        raise SystemExit('ffmpeg failed')
    return out


def burn(video, at, clip, out):
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', str(video), '-i', str(clip),
                    '-filter_complex', f'[1:v]setpts=PTS+{at}/TB[lt];[0:v][lt]overlay=eof_action=pass:format=auto[v]',
                    '-map', '[v]', '-map', '0:a?', '-c:v', 'h264_videotoolbox', '-b:v', '10M',
                    '-c:a', 'copy', '-movflags', '+faststart', str(out)], check=True)
    return out


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('mode', choices=['clip', 'burn'])
    ap.add_argument('video', nargs='?')
    ap.add_argument('--at', type=float, default=4.0, help='seconds into the video where it starts')
    ap.add_argument('--speaker', required=True)
    ap.add_argument('--line', help="second line; default is the speaker's title from team-roles.json")
    ap.add_argument('-o', '--out', required=True)
    a = ap.parse_args()
    if a.mode == 'clip':
        print(render_clip(a.speaker, a.line, a.out))
    else:
        clip = Path(a.out).with_suffix('.lower-third.mov')
        render_clip(a.speaker, a.line, clip)
        print(burn(a.video, a.at, clip, a.out))
