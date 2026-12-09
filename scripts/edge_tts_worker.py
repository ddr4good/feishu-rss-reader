"""Receive one synthesis job as JSON on stdin and write MP3 plus WebVTT.

This script is intentionally small and has no project-specific imports so it can
run in an isolated Python environment on a developer machine or GitHub Actions.
"""

import asyncio
import json
import re
import sys
from pathlib import Path

import edge_tts
from mutagen.mp3 import MP3


def srt_to_vtt(value):
    timestamps = re.sub(
        r"(\d{2}:\d{2}:\d{2}),(\d{3})",
        r"\1.\2",
        value.replace("\r\n", "\n"),
    )
    return "WEBVTT\n\n" + timestamps.strip() + "\n"


def format_vtt_timestamp(seconds):
    milliseconds = max(0, round(seconds * 1000))
    hours, milliseconds = divmod(milliseconds, 3600000)
    minutes, milliseconds = divmod(milliseconds, 60000)
    secs, milliseconds = divmod(milliseconds, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}.{milliseconds:03d}"


async def synthesize(payload):
    text = str(payload.get("text") or "").strip()
    voice = str(payload.get("voice") or "zh-CN-XiaoxiaoNeural")
    rate = str(payload.get("rate") or "+0%")
    media_path = Path(str(payload.get("mediaPath") or "")).resolve()
    subtitles_path = Path(str(payload.get("subtitlesPath") or "")).resolve()
    if not text or len(text) > 5000:
        raise ValueError("text must contain 1 to 5000 characters")
    if not media_path.name or not subtitles_path.name:
        raise ValueError("mediaPath and subtitlesPath are required")

    media_path.parent.mkdir(parents=True, exist_ok=True)
    subtitles_path.parent.mkdir(parents=True, exist_ok=True)
    communicate = edge_tts.Communicate(text=text, voice=voice, rate=rate)
    subtitles = edge_tts.SubMaker()
    audio_bytes = 0
    with media_path.open("wb") as media:
        async for chunk in communicate.stream():
            if chunk["type"] == "audio":
                media.write(chunk["data"])
                audio_bytes += len(chunk["data"])
            elif chunk["type"] in ("WordBoundary", "SentenceBoundary"):
                subtitles.feed(chunk)
    if audio_bytes == 0:
        raise RuntimeError("Edge TTS returned no audio")

    duration = float(MP3(str(media_path)).info.length)
    if duration <= 0:
        raise RuntimeError("generated MP3 has no measurable duration")
    if subtitles.cues:
        vtt = srt_to_vtt(subtitles.get_srt())
    else:
        vtt = f"WEBVTT\n\n00:00:00.000 --> {format_vtt_timestamp(duration)}\n{text}\n"
    subtitles_path.write_text(vtt, encoding="utf-8")
    return {"duration": duration, "audioBytes": audio_bytes}


def main():
    media_path = None
    subtitles_path = None
    try:
        payload = json.load(sys.stdin)
        media_path = payload.get("mediaPath")
        subtitles_path = payload.get("subtitlesPath")
        result = asyncio.run(synthesize(payload))
        json.dump(result, sys.stdout, ensure_ascii=False)
        sys.stdout.write("\n")
    except Exception as error:
        for value in (media_path, subtitles_path):
            if value:
                try:
                    Path(str(value)).unlink(missing_ok=True)
                except OSError:
                    pass
        print(f"{type(error).__name__}: {error}", file=sys.stderr)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
