"""브라우저(Chrome 확장 프로그램)가 추출한 자막·화면 프레임을 TranscriptResult 로 정리한다.

서버에서 yt-dlp 나 OpenCV 를 쓰지 않고, 전달받은 JPEG 프레임만 VisionReader(Claude Haiku Vision)로 읽어 OCR 구간을 만든다.
"""

from collections.abc import Callable

from app.errors import AnalysisError
from app.media import format_duration, parse_time
from app.media.ocr import VisionReader, dedupe
from app.schemas.analysis import Segment
from app.schemas.transcript import TranscriptResult
from app.schemas.video import ClientExtraction
from app.timing import measure

CAPTION_KIND_LABEL = {
    "manual": "수동 자막",
    "auto": "자동 자막",
    "none": "자막",
}


def build_client_transcript(
    extracted: ClientExtraction,
    vision: VisionReader,
    on_progress: Callable[[str], None] = lambda _: None,
    *,
    verified_title: str | None = None,
) -> TranscriptResult:
    """클라이언트 추출 데이터에서 자막을 정리하고, 캡처된 화면 프레임은 OCR 로 읽어 합친다."""
    title = (verified_title or "").strip() or extracted.title.strip()
    duration = extracted.duration
    warnings = list(extracted.warnings)

    if title and duration > 0:
        on_progress(f"‘{title}’ 영상({format_duration(duration)})의 브라우저 추출 데이터를 받았습니다.")
    elif title:
        on_progress(f"‘{title}’ 영상의 브라우저 추출 데이터를 받았습니다.")
    else:
        on_progress("브라우저에서 추출한 영상 데이터를 받았습니다.")

    captions = list(extracted.captions)
    if captions:
        label = CAPTION_KIND_LABEL.get(extracted.caption_kind, "자막")
        on_progress(f"브라우저에서 {label} {len(captions)}구간을 가져왔습니다.")
    else:
        on_progress("브라우저에서 가져온 한국어 자막이 없어 화면 글자로 분석합니다.")

    ocr_segments: list[Segment] = []
    if extracted.frames:
        on_progress(f"캡처된 화면 {len(extracted.frames)}장에서 글자를 읽는 중입니다.")
        try:
            with measure("ocr"):
                images = [frame.jpeg_bytes() for frame in extracted.frames]
                texts = vision.read_frames(images)
            ocr_segments = dedupe(
                [(float(parse_time(frame.time)), text) for frame, text in zip(extracted.frames, texts, strict=True)]
            )
            on_progress(
                f"화면에서 글자 {len(ocr_segments)}구간을 읽었습니다."
                if ocr_segments
                else "화면에서 읽을 글자를 찾지 못했습니다."
            )
        except Exception as e:
            warning = f"화면 글자 인식에 실패했습니다: {e}"
            warnings.append(warning)
            on_progress(warning)

    segments = captions + ocr_segments
    if not segments:
        raise AnalysisError("영상에서 텍스트를 추출하지 못했습니다. " + " ".join(warnings))
    return TranscriptResult(title=title, duration=duration, segments=segments, warnings=warnings)
