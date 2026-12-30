"""영상 분석 API(/videos)의 요청·응답 스키마. 추출부터 판별, 대주제 정리까지 한 작업으로 처리한다."""

import base64
import binascii
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.media import youtube_video_id
from app.schemas.analysis import TIME_PATTERN, AnalysisResult, JobStatus, Segment
from app.schemas.reference import Verdict
from app.schemas.transcript import TranscriptResult, check_youtube_url

VideoSource = Literal["caption", "stt", "ocr"]
CaptionKind = Literal["manual", "auto", "none"]

MAX_CLIENT_CAPTIONS = 2000
MAX_CLIENT_FRAMES = 40
MAX_CLIENT_FRAME_BYTES = 400_000


class CapturedFrame(BaseModel):
    """브라우저에서 <canvas>로 캡처한 영상 화면 한 장(JPEG base64)."""

    model_config = ConfigDict(extra="forbid")

    time: str = Field(pattern=TIME_PATTERN)
    image_base64: str = Field(min_length=1, max_length=600_000)

    @field_validator("image_base64")
    @classmethod
    def _valid_jpeg_base64(cls, value: str) -> str:
        try:
            raw = base64.b64decode(value, validate=True)
        except (binascii.Error, ValueError) as e:
            raise ValueError("화면 프레임의 base64 형식이 올바르지 않습니다.") from e
        if len(raw) > MAX_CLIENT_FRAME_BYTES:
            raise ValueError(f"화면 프레임 크기가 한도({MAX_CLIENT_FRAME_BYTES}바이트)를 넘었습니다.")
        if not raw.startswith(b"\xff\xd8"):
            raise ValueError("화면 프레임은 JPEG 이미지여야 합니다.")
        return value

    def jpeg_bytes(self) -> bytes:
        return base64.b64decode(self.image_base64)


class ClientExtraction(BaseModel):
    """Chrome 확장 프로그램이 브라우저에서 추출한 영상 자막과 화면 프레임."""

    model_config = ConfigDict(extra="forbid")

    title: str = Field(default="", max_length=500)
    duration: int = Field(default=0, ge=0, le=86400)
    caption_kind: CaptionKind = "none"
    captions: list[Segment] = Field(default_factory=list, max_length=MAX_CLIENT_CAPTIONS)
    frames: list[CapturedFrame] = Field(default_factory=list, max_length=MAX_CLIENT_FRAMES)
    warnings: list[str] = Field(default_factory=list, max_length=20)

    @field_validator("captions")
    @classmethod
    def _captions_only(cls, value: list[Segment]) -> list[Segment]:
        for segment in value:
            if segment.source != "caption":
                raise ValueError("extracted.captions 의 출처는 caption 이어야 합니다.")
        return value

    @model_validator(mode="after")
    def _has_input(self) -> "ClientExtraction":
        if not self.captions and not self.frames:
            raise ValueError("추출된 자막이나 화면 프레임이 하나 이상 필요합니다.")
        return self


class VideoRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str = Field(max_length=500)
    # 생략하면 자동 출처(브라우저 추출 또는 서버 자동 선택)를 쓴다. 기존 호출자가 출처를 지정할 수도 있다.
    sources: list[VideoSource] | None = Field(default=None, min_length=1)
    # 저장된 분석이 있어도 추출부터 다시 한다.
    force: bool = False
    # Chrome 확장 프로그램이 브라우저에서 추출한 자막·화면 데이터. 있으면 서버에서 yt-dlp를 쓰지 않는다.
    extracted: ClientExtraction | None = None

    @field_validator("url")
    @classmethod
    def _youtube_video(cls, value: str) -> str:
        check_youtube_url(value)
        if youtube_video_id(value) is None:
            raise ValueError("유튜브 영상 주소에서 영상을 찾지 못했습니다.")
        return value

    @field_validator("sources")
    @classmethod
    def _normalize(cls, value: list[str] | None) -> list[str] | None:
        """같은 조합이 같은 저장 결과를 가리키도록 중복을 없애고 정렬한다."""
        return sorted(set(value)) if value is not None else None


class VideoPreview(BaseModel):
    """분석 전에 입력한 주소가 맞는 영상인지 보여 주는 정보."""

    video_id: str
    title: str | None = None  # 퍼가기가 막힌 영상은 제목을 알 수 없다
    author: str | None = None
    thumbnail_url: str
    embeddable: bool  # false 면 화면에서 재생하지 못하고 썸네일만 보여 준다


class VideoTopic(BaseModel):
    title: str  # 대주제 한 줄
    summary: str
    keywords: list[str]


class RelatedVideo(BaseModel):
    """대주제가 비슷한 이전 영상 분석."""

    id: str
    url: str
    title: str  # 영상 제목
    topic: str  # 대주제 한 줄
    verdict: Verdict
    score: int
    similarity: float  # 대주제 임베딩의 코사인 유사도
    created_at: datetime


class VideoStatus(BaseModel):
    id: str
    status: JobStatus
    progress: str | None = None


class VideoResponse(VideoStatus):
    """작업 형태의 응답. pending 으로 먼저 돌려주고 GET 으로 상태를 확인한다.
    저장된 분석을 돌려줄 때는 처음부터 done 이고 cached 가 true 다."""

    url: str
    sources: list[VideoSource]
    created_at: datetime
    log: list[str] = []  # 진행 과정. 추출과 판별에서 실제로 한 일을 한 줄씩 (화면 표시용)
    log_times: list[datetime] = []  # 값은 log의 끝에서부터 대응한다.
    cached: bool = False
    transcript: TranscriptResult | None = None  # 추출이 끝나면 판별 전이라도 채워진다
    result: AnalysisResult | None = None  # status 가 done 일 때만 채워진다
    topic: VideoTopic | None = None  # 대주제 정리에 실패하면 비어 있다
    related: list[RelatedVideo] = []  # 조회할 때마다 새로 찾는다
    error: str | None = None
