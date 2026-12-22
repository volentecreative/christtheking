#!/usr/bin/env python3
"""Animated speaker lower third, rendered as a transparent clip and burned into a video.

    lower_third.py clip  --speaker "Andy Naselli" --line "The Serpent-Striking Seed of the Woman" -o lt.mov
    lower_third.py burn  VIDEO --at 4 --speaker ... --line ... -o out.mp4

The clip is 1920x1080 with alpha (QuickTime Animation), so it also drops onto a Resolve timeline.
Motion: a gold rule grows, the name and the second line ease in from the left a beat apart,
hold, then everything eases out together.
"""
import argparse
import os
import subprocess
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = Path(__file__).parent
W, H, FPS = 1920, 1080, 30
GOLD = (205, 170, 102, 255)
BONE = (235, 234, 230)
TITLE_FONT = os.environ.get('CTK_TITLE_FONT', str(Path.home() / 'Library/Fonts/Tiller-Bold.otf'))
LINE_FONT = str(HERE / 'assets/fonts/SourceSerif4-Regular.ttf')
X, BASE = 110, H - 118          # left edge of the rule, bottom of the block
HOLD = 6.0                      # seconds fully on screen
IN, OUT = 1.1, 0.6


def ease_out(t):
    t = min(max(t, 0.0), 1.0)
    return 1 - (1 - t) ** 3


def ease_in(t):
    t = min(max(t, 0.0), 1.0)
    return t ** 3


class LowerThird:
    def __init__(self, speaker, line):
        self.name_font = ImageFont.truetype(TITLE_FONT, 56)
        self.line_font = ImageFont.truetype(LINE_FONT, 31)
        d = ImageDraw.Draw(Image.new('RGBA', (1, 1)))
        self.speaker, self.line = speaker, line
        self.text_w = max(d.textlength(speaker, font=self.name_font), d.textlength(line, font=self.line_font))
        self.rule_h = 104
        # Soft shade behind the block so white text reads on any background.
        shade = Image.new('L', (W, H), 0)
        ImageDraw.Draw(shade).rounded_rectangle(
            (X - 60, BASE - self.rule_h - 50, X + 40 + self.text_w + 90, BASE + 44), 40, fill=150)
        self.shade = shade.filter(ImageFilter.GaussianBlur(46))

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

        d = ImageDraw.Draw(img)
        rh = self.rule_h * rule
        if rh > 1 and leave < 1:
            mid = BASE - self.rule_h / 2
            a = int(255 * (1 - leave))
            d.rectangle((X, mid - rh / 2, X + 4, mid + rh / 2), fill=GOLD[:3] + (a,))

        shift = -14 * leave
        tx = X + 28
        for prog, text, font, y, color in (
            (name, self.speaker, self.name_font, BASE - self.rule_h - 2, (255, 255, 255)),
            (line, self.line, self.line_font, BASE - 38, BONE),
        ):
            a = prog * (1 - leave)
            if a <= 0:
                continue
            layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
            ImageDraw.Draw(layer).text((tx - 26 * (1 - prog) + shift, y), text, font=font, fill=color + (int(255 * a),))
            img = Image.alpha_composite(img, layer)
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
    ap.add_argument('--line', required=True)
    ap.add_argument('-o', '--out', required=True)
    a = ap.parse_args()
    if a.mode == 'clip':
        print(render_clip(a.speaker, a.line, a.out))
    else:
        clip = Path(a.out).with_suffix('.lower-third.mov')
        render_clip(a.speaker, a.line, clip)
        print(burn(a.video, a.at, clip, a.out))
