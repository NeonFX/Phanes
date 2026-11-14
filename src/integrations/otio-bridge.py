"""Optional OTIO adapter using the official API. No third-party code is vendored.

Install opentimelineio in an explicitly configured optional Python environment.
Unsupported visual/audio effects stay in Creative Studio metadata and are listed
as warnings; the canonical project package is the lossless editable interchange.
"""
import importlib.util
import json
import pathlib
import sys

if sys.argv[1] == "status":
    available = importlib.util.find_spec("opentimelineio") is not None
    print(json.dumps({"available": available, "module": "opentimelineio"}))
    raise SystemExit(0)

import opentimelineio as otio

request = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
timeline = request["timeline"]
fps = float(timeline["settings"]["fps"])
rational = lambda seconds: otio.opentime.RationalTime(round(float(seconds) * fps), fps)
time_range = lambda start, duration: otio.opentime.TimeRange(rational(start), rational(duration))
out = otio.schema.Timeline(name=request["name"])
out.metadata["creative_studio"] = {"revision": timeline["revision"], "schema": "canonical-timeline", "warnings": request["warnings"]}
for source_track in sorted(timeline["tracks"], key=lambda t: t.get("index", 0), reverse=True):
    track = otio.schema.Track(name=source_track["name"], kind=otio.schema.TrackKind.Audio if source_track["type"] == "audio" else otio.schema.TrackKind.Video)
    track.metadata["creative_studio"] = source_track
    clips = sorted([c for c in timeline["clips"] if c["trackId"] == source_track["id"]], key=lambda c: c["start"])
    # OTIO tracks are sequential. Preserve overlapping canonical clips as
    # independent lanes instead of silently moving/trimming them.
    lanes = [(track, 0.0)]
    for source in clips:
        lane_index = next((i for i, (_, cursor) in enumerate(lanes) if cursor <= source["start"] + 0.0001), None)
        if lane_index is None:
            extra = otio.schema.Track(name=f'{source_track["name"]} · overlap {len(lanes)}', kind=track.kind)
            lanes.append((extra, 0.0))
            lane_index = len(lanes) - 1
        lane, cursor = lanes[lane_index]
        if source["start"] > cursor:
            lane.append(otio.schema.Gap(source_range=time_range(0, source["start"] - cursor)))
        media_name = source.get("mediaName")
        file = request["mediaPaths"].get(media_name)
        reference = otio.schema.ExternalReference(target_url=pathlib.Path(file).as_uri()) if file else otio.schema.MissingReference()
        # OTIO Item.duration is source_range.duration; effects do not change it.
        # Keep the output extent here and store the time mapping in the effect.
        clip = otio.schema.Clip(name=source.get("label", source["id"]), media_reference=reference, source_range=time_range(source.get("inPoint", 0), source["duration"]))
        clip.metadata["creative_studio"] = source
        if source.get("speed", 1) != 1:
            clip.effects.append(otio.schema.LinearTimeWarp(time_scalar=source["speed"]))
        lane.append(clip)
        lanes[lane_index] = (lane, source["start"] + source["duration"])
    for lane, _ in lanes:
        out.tracks.append(lane)
otio.adapters.write_to_file(out, request["outputPath"], adapter_name="otio_json")
loaded = otio.adapters.read_from_file(request["outputPath"])
print(json.dumps({"ok": True, "tracks": len(loaded.tracks), "duration": loaded.duration().to_seconds(), "outputPath": request["outputPath"], "warnings": request["warnings"]}))
