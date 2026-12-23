# job.json — the one file the app and the CLI share

Each Sunday gets a folder `~/CTK Sermons/<YYYY-MM-DD>/` with `job.json` in it. The raw files stay
where they were dropped; the job only points at them. Everything the app shows comes from job.json,
and every change goes through the CLI, so the app, a terminal, and Claude can all drive the same job.

CLI (run from the repo root; `PY=.venv/bin/python`):

    $PY sermon/run.py new FOLDER_OR_FILES...      # create the job, print its job.json path
    $PY sermon/run.py analyze JOB                 # guide, transcript, find talks, proxy, thumbnails
    $PY sermon/run.py set JOB talks.1.title="..." talks.1.in=3899.3 talks.0.thumb=2 ...
    $PY sermon/run.py thumbs JOB TALK             # re-pick thumbnail options after in/out change
    $PY sermon/run.py card JOB TALK               # re-render the card preview after an edit
    $PY sermon/run.py render JOB [TALK...]        # full render of the talks (default: all)
    $PY sermon/run.py cancel JOB                  # stop the running task
    $PY sermon/run.py status JOB                  # human summary

JOB is the job.json path or its folder. Long commands (analyze, thumbs, render) run one at a time per
job; they update `task` in job.json as they go and leave it null when done.

## Schema (version 1)

```json
{
  "version": 1,
  "date": "2026-12-20",
  "dir": "/Users/joshfeland/CTK Sermons/2026-12-20",
  "sources": {
    "cam":    "/…/Untitled CAM 1 02.mp4",     // pulpit close-up
    "slides": "/…/Untitled CAM 2 02.mp4",     // slide capture (may be null)
    "mic":    "/…/Untitled MIC 1 02.wav",     // pulpit mic
    "program":"/…/Untitled 02.mp4"            // program feed (may be null)
  },
  "proxy": "proxy.mp4",            // small cam+mic copy for scrubbing; paths are relative to dir unless absolute
  "stage": "new | analyzing | review | rendering | rendered | error",
  "task": null | {
    "name": "analyze | thumbs | render",
    "talk": null | 0,
    "step": "Transcribing the service",   // short human label for the current step
    "fraction": 0.42,                       // 0-1 for the current task overall, or null if unknown
    "pid": 12345,
    "started": "2026-12-22T23:40:00"
  },
  "error": null | "message of the last failure",
  "speakers": [ {"name": "Andy Naselli", "title": "Lead Pastor"}, {"name": "Cole Johnson", "title": null} ],
  "talks": [
    {
      "kind": "Exhortation",               // or "Sermon"
      "title": "Do Not Let Anyone Deceive You",
      "speaker": "Cole Johnson",
      "series": null,                       // e.g. "Genesis"
      "scripture": null,                    // e.g. "Genesis 3:15"
      "in": 2079.4,                         // seconds into the source files
      "out": 2347.5,
      "detected": {"in": 2079.4, "out": 2347.5, "note": "first word … / last word …"},
      "thumbs": [ {"t": 123.0, "path": "thumbs/0-1.jpg"} ],   // up to 6, best first; t = seconds into the talk
      "thumb": 0,                           // index into thumbs, or null
      "card_stripped": "cards/0-170000-stripped.jpg",  // same photo, exposure fix only (no text or tag); written with card
      "card_web": "cards/0-170000-web.webp",       // the card at 960px WebP (~20 KB) for the website; YouTube gets the 1280px card
      "card": "cards/0.jpg",                // branded thumbnail preview for the chosen frame
      "nudge": null | [0.05, -0.02, 1.1],   // card framing: dx, dy as shares of the card size (+dx right,
                                            // +dy down), zoom about the centre (1.0 none, 0.8–1.6);
                                            // uncovered edges get a soft blurred fill. null = automatic
      "short_title": null | "…",            // wording on the card in place of the automatic shortening
      "output": "2026-12-20 Exhortation - Cole Johnson - Do Not Let Anyone Deceive You.mp4" | null,
      "transcript": "….vtt" | null,
      "fcpxml": "….fcpxml" | null,
      "rendered_with": {…} | null,          // the in/out/title/speaker the output was rendered with
      "transistor": null | {"id": "…", "status": "draft | published", "url": "…"}
    }
  ]
}
```

A talk needs re-rendering when its `in`, `out`, `title`, `speaker`, `series` or `thumb` differ from
`rendered_with`. `set` re-renders the card by itself when a card field changes (title, speaker,
thumb, short_title, nudge); `nudge` and `short_title` affect only the card, not the video. Transistor drafting and publishing are done by Claude for now (no API key on this Mac):
the app's last step is "Ready for Transistor", and Claude writes `transistor` back when it's done.
