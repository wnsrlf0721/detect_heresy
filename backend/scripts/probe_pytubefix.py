"""Temporary Render probe for the two December 2 YouTube extraction failures."""

import logging
import socket
from importlib.metadata import version
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.error import HTTPError

import psycopg
from pytubefix import YouTube

from app.config import get_settings

MAX_BYTES = 24 * 1024 * 1024


def report_failure(video_id, stage, error):
    code = error.code if isinstance(error, HTTPError) else "-"
    print(f"pytubefix_probe video={video_id} stage={stage} outcome=failed error={type(error).__name__} http={code}")


def probe(video_id):
    try:
        video = YouTube(f"https://www.youtube.com/watch?v={video_id}")
        response = video.vid_info
        status = response.get("playabilityStatus", {}).get("status", "missing")
        print(f"pytubefix_probe video={video_id} stage=player_response outcome=received status={status}")
    except Exception as error:
        report_failure(video_id, "player_response", error)
        return

    try:
        streams = video.streams
        print(f"pytubefix_probe video={video_id} stage=metadata outcome=ok duration_s={video.length}")
    except Exception as error:
        report_failure(video_id, "metadata", error)
        return

    audio = streams.filter(only_audio=True, mime_type="audio/mp4").order_by("abr").first()
    video = streams.filter(
        only_video=True, mime_type="video/mp4",
        custom_filter_functions=[lambda stream: (stream.video_codec or "").startswith("avc1")],
    ).order_by("resolution").first()
    with TemporaryDirectory() as temp:
        for kind, stream in (("audio", audio), ("video", video)):
            try:
                if stream is None:
                    print(f"pytubefix_probe video={video_id} stage={kind} outcome=no_compatible_stream")
                    continue
                expected = stream.filesize
                if not 0 < expected <= MAX_BYTES:
                    print(f"pytubefix_probe video={video_id} stage={kind} outcome=size_limit expected_bytes={expected}")
                    continue
                path = stream.download(output_path=temp, filename=f"{kind}.mp4", timeout=8, max_retries=0)
                size = Path(path).stat().st_size if path else 0
                outcome = "ok" if size == expected else "incomplete"
                print(f"pytubefix_probe video={video_id} stage={kind} outcome={outcome} bytes={size}")
            except Exception as error:
                report_failure(video_id, kind, error)


def main():
    logging.getLogger("pytubefix").setLevel(logging.CRITICAL)
    socket.setdefaulttimeout(20)
    print(f"pytubefix_probe started version={version('pytubefix')}")
    with psycopg.connect(get_settings().database_url) as conn:
        videos = conn.execute(
            """SELECT video_id FROM analyses
               WHERE status = 'failed' AND video_id IS NOT NULL
                 AND error LIKE '%Failed to extract any player response%'
                 AND created_at BETWEEN '2026-12-02 14:58:45+00' AND '2026-12-02 15:01:30+00'
               GROUP BY video_id ORDER BY max(created_at) LIMIT 2"""
        ).fetchall()
    for (video_id,) in videos:
        probe(video_id)
    print(f"pytubefix_probe finished videos={len(videos)}")


if __name__ == "__main__":
    main()
