#!/usr/bin/env python3
"""Decide when a sermon cut shows the slides, from the slide feed alone.

A slide shot starts when the slide feed changes (new slide or a pen stroke),
lasts until no change for HOLD seconds, merges with the next shot if the
speaker would be on screen for less than MIN_CAM seconds, and ends at once if
the slide feed goes blank. Shots under 4 s are dropped.

Usage: python3 sermon/slide-shots.py SLIDES.mp4 START DURATION [HOLD] > shots.json
Prints [[in, out], ...] in seconds from START.
"""
import json
import re
import subprocess
import sys

FPS = 4  # samples per second
CHANGE = 0.01  # mean pixel change (0-255) that counts as a slide change
BLANK = 1.0  # mean brightness below this = blank slide feed
MIN_CAM = 6
MIN_SHOT = 4


def series(path, start, duration, vf):
    out = subprocess.run(
        ['ffmpeg', '-v', 'error', '-ss', str(start), '-t', str(duration), '-i', path, '-vf',
         f'fps={FPS},scale=320:-2,format=gray,{vf}signalstats,'
         'metadata=print:key=lavfi.signalstats.YAVG:file=-', '-f', 'null', '-'],
        capture_output=True, text=True, check=True).stdout
    return [float(v) for v in re.findall(r'YAVG=([0-9.eE+-]+)', out)]


def main():
    path, start, duration = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
    hold = float(sys.argv[4]) if len(sys.argv) > 4 else 12
    change = series(path, start, duration, 'tblend=all_mode=difference,')
    bright = series(path, start, duration, '')
    events = [i / FPS for i, v in enumerate(change) if v > CHANGE and i < len(bright) and bright[i] > BLANK]
    shots = []
    for t in events:
        if shots and t <= shots[-1][1] + MIN_CAM:
            shots[-1][1] = max(shots[-1][1], t + hold)
        else:
            shots.append([t, t + hold])
    blank = [i / FPS for i, v in enumerate(bright) if v < BLANK]
    out = []
    for a, b in shots:
        b = min(b, duration, *[t for t in blank if a <= t < b])
        if b - a >= MIN_SHOT:
            out.append([round(a, 2), round(b, 2)])
    json.dump(out, sys.stdout)
    print()


if __name__ == '__main__':
    main()
