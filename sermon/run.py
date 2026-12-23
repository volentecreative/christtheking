#!/usr/bin/env python3
"""One Sunday, start to finish: raw service files in, finished talks out.

    run.py new FOLDER_OR_FILES...      create the job; prints its job.json path
    run.py analyze JOB                 guide, transcript, find the talks, proxy, thumbnails
    run.py set JOB key=value ...       e.g. talks.1.title="..." talks.1.in=3899.3 talks.0.thumb=2
    run.py thumbs JOB TALK             pick thumbnail options again (after moving in/out)
    run.py card JOB TALK               re-render the branded card preview
    run.py render JOB [TALK...]        render the talks (default: every talk that needs it)
    run.py cancel JOB                  stop the running task
    run.py status JOB                  short summary

JOB is a job.json path or its folder. job.json is the only state; the format is in app/JOB_FORMAT.md.
The Mac app (app/) is a front end over these commands, so anything it does can be done here too.
"""
import contextlib
import datetime as dt
import fcntl
import json
import os
import re
import signal
import subprocess
import sys
import time
import wave
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
PY = str(REPO / '.venv/bin/python')
ROOT = Path.home() / 'CTK Sermons'
GUIDE_FOLDER = '1XpMkoXDLQzFTUNmMcQ0bjg9uVxCwHrAi'   # Drive folder of worship service guides, YYYY-MM-DD
RCLONE_REMOTE = 'gdrive_work:'
WHISPER_MODEL = Path.home() / '.cache/whisper/ggml-large-v3-turbo.bin'
SLIDE_HOLD = 15          # seconds a slide stays up after its last change
XFADE = 0.5              # slide/speaker crossfade
LT_MIN_SHOT = 8          # lower third goes in the first speaker shot at least this long
EDIT_FIELDS = ('in', 'out', 'title', 'speaker', 'series', 'thumb')
ENV = {**os.environ, 'PATH': f"/opt/homebrew/bin:/usr/local/bin:{os.environ.get('PATH', '')}"}


# ---------- job file ----------

def job_path(arg):
    p = Path(arg).expanduser().resolve()
    return p / 'job.json' if p.is_dir() else p


@contextlib.contextmanager
def locked(path):
    with open(path.with_suffix('.lock'), 'a') as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lk, fcntl.LOCK_UN)


def load(path):
    return json.loads(path.read_text())


def save(path, job):
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(job, indent=1))
    os.replace(tmp, path)


def update(path, fn):
    """Read-modify-write under the lock, so the app's edits and a running task never clobber each other."""
    with locked(path):
        job = load(path)
        fn(job)
        save(path, job)
        return job


def rel(job, p):
    p = Path(p)
    return str(p.relative_to(job['dir'])) if p.is_absolute() and str(p).startswith(job['dir']) else str(p)


def absp(job, p):
    return p if p is None or os.path.isabs(p) else os.path.join(job['dir'], p)


def log(path, msg):
    with open(path.parent / 'job.log', 'a') as f:
        f.write(f"{dt.datetime.now():%H:%M:%S} {msg}\n")


class Task:
    """Marks a long command in job.json (step, fraction) and records failures as job.error."""

    def __init__(self, path, name, talk=None):
        self.path, self.name, self.talk = path, name, talk

    def __enter__(self):
        with locked(self.path):
            job = load(self.path)
            if job.get('task') and pid_alive(job['task'].get('pid')):
                sys.exit(f"busy: {job['task']['name']} is running (pid {job['task']['pid']})")
            job['task'] = {'name': self.name, 'talk': self.talk, 'step': 'Starting', 'fraction': 0.0,
                           'pid': os.getpid(), 'started': dt.datetime.now().isoformat(timespec='seconds')}
            job['error'] = None
            save(self.path, job)
        os.setpgrp() if os.getpgrp() != os.getpid() else None
        log(self.path, f"{self.name} started")
        return self

    def step(self, label, fraction=None):
        def f(job):
            if job.get('task'):
                job['task']['step'] = label
                job['task']['fraction'] = None if fraction is None else round(min(max(fraction, 0), 1), 3)
        update(self.path, f)
        log(self.path, f"  {label}")

    def __exit__(self, kind, err, tb):
        def f(job):
            job['task'] = None
            if err is not None and kind not in (KeyboardInterrupt,):
                job['error'] = f"{self.name} failed: {err}"
                job['stage'] = job.get('stage') if job.get('stage') not in ('analyzing', 'rendering') else 'error'
        update(self.path, f)
        log(self.path, f"{self.name} {'failed: ' + str(err) if err else 'done'}")
        return False


def pid_alive(pid):
    if not pid:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def sh(cmd, **kw):
    r = subprocess.run([str(c) for c in cmd], env=ENV, capture_output=True, text=True, **kw)
    if r.returncode:
        raise RuntimeError(f"{Path(str(cmd[0])).name} {' '.join(map(str, cmd[1:3]))}: {r.stderr.strip()[-400:]}")
    return r.stdout


def ffmpeg_progress(cmd, total, on_fraction):
    """Run ffmpeg with -progress and report out_time / total."""
    p = subprocess.Popen([str(c) for c in cmd[:1]] + ['-progress', 'pipe:1', '-nostats'] + [str(c) for c in cmd[1:]],
                         env=ENV, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    last = 0
    for line in p.stdout:
        if line.startswith('out_time_us=') and line[12:].strip().isdigit():
            f = int(line[12:]) / 1e6 / total
            if f - last > 0.02:
                on_fraction(f)
                last = f
    err = p.stderr.read()
    if p.wait():
        raise RuntimeError(f"ffmpeg: {err.strip()[-400:]}")


def duration(path):
    return float(sh(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path]))


# ---------- new ----------

def classify(paths):
    files = []
    for p in paths:
        p = Path(p).expanduser()
        files += sorted(p.rglob('*')) if p.is_dir() else [p]
    # A drop can include short test recordings (a "pre-service test" folder): the biggest file of each kind wins.
    cands = {'cam': [], 'slides': [], 'mic': [], 'program': []}
    for f in files:
        n, ext = f.name.lower(), f.suffix.lower()
        if ext in ('.wav', '.aif', '.aiff') and 'mic 1' in n:
            cands['mic'].append(f)
        elif ext in ('.mp4', '.mov') and 'cam 1' in n:
            cands['cam'].append(f)
        elif ext in ('.mp4', '.mov') and 'cam 2' in n:
            cands['slides'].append(f)
        elif ext in ('.mp4', '.mov') and 'cam' not in n:
            cands['program'].append(f)
    src = {k: str(max(v, key=lambda f: f.stat().st_size)) if v else None for k, v in cands.items()}
    missing = [k for k in ('cam', 'mic') if not src[k]]
    if missing:
        sys.exit(f"couldn't find the {' and '.join(missing)} file (looked for 'CAM 1' video and 'MIC 1' audio)")
    return src


def service_date(paths, src):
    for p in paths:
        m = re.search(r'(20\d\d)[-_. ]?(\d\d)[-_. ]?(\d\d)', str(p))
        if m:
            return f"{m[1]}-{m[2]}-{m[3]}"
    t = os.stat(src['cam']).st_birthtime
    d = dt.date.fromtimestamp(t)
    d -= dt.timedelta(days=(d.weekday() + 1) % 7)     # back to that week's Sunday
    return d.isoformat()


def cmd_new(paths, date=None):
    src = classify(paths)
    date = date or service_date(paths, src)
    d = ROOT / date
    d.mkdir(parents=True, exist_ok=True)
    path = d / 'job.json'
    if path.exists():
        job = load(path)
        job['sources'] = src
    else:
        job = {'version': 1, 'date': date, 'dir': str(d), 'sources': src, 'proxy': None, 'stage': 'new',
               'task': None, 'error': None, 'speakers': speakers(), 'talks': []}
    save(path, job)
    print(path)


def speakers():
    roles = {k: v for k, v in json.loads((HERE / 'team-roles.json').read_text()).items() if not k.startswith('_')}
    names = dict(roles)
    man = ROOT / 'thumbnail-cards/sources/manifest.json'
    if man.exists():
        for m in json.loads(man.read_text()):
            names.setdefault(m['speaker'], None)
    return [{'name': n, 'title': (t.split(' for ')[0] if t else None)} for n, t in sorted(names.items())]


# ---------- analyze ----------

def guide(date):
    txt = subprocess.run(['rclone', 'cat', f"{RCLONE_REMOTE}{date}.txt", '--drive-root-folder-id', GUIDE_FOLDER,
                          '--drive-export-formats', 'txt'], env=ENV, capture_output=True, text=True).stdout
    talks = []
    for kind in ('EXHORTATION', 'SERMON'):
        m = re.search(rf'^{kind}\s{{2,}}(.+?)\s*\n(.+?)\s*$', txt, re.M)
        if m:
            title, scripture = m[2].strip(), None
            s = re.match(r'^(.*?)\s*\(([^()]*\d[^()]*)\)$', title)
            if s:
                title, scripture = s[1], s[2]
            talks.append({'kind': kind.title(), 'speaker': m[1].strip(), 'title': title, 'scripture': scripture})
    return talks


def transcribe(task, wav16, out_base, lo=0.0, hi=1.0):
    p = subprocess.Popen(['whisper-cli', '-m', str(WHISPER_MODEL), '-f', str(wav16), '-l', 'en', '-oj', '-ovtt', '-osrt',
                          '-otxt', '-of', str(out_base), '-pp'], env=ENV, stdout=subprocess.DEVNULL,
                         stderr=subprocess.PIPE, text=True)
    for line in p.stderr:
        m = re.search(r'progress\s*=\s*(\d+)%', line)
        if m:
            task.step('Transcribing', lo + (hi - lo) * int(m[1]) / 100)
    if p.wait():
        raise RuntimeError('whisper failed')
    return json.loads(Path(str(out_base) + '.json').read_text())['transcription']


def to16k(src, out, start=None, dur=None):
    cmd = ['ffmpeg', '-v', 'error', '-y'] + (['-ss', start, '-t', dur] if start is not None else []) + \
          ['-i', src, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', out]
    sh(cmd)


def segments(tr):
    return [{'a': s['offsets']['from'] / 1000, 'b': s['offsets']['to'] / 1000, 'text': s['text'].strip()} for s in tr]


def last_of_run(segs, i):
    """Whisper repeats a line (with collapsed timings) when it is unsure; the last copy has the real time."""
    while i + 1 < len(segs) and segs[i + 1]['text'] == segs[i]['text']:
        i += 1
    return i


def find(segs, pattern, lo=0, hi=None, min_dur=0.0):
    rx = re.compile(pattern, re.I)
    for i in range(lo, len(segs) if hi is None else hi):
        if rx.search(segs[i]['text']) and segs[i]['b'] - segs[i]['a'] >= min_dur:
            return i
    return None


def detect(segs, plan):
    """Find each talk's in and out points from the liturgy's own cues, with a length-based fallback."""
    found = {}
    # Exhortation: "<Name> will exhort us from God's word." ... "Thank you, <Name>."
    i = find(segs, r'will exhort us|exhort us from')
    if i is not None:
        s = i + 1
        while s < len(segs) and segs[s]['text'] == segs[i]['text']:
            s += 1
        j = find(segs, r'^thank you,? \w+', s, min_dur=0.8)     # the real "Thank you, Cole" (copies have no length)
        j0 = find(segs, r'^thank you,? \w+', s)                # its first copy: nothing after it is the talk
        if j is not None:
            body = [seg['b'] for seg in segs[s:j0] if seg['b'] - seg['a'] >= 0.3] or [segs[j0 - 1]['b']]
            last = max(body)
            found['Exhortation'] = (segs[s]['a'] - 0.5, min(last + 3, segs[j]['a'] - 0.3),
                                    f"after “{segs[i]['text'][:40]}” to before “{segs[j]['text'][:30]}”")
    # Sermon: ends with the prayer before "Now that we have heard the word of God";
    # starts at the opening "Let's pray" after the Scripture readings.
    e = find(segs, r'now that we have heard the word')
    if e is not None:
        amen = max((k for k in range(e) if re.match(r'^amen\.?$', segs[k]['text'], re.I)), default=e - 1)
        out = segs[amen]['b'] + 3
        reading = max((k for k in range(e) if re.search(r'this is the word of the lord', segs[k]['text'], re.I)),
                      default=None)
        lo = reading + 1 if reading is not None else max(0, e - 2000)
        # the opening prayer is the last one that still leaves a sermon's worth of time before the end
        rx = re.compile(r"let'?s pray|let us pray|pray with me", re.I)
        p = max((k for k in range(lo, e) if rx.search(segs[k]['text']) and segs[e]['a'] - segs[k]['a'] > 900),
                default=None)
        if p is not None:
            p = last_of_run(segs, p)
            found['Sermon'] = (segs[p]['a'] - 1.2, out, f"from “{segs[p]['text'][:30]}” to 3 s after the closing Amen")
    # Fallback: speech blocks by length (sermon = longest, exhortation = 3-12 min before it)
    blocks = []
    for s in segs:
        if blocks and s['a'] - blocks[-1][1] < 6:
            blocks[-1][1] = s['b']
        else:
            blocks.append([s['a'], s['b']])
    if 'Sermon' not in found and blocks:
        a, b = max(blocks, key=lambda x: x[1] - x[0])
        found['Sermon'] = (a, b + 2, 'guessed from the longest stretch of speech — check it')
    if 'Exhortation' not in found:
        sa = found['Sermon'][0]
        cands = [x for x in blocks if 180 <= x[1] - x[0] <= 720 and x[1] < sa and x[0] > blocks[0][1]]
        if cands:
            a, b = max(cands, key=lambda x: x[1] - x[0])
            found['Exhortation'] = (a, b + 2, 'guessed from a 3–12 minute stretch before the sermon — check it')
    talks = []
    for kind in ('Exhortation', 'Sermon'):
        info = next((g for g in plan if g['kind'] == kind), {'kind': kind, 'speaker': None, 'title': None, 'scripture': None})
        if kind not in found:
            continue
        a, b, note = found[kind]
        a, b = round(max(a, 0), 1), round(b, 1)
        talks.append({'kind': kind, 'title': info['title'], 'speaker': info['speaker'], 'series': None,
                      'scripture': info.get('scripture'), 'in': a, 'out': b,
                      'detected': {'in': a, 'out': b, 'note': note}, 'thumbs': [], 'thumb': None, 'card': None,
                      'output': None, 'transcript': None, 'fcpxml': None, 'rendered_with': None, 'transistor': None})
    return talks


def make_proxy(task, job, lo, hi):
    out = Path(job['dir']) / 'proxy.mp4'
    total = duration(job['sources']['cam'])
    ffmpeg_progress(['ffmpeg', '-v', 'error', '-y', '-i', job['sources']['cam'], '-i', job['sources']['mic'],
                     '-map', '0:v', '-map', '1:a', '-vf', 'scale=-2:540', '-c:v', 'h264_videotoolbox', '-b:v', '2M',
                     '-c:a', 'aac', '-b:a', '96k', '-ac', '1', '-movflags', '+faststart', out], total,
                    lambda f: task.step('Making a preview copy', lo + (hi - lo) * f))
    return 'proxy.mp4'


def cmd_analyze(path):
    with Task(path, 'analyze') as task:
        update(path, lambda j: j.update(stage='analyzing'))
        job = load(path)
        d = Path(job['dir'])
        work = d / 'work'
        work.mkdir(exist_ok=True)
        task.step('Reading the worship service guide', 0.01)
        plan = guide(job['date'])
        log(path, f"  guide: {plan}")
        tj = work / 'service.json'
        if tj.exists():
            tr = json.loads(tj.read_text())['transcription']
        else:
            task.step('Preparing the audio', 0.02)
            to16k(job['sources']['mic'], work / 'mic16k.wav')
            tr = transcribe(task, work / 'mic16k.wav', work / 'service', 0.03, 0.55)
        task.step('Finding the talks', 0.56)
        talks = detect(segments(tr), plan)
        if not talks:
            raise RuntimeError("couldn't find the exhortation or the sermon in the transcript")
        update(path, lambda j: j.update(talks=talks))
        proxy = make_proxy(task, job, 0.57, 0.75) if not (d / 'proxy.mp4').exists() else 'proxy.mp4'
        update(path, lambda j: j.update(proxy=proxy))
        for i in range(len(talks)):
            pick_thumbs(path, i, task, 0.75 + 0.25 * i / len(talks), 0.75 + 0.25 * (i + 1) / len(talks))
        update(path, lambda j: j.update(stage='review'))


# ---------- thumbnails and cards ----------

def slide_shots(job, talk):
    if not job['sources'].get('slides'):
        return []
    a, b = talk['in'], talk['out']
    cache = Path(job['dir']) / 'work' / f"shots-{a:.1f}-{b:.1f}.json"
    if not cache.exists():
        cache.write_text(sh([PY, HERE / 'slide-shots.py', job['sources']['slides'], a, b - a, SLIDE_HOLD]))
    return json.loads(cache.read_text())


def pick_thumbs(path, i, task, lo, hi):
    sys.path.insert(0, str(HERE))
    import thumbnail as T
    job = load(path)
    talk = job['talks'][i]
    a, b = talk['in'], talk['out']
    task.step(f"Finding slides in the {talk['kind'].lower()}", lo)
    skip = slide_shots(job, talk)
    judge = T.Judge()
    dur = b - a
    step = max(T.STEP, dur / 240)
    times = [t for t in np.arange(T.EDGE, dur - T.EDGE, step) if not any(x - T.EDGE < t < y + T.EDGE for x, y in skip)]
    rows = []
    for n, t in enumerate(times):
        if n % 10 == 0:
            task.step(f"Choosing thumbnails for the {talk['kind'].lower()}", lo + (hi - lo) * 0.9 * n / max(len(times), 1))
        m = judge.measure(job['sources']['cam'], a + float(t))
        if m:
            m['t'] = float(t)
            rows.append(m)
    picks = []
    if rows:
        yaw = float(np.median([r['yaw'] for r in rows]))
        for r in rows:
            r['usual_yaw'], r['turn'] = yaw, abs(r['yaw'] - yaw)
            r['rejected'] = T.rejected(r)
        T.score_talk(rows)
        rows.sort(key=lambda r: (bool(r['rejected']), -r.get('score', 0)))
        for r in rows:
            if all(abs(r['t'] - p) >= 20 for p in picks):
                picks.append(r['t'])
            if len(picks) == 6:
                break
    td = Path(job['dir']) / 'thumbs'
    td.mkdir(exist_ok=True)
    thumbs = []
    for k, t in enumerate(picks):
        out = td / f"{i}-{k}-{int(a)}.jpg"
        sh(['ffmpeg', '-v', 'error', '-y', '-ss', f"{a + t:.3f}", '-i', job['sources']['cam'], '-frames:v', '1',
            '-q:v', '2', out])
        thumbs.append({'t': round(t, 2), 'path': rel(job, out)})

    def f(j):
        j['talks'][i]['thumbs'] = thumbs
        j['talks'][i]['thumb'] = 0 if thumbs else None
    update(path, f)
    if thumbs:
        make_card(path, i)


def make_card(path, i):
    job = load(path)
    talk = job['talks'][i]
    if talk.get('thumb') is None or not talk['thumbs']:
        return
    frame = absp(job, talk['thumbs'][talk['thumb']]['path'])
    cd = Path(job['dir']) / 'cards'
    cd.mkdir(exist_ok=True)
    stamp = int(time.time())
    out = cd / f"{i}-{stamp}.jpg"
    sh([PY, HERE / 'thumbnail_card.py', frame, '--title', talk['title'] or talk['kind'],
        '--speaker', talk['speaker'] or '', '--kind', talk['kind'], '-o', out,
        *(['--short-title', talk['short_title']] if talk.get('short_title') else []),
        *(['--nudge', *map(str, talk['nudge'])] if talk.get('nudge') else [])])
    stripped = cd / f"{i}-{stamp}-stripped.jpg"   # same photo and exposure fix, no text or tag
    sh([PY, HERE / 'thumbnail_card.py', frame, '--title', talk['title'] or talk['kind'],
        '--speaker', talk['speaker'] or '', '--kind', talk['kind'], '--clean', '-o', stripped,
        *(['--nudge', *map(str, talk['nudge'])] if talk.get('nudge') else [])])
    web = cd / f"{i}-{stamp}-web.webp"   # the website's copy: 960px WebP, about 20 KB; YouTube keeps the 1280px JPEG
    from PIL import Image
    im = Image.open(out).convert('RGB')
    im.resize((960, round(im.height * 960 / im.width)), Image.LANCZOS).save(web, 'WEBP', quality=78, method=6)
    old = [talk.get('card'), talk.get('card_stripped'), talk.get('card_web')]

    def f(j):
        j['talks'][i]['card'] = rel(job, out)
        j['talks'][i]['card_stripped'] = rel(job, stripped)
        j['talks'][i]['card_web'] = rel(job, web)
    update(path, f)
    for o, new in zip(old, (out, stripped, web)):
        if o and absp(job, o) != str(new) and os.path.exists(absp(job, o)):
            os.remove(absp(job, o))


SOURCES = ROOT / 'thumbnail-cards/sources'


def keep_frame(job, i, name):
    """Save the chosen frame and card wording to the shared manifest, so every card can be rebuilt
    later with a new template (sermon/rebuild_cards.py) without going back to the video."""
    talk = job['talks'][i]
    if talk.get('thumb') is None or not talk['thumbs']:
        return
    import shutil
    key = f"{job['date']}-{talk['kind'].lower()}"
    (SOURCES / 'frames').mkdir(parents=True, exist_ok=True)
    shutil.copy2(absp(job, talk['thumbs'][talk['thumb']]['path']), SOURCES / 'frames' / f"{key}.jpg")
    man = SOURCES / 'manifest.json'
    rows = json.loads(man.read_text()) if man.exists() else []
    rows = [r for r in rows if r.get('key') != key]
    rows.append({'key': key, 'yt': None, 'cms_item': None, 'slug': None, 'title': talk['title'],
                 'short_title': talk.get('short_title'), 'nudge': talk.get('nudge'), 'speaker': talk['speaker'], 'kind': talk['kind'],
                 'frame': f"frames/{key}.jpg", 'date': job['date'], 'status': 'rendered'})
    tmp = man.with_suffix('.tmp')
    tmp.write_text(json.dumps(rows, indent=1))
    os.replace(tmp, man)


def cmd_thumbs(path, i):
    with Task(path, 'thumbs', i) as task:
        pick_thumbs(path, i, task, 0, 1)


# ---------- render ----------

def safe(s):
    return re.sub(r'[/:\\]', '-', s or '').strip()


def needs_render(talk):
    rw = talk.get('rendered_with')
    return not rw or any(rw.get(k) != talk.get(k) for k in EDIT_FIELDS) or not talk.get('output')


def lower_third_at(shots, dur):
    t, prev = 0.0, 0.0
    for a, b in shots + [[dur, dur]]:
        if a - prev >= LT_MIN_SHOT:
            return max(prev + (1.5 if prev else 2.0), 2.0)
        prev = b + XFADE
    return 2.0


def compose_filter(grade, stab, shots, dur, has_slides, lt_at):
    fades = ','.join(f"fade=t=in:st={a:.2f}:d={XFADE}:alpha=1:enable='between(t,{a:.2f},{a + XFADE:.2f})',"
                     f"fade=t=out:st={b:.2f}:d={XFADE}:alpha=1:enable='between(t,{b:.2f},{b + XFADE:.2f})'"
                     for a, b in shots)
    lt = f"[3:v]setpts=PTS+{lt_at:.2f}/TB[lt];" if True else ''
    if shots and has_slides:
        en = '+'.join(f'between(t,{a:.2f},{b + XFADE:.2f})' for a, b in shots)
        v = (f"[0:v]{grade},split[c1][c2];[c1]{stab}[cam];[c2]scale=460:-2[pip];"
             "[1:v]crop=iw:ih*0.845:0:0,scale=iw*0.79:-2,pad=1920:1080:40:40:black[sl];"
             f"[sl][pip]overlay=W-w-32:H-h-32,format=yuva420p,{fades}[comp];"
             f"[cam][comp]overlay=enable='{en}',format=yuv420p[base];")
    else:
        v = f"[0:v]{grade},{stab},format=yuv420p[base];"
    return (v + lt + f"[base][lt]overlay=eof_action=pass:format=auto,fade=t=in:st=0:d=1,"
            f"fade=t=out:st={dur - 1:.2f}:d=1[v];"
            f"[2:a]afade=t=in:st=0:d=0.3,afade=t=out:st={dur - 1:.2f}:d=1[a]")


def render_talk(path, i, task, lo, hi):
    job = load(path)
    talk = job['talks'][i]
    src = job['sources']
    a, b = talk['in'], talk['out']
    dur = round(b - a, 2)
    w = Path(job['dir']) / 'work' / f"{i}-{talk['kind'].lower()}"
    w.mkdir(parents=True, exist_ok=True)
    kind = talk['kind'].lower()
    span = hi - lo

    def at(x, label):
        task.step(f"{talk['kind']}: {label}", lo + span * x)

    at(0.00, 'cleaning up the audio')
    sh(['node', HERE / 'audio.js', src['mic'], w / 'audio.wav', '--start', a, '--duration', dur])
    at(0.06, 'measuring color')
    grade = json.loads(sh([PY, HERE / 'grade.py', src['cam'], a, dur]))['filter']
    at(0.10, 'finding slides')
    shots = slide_shots(job, talk)
    (w / 'shots.json').write_text(json.dumps(shots))
    at(0.14, 'steadying the camera')
    sh([PY, HERE / 'stabilize.py', src['cam'], a, dur, w / 'stab', w / 'shots.json'])
    stab = (w / 'stab.filter').read_text().strip()
    at(0.30, 'making the lower third')
    sh([PY, HERE / 'lower_third.py', 'clip', '--speaker', talk['speaker'] or '', '-o', w / 'lt.mov'])
    lt_at = lower_third_at(shots, dur)
    fc = compose_filter(grade, stab, shots, dur, bool(src.get('slides')), lt_at)
    (w / 'compose.fc').write_text(fc)
    name = f"{job['date']} {talk['kind']} - {safe(talk['speaker'])} - {safe(talk['title'])}"
    out = Path(job['dir']) / f"{name}.mp4"
    tmp = w / 'render.mp4'
    slides_in = ['-hwaccel', 'videotoolbox', '-ss', a, '-t', dur, '-i', src['slides']] if src.get('slides') else \
        ['-f', 'lavfi', '-i', 'color=black:s=16x16']
    ffmpeg_progress(['ffmpeg', '-v', 'error', '-y', '-hwaccel', 'videotoolbox', '-ss', a, '-t', dur, '-i', src['cam'],
                     *slides_in, '-i', w / 'audio.wav', '-i', w / 'lt.mov',
                     '-filter_complex_script', w / 'compose.fc', '-map', '[v]', '-map', '[a]', '-t', dur,
                     '-c:v', 'h264_videotoolbox', '-b:v', '10M', '-profile:v', 'high', '-c:a', 'aac', '-b:a', '192k',
                     '-movflags', '+faststart', tmp], dur,
                    lambda f: at(0.32 + 0.5 * f, 'rendering the video'))
    os.replace(tmp, out)
    at(0.83, 'transcribing')
    to16k(w / 'audio.wav', w / 'audio16k.wav')
    transcribe(task, w / 'audio16k.wav', Path(job['dir']) / name, lo + span * 0.83, lo + span * 0.95)
    at(0.96, 'writing the Resolve timeline')
    rd = Path(job['dir']) / 'resolve'
    rd.mkdir(exist_ok=True)
    spec = {'name': name, 'fps': 30, 'start': a, 'duration': dur, 'cam': src['cam'], 'slides': src.get('slides'),
            'audio': str(w / 'audio.wav'), 'raw_mic': src['mic'], 'shots': shots,
            'markers': [{'t': 0, 'label': f"In: {talk['detected'].get('note', '')}"[:120]}, {'t': dur, 'label': 'Out'}]}
    (w / 'spec.json').write_text(json.dumps(spec))
    sh(['node', HERE / 'fcpxml.js', w / 'spec.json', rd / f"{name}.fcpxml"])
    make_card(path, i)
    keep_frame(load(path), i, name)
    snap = {k: talk.get(k) for k in EDIT_FIELDS}

    def f(j):
        t = j['talks'][i]
        t['output'] = rel(job, out)
        t['transcript'] = rel(job, Path(job['dir']) / f"{name}.vtt")
        t['fcpxml'] = rel(job, rd / f"{name}.fcpxml")
        t['rendered_with'] = snap
    update(path, f)


def cmd_render(path, which):
    job = load(path)
    todo = which or [i for i, t in enumerate(job['talks']) if needs_render(t)] or list(range(len(job['talks'])))
    with Task(path, 'render') as task:
        update(path, lambda j: j.update(stage='rendering'))
        for n, i in enumerate(todo):
            update(path, lambda j: j['task'].update(talk=i))
            render_talk(path, i, task, n / len(todo), (n + 1) / len(todo))
        update(path, lambda j: j.update(stage='rendered'))


# ---------- set / cancel / status ----------

def parse_value(v):
    try:
        return json.loads(v)
    except ValueError:
        return v


def cmd_set(path, pairs):
    cards = set()

    def f(job):
        for pair in pairs:
            key, _, raw = pair.partition('=')
            parts = key.split('.')
            obj = job
            for p in parts[:-1]:
                obj = obj[int(p)] if isinstance(obj, list) else obj[p]
            last = parts[-1]
            val = raw if last in ('title', 'speaker', 'series', 'scripture', 'short_title') else parse_value(raw)
            if last in ('in', 'out') and isinstance(val, (int, float)):
                val = round(float(val), 2)
            if last in ('title', 'speaker', 'series', 'scripture', 'short_title') and val == '':
                val = None
            if isinstance(obj, list):
                obj[int(last)] = val
            else:
                obj[last] = val
            if parts[0] == 'talks' and last in ('title', 'speaker', 'thumb', 'short_title', 'nudge'):
                cards.add(int(parts[1]))
    update(path, f)
    return cards


def cmd_cancel(path):
    job = load(path)
    t = job.get('task')
    if t and pid_alive(t.get('pid')):
        with contextlib.suppress(OSError):
            os.killpg(os.getpgid(t['pid']), signal.SIGTERM)
        time.sleep(1)

    def f(j):
        j['task'] = None
        if j.get('stage') == 'analyzing':
            j['stage'] = 'review' if j.get('talks') else 'new'
        elif j.get('stage') == 'rendering':
            j['stage'] = 'review'
    update(path, f)


def fmt(s):
    s = float(s)
    return f"{int(s // 3600)}:{int(s % 3600 // 60):02d}:{s % 60:04.1f}"


def cmd_status(path):
    job = load(path)
    print(f"{job['date']}  stage: {job['stage']}" + (f"  error: {job['error']}" if job.get('error') else ''))
    if job.get('task'):
        t = job['task']
        print(f"  running: {t['name']} — {t['step']} ({'' if t['fraction'] is None else f'{100 * t['fraction']:.0f}%'})")
    for i, t in enumerate(job['talks']):
        print(f"  [{i}] {t['kind']}: {t['title']} — {t['speaker']}  {fmt(t['in'])}–{fmt(t['out'])} "
              f"({(t['out'] - t['in']) / 60:.1f} min)  thumbs {len(t['thumbs'])}"
              f"{'  needs render' if needs_render(t) else '  rendered'}")


def main(argv):
    if len(argv) < 2 or argv[1] in ('-h', '--help'):
        print(__doc__)
        return
    cmd = argv[1]
    if cmd == 'new':
        date = None
        args = argv[2:]
        if '--date' in args:
            k = args.index('--date')
            date = args[k + 1]
            args = args[:k] + args[k + 2:]
        return cmd_new(args, date)
    path = job_path(argv[2])
    if cmd == 'analyze':
        cmd_analyze(path)
    elif cmd == 'set':
        for i in cmd_set(path, argv[3:]):
            make_card(path, i)
    elif cmd == 'thumbs':
        cmd_thumbs(path, int(argv[3]))
    elif cmd == 'card':
        make_card(path, int(argv[3]))
    elif cmd == 'render':
        cmd_render(path, [int(x) for x in argv[3:]])
    elif cmd == 'cancel':
        cmd_cancel(path)
    elif cmd == 'status':
        cmd_status(path)
    else:
        sys.exit(f"unknown command {cmd}")


if __name__ == '__main__':
    main(sys.argv)
