"""A tiny local y/n page for teaching the thumbnail picker.

Shows candidate frames one at a time; 1 = no-go, 2 = decent, 3 = good. Each answer is
appended to sermon/thumbnail-labels.jsonl, which thumbnail.py's cutoffs are checked against.
Frames come from `thumbnail.py pick` scans; the ones the rules would pick come first.

Usage:
  python3 sermon/thumbnail-trainer.py [--mix N] NAME CUT.mp4 SCAN.json [NAME CUT.mp4 SCAN.json ...]
  --mix N also shows up to N frames per video that the no-go rules reject, unmarked and
  shuffled in, so the ratings test the rules themselves.
Then open http://localhost:8790. Keys: 1 no-go, 2 decent, 3 good, S skip, Z undo.
"""
import json
import random
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, str(__import__('pathlib').Path(__file__).parent))
from thumbnail import LABELS, load_labels, rejected, score_talk  # noqa: E402

PORT = 8790


def build_queue(sources, mix=0):
    labels = load_labels()
    seen = {(l['source'], round(l['t'])) for l in labels}
    queue = []
    for name, video, scan in sources:
        rows = json.load(open(scan))
        score_talk(rows)
        fresh = [r for r in rows if (name, round(r['t'])) not in seen]
        no = [r for r in fresh if rejected(r)]
        random.Random(name).shuffle(no)
        for r in [r for r in fresh if not rejected(r)] + no[:mix]:
            queue.append(dict(row=r, source=name, video=video))
    if mix:
        random.Random(0).shuffle(queue)
    else:
        queue.sort(key=lambda q: -q['row']['score'])  # the frames it would pick come first
    return queue


PAGE = """<!doctype html><meta charset=utf-8><title>Thumbnail trainer</title>
<style>
body{margin:0;background:#111;color:#eee;font:15px/1.4 system-ui;display:flex;flex-direction:column;align-items:center;gap:16px;padding:24px}
img{width:min(96vw,1280px);aspect-ratio:16/9;background:#000;border-radius:6px}
.row{display:flex;gap:12px}
button{font:600 18px system-ui;padding:14px 36px;border:0;border-radius:6px;cursor:pointer}
.yes{background:#eee;color:#111}.no{background:#333;color:#eee}.mid{background:#777;color:#111}.sm{font-size:14px;padding:10px 18px;background:#222;color:#aaa}
#meta{color:#999}
</style>
<div id=meta>loading</div><img id=frame alt="">
<div class=row><button class=no onclick="send('bad')">1 &nbsp;no-go</button><button class=mid onclick="send('ok')">2 &nbsp;decent</button><button class=yes onclick="send('good')">3 &nbsp;good</button></div>
<div class=row><button class=sm onclick="send('skip')">S skip</button><button class=sm onclick="undo()">Z undo</button></div>
<script>
let cur=null,done=0;
async function next(){const r=await (await fetch('/next')).json();cur=r;
 if(!r.i&&r.i!==0){meta.textContent=`All done: ${done} labeled this session.`;frame.removeAttribute('src');return}
 frame.src='/frame?i='+r.i;meta.textContent=`${r.source} · ${r.time} · ${r.left} left · ${done} labeled`;
 if(r.next!=null)new Image().src='/frame?i='+r.next}
async function send(v){if(!cur||cur.i==null)return;await fetch(`/answer?i=${cur.i}&v=${v}`);if(v!='skip')done++;next()}
async function undo(){const r=await (await fetch('/undo')).json();if(r.ok&&done)done--;next()}
onkeydown=e=>{const k=e.key.toLowerCase();if(k=='3')send('good');if(k=='1')send('bad');if(k=='2')send('ok');if(k=='s')send('skip');if(k=='z')undo()}
next()
</script>"""


class App(BaseHTTPRequestHandler):
    queue, pos, history = [], 0, []

    def reply(self, body, kind='application/json'):
        data = body if isinstance(body, bytes) else body.encode()
        self.send_response(200)
        self.send_header('Content-Type', kind)
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        cls = type(self)
        if url.path == '/':
            return self.reply(PAGE, 'text/html')
        if url.path == '/next':
            if cls.pos >= len(cls.queue):
                return self.reply('{}')
            item = cls.queue[cls.pos]
            m, s = divmod(int(item['row']['t']), 60)
            return self.reply(json.dumps(dict(
                i=cls.pos, source=item['source'], time=f'{m}:{s:02d}',
                left=len(cls.queue) - cls.pos, next=cls.pos + 1 if cls.pos + 1 < len(cls.queue) else None)))
        if url.path == '/frame':
            item = cls.queue[int(q['i'])]
            jpg = subprocess.run(
                ['ffmpeg', '-v', 'error', '-ss', f"{item['row']['t']:.3f}", '-i', item['video'],
                 '-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '3', '-f', 'mjpeg', '-'],
                capture_output=True).stdout
            return self.reply(jpg, 'image/jpeg')
        if url.path == '/answer':
            i, verdict = int(q['i']), q['v']
            if i != cls.pos:
                return self.reply('{"ok":false}')
            if verdict in ('good', 'ok', 'bad'):
                item = cls.queue[i]
                row = {k: v for k, v in item['row'].items() if k not in ('rejected', 'liked', 'score')}
                row.update(source=item['source'], label=verdict)
                with LABELS.open('a') as f:
                    f.write(json.dumps(row) + '\n')
            cls.history.append(verdict)
            cls.pos += 1
            return self.reply('{"ok":true}')
        if url.path == '/undo':
            if not cls.history:
                return self.reply('{"ok":false}')
            if cls.history.pop() in ('good', 'ok', 'bad'):
                lines = LABELS.read_text().splitlines(keepends=True)
                LABELS.write_text(''.join(lines[:-1]))
            cls.pos -= 1
            return self.reply('{"ok":true}')
        self.send_error(404)

    def log_message(self, *args):
        pass


if __name__ == '__main__':
    args, mix = sys.argv[1:], 0
    if args[0] == '--mix':
        mix, args = int(args[1]), args[2:]
    sources = [tuple(args[i:i + 3]) for i in range(0, len(args), 3)]
    App.queue = build_queue(sources, mix)
    print(f'{len(App.queue)} frames to rate at http://localhost:{PORT}', flush=True)
    ThreadingHTTPServer(('127.0.0.1', PORT), App).serve_forever()
