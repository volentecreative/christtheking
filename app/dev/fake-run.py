#!/usr/bin/env python3
"""A stand-in for sermon/run.py, for exercising Sermon Drop without the real pipeline.

Point the app at it:
    defaults write com.volente.sermondrop cliScript ~/ctk-sermon-pipeline/app/dev/fake-run.py
Back to the real CLI:
    defaults delete com.volente.sermondrop cliScript

Jobs live under $SERMON_FAKE_ROOT (default ~/Library/Caches/SermonDropFake). Long commands
(analyze, thumbs, render) run in the foreground, update `task` over ~6 s, then finish.
Set SERMON_FAKE_PROXY=0 to skip making the proxy video.
"""
import json
import os
import shutil
import signal
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
SAMPLE = HERE.parent / "sample-job.json"
ROOT = Path(os.environ.get("SERMON_FAKE_ROOT", Path.home() / "Library/Caches/SermonDropFake"))
STEPS = 6.0
TEXT_FIELDS = ("title", "speaker", "series", "scripture", "short_title")
CARD_FIELDS = ("title", "speaker", "thumb", "short_title", "nudge")


def job_path(arg):
    p = Path(arg).expanduser()
    return p / "job.json" if p.is_dir() else p


def load(p):
    return json.loads(p.read_text())


def save(p, job):
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(job, indent=1))
    os.replace(tmp, p)  # atomic, like the real CLI


def parse_value(raw):
    try:
        return json.loads(raw)
    except ValueError:
        return raw


def assign(job, path, value):
    keys = path.split(".")
    node = job
    for k in keys[:-1]:
        node = node[int(k)] if isinstance(node, list) else node[k]
    last = keys[-1]
    if isinstance(node, list):
        node[int(last)] = value
    else:
        node[last] = value


# ---- images ---------------------------------------------------------------

def frame_image(path, label, shade):
    from PIL import Image, ImageDraw
    img = Image.new("RGB", (640, 360), (shade, shade, shade))
    d = ImageDraw.Draw(img)
    d.ellipse((250, 70, 390, 210), fill=(shade + 40, shade + 40, shade + 40))
    d.rectangle((200, 220, 440, 360), fill=(shade + 30, shade + 30, shade + 30))
    d.text((20, 20), label, fill=(235, 235, 235))
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, quality=85)


def card_image(jobdir, talk):
    from PIL import Image, ImageDraw, ImageFilter, ImageFont
    thumbs = talk.get("thumbs") or []
    i = talk.get("thumb")
    if i is not None and 0 <= i < len(thumbs):
        frame = Image.open(jobdir / thumbs[i]["path"]).convert("RGB").resize((1280, 720))
    else:
        frame = Image.new("RGB", (1280, 720), (40, 40, 40))
    # nudge = [dx, dy, zoom]: shares of the card size, zoom about the centre; blurred fill behind.
    dx, dy, zoom = talk.get("nudge") or (0, 0, 1)
    img = frame.filter(ImageFilter.GaussianBlur(40))
    w, h = int(1280 * zoom), int(720 * zoom)
    moved = frame.resize((w, h))
    img.paste(moved, (int((1280 - w) / 2 + dx * 1280), int((720 - h) / 2 + dy * 720)))
    d = ImageDraw.Draw(img)
    d.rectangle((0, 420, 1280, 720), fill=(20, 20, 20))
    try:
        big = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 56)
        small = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 32)
    except OSError:
        big = small = ImageFont.load_default()
    d.text((60, 470), talk.get("short_title") or talk.get("title") or "", font=big, fill=(255, 255, 255))
    sub = " · ".join(x for x in [talk.get("speaker"), talk.get("series")] if x)
    d.text((60, 560), sub, font=small, fill=(190, 190, 190))
    out = jobdir / "cards" / f"{talk['_i']}.jpg"
    out.parent.mkdir(parents=True, exist_ok=True)
    img.save(out, quality=85)
    return f"cards/{talk['_i']}.jpg"


def make_thumbs(jobdir, job, i, seed=0):
    talk = job["talks"][i]
    dur = talk["out"] - talk["in"]
    talk["thumbs"] = []
    for k in range(6):
        t = round(dur * (k + 1) / 7, 1)
        rel = f"thumbs/{i}-{k}-{seed}.jpg"
        frame_image(jobdir / rel, f"{talk['kind']} frame {k + 1}  t={t}s", 60 + k * 18)
        talk["thumbs"].append({"t": t, "path": rel})
    talk["thumb"] = 0
    talk["_i"] = i
    talk["card"] = card_image(jobdir, talk)
    del talk["_i"]


def make_proxy(jobdir, length):
    out = jobdir / "proxy.mp4"
    cache = ROOT / "proxy-cache.mp4"
    if not cache.exists():
        subprocess.run([
            "ffmpeg", "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", f"testsrc=size=320x180:rate=1:duration={length}",
            "-f", "lavfi", "-i", f"sine=frequency=440:duration={length}",
            "-c:v", "libx264", "-preset", "ultrafast", "-g", "10", "-c:a", "aac", "-shortest", str(cache),
        ], check=True)
    shutil.copy(cache, out)
    return "proxy.mp4"


# ---- long tasks ----------------------------------------------------------

def run_task(p, name, talk, steps, finish):
    job = load(p)
    job["task"] = {"name": name, "talk": talk, "step": steps[0], "fraction": 0.0,
                   "pid": os.getpid(), "started": datetime.now().isoformat(timespec="seconds")}
    if name == "analyze":
        job["stage"] = "analyzing"
    if name == "render":
        job["stage"] = "rendering"
    save(p, job)

    def stop(*_):
        sys.exit(1)
    signal.signal(signal.SIGTERM, stop)

    ticks = 12
    for k in range(1, ticks + 1):
        time.sleep(STEPS / ticks)
        job = load(p)
        if job.get("task") is None:  # cancelled
            return
        job["task"]["fraction"] = round(k / ticks, 3)
        job["task"]["step"] = steps[min(len(steps) - 1, k * len(steps) // (ticks + 1))]
        save(p, job)
    job = load(p)
    finish(job)
    job["task"] = None
    save(p, job)


def cmd_new(args):
    src = [str(Path(a).expanduser()) for a in args]
    sample = json.loads(SAMPLE.read_text())
    jobdir = ROOT / sample["date"]
    jobdir.mkdir(parents=True, exist_ok=True)
    sample["dir"] = str(jobdir)
    sample["stage"] = "new"
    sample["sources"] = {"cam": src[0] if src else None, "slides": src[1] if len(src) > 1 else None,
                         "mic": src[2] if len(src) > 2 else None, "program": None}
    for t in sample["talks"]:
        t["thumbs"], t["thumb"], t["card"] = [], None, None
    sample["talks"] = []  # analyze finds them
    p = jobdir / "job.json"
    save(p, sample)
    print(f"Created job for {sample['date']}")
    print(p)


def cmd_analyze(p):
    def finish(job):
        jobdir = p.parent
        sample = json.loads(SAMPLE.read_text())
        job["talks"] = sample["talks"]
        if os.environ.get("SERMON_FAKE_PROXY", "1") != "0":
            job["proxy"] = make_proxy(jobdir, 6200)
        for i in range(len(job["talks"])):
            make_thumbs(jobdir, job, i)
        job["stage"] = "review"
    run_task(p, "analyze", None,
             ["Reading the guide", "Transcribing the service", "Finding the talks", "Making the proxy",
              "Picking thumbnails"], finish)


def cmd_thumbs(p, i):
    def finish(job):
        make_thumbs(p.parent, job, i, seed=int(time.time()) % 1000)
    run_task(p, "thumbs", i, ["Scanning frames", "Scoring faces", "Making the card"], finish)


def cmd_card(p, i):
    job = load(p)
    talk = job["talks"][i]
    talk["_i"] = i
    rel = card_image(p.parent, talk)
    time.sleep(0.5)
    job = load(p)  # re-read so edits made meanwhile survive
    job["talks"][i]["card"] = rel
    save(p, job)


def cmd_render(p, talks):
    def finish(job):
        idx = talks or list(range(len(job["talks"])))
        for i in idx:
            t = job["talks"][i]
            name = f"{job['date']} {t['kind']} - {t['speaker']} - {t['title']}.mp4"
            out = p.parent / name
            proxy = p.parent / (job.get("proxy") or "")
            if proxy.is_file():
                out.unlink(missing_ok=True)
                os.link(proxy, out)  # stands in for a real render without the disk cost
            else:
                out.write_bytes(b"")
            t["output"] = name
            t["rendered_with"] = {k: t.get(k) for k in ("in", "out", "title", "speaker", "series", "thumb")}
        job["stage"] = "rendered"
    run_task(p, "render", talks[0] if len(talks) == 1 else None,
             ["Cutting the talk", "Grading", "Mixing audio", "Adding the lower third", "Encoding"], finish)


def cmd_cancel(p):
    job = load(p)
    task = job.get("task")
    job["task"] = None
    job["stage"] = "review" if job.get("talks") else "new"
    save(p, job)
    if task and task.get("pid"):
        try:
            os.kill(task["pid"], signal.SIGTERM)
        except ProcessLookupError:
            pass
    print("Cancelled")


def cmd_status(p):
    job = load(p)
    print(f"{job['date']}  stage={job['stage']}  task={(job.get('task') or {}).get('step')}")
    for i, t in enumerate(job.get("talks", [])):
        print(f"  {i} {t['kind']}: {t['title']} — {t['speaker']}  in={t['in']} out={t['out']} output={t.get('output')}")


def main(argv):
    if not argv:
        print(__doc__)
        return 2
    cmd, rest = argv[0], argv[1:]
    if cmd == "new":
        cmd_new(rest)
        return 0
    p = job_path(rest[0])
    if cmd == "set":
        job = load(p)
        cards = set()
        for a in rest[1:]:
            k, _, v = a.partition("=")
            text = k.split(".")[-1] in TEXT_FIELDS
            assign(job, k, (v or None) if text else parse_value(v))
            parts = k.split(".")
            if parts[0] == "talks" and parts[-1] in CARD_FIELDS:
                cards.add(int(parts[1]))
        save(p, job)
        for i in sorted(cards):  # like run.py: card fields re-render the card
            cmd_card(p, i)
    elif cmd == "analyze":
        cmd_analyze(p)
    elif cmd == "thumbs":
        cmd_thumbs(p, int(rest[1]))
    elif cmd == "card":
        cmd_card(p, int(rest[1]))
    elif cmd == "render":
        cmd_render(p, [int(x) for x in rest[1:]])
    elif cmd == "cancel":
        cmd_cancel(p)
    elif cmd == "status":
        cmd_status(p)
    else:
        print(f"unknown command {cmd}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
