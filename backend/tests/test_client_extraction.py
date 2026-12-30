"""클라이언트(Chrome 확장 프로그램) 추출 기반 영상 분석 API와 OCR 조립을 검증한다."""

import base64

import pytest
from fastapi.testclient import TestClient

from app.api.deps import (
    get_analysis_version,
    get_engine,
    get_extraction_mode,
    get_preview_source,
    get_related_min_similarity,
    get_repository,
    get_topic_service,
    get_vision_reader,
)
from app.db.repository import InMemoryRepository
from app.errors import AnalysisError
from app.main import app
from app.media.preview import VideoNotFound
from app.rag.engine import AnalysisEngine
from app.rag.topic import TopicService
from app.schemas.llm import LLMAnalysis, LLMTopic
from app.schemas.video import VideoPreview
from tests.conftest import FakeAnalyzer, llm_finding

VIDEO_A = "https://youtu.be/AAAAAAAAAAA"
PASTOR = "예수님이 약속하신 보혜사는 오늘날 이 땅에 육체로 오신 약속의 목자입니다."
SAMPLE_JPEG = base64.b64encode(b"\xff\xd8\xff\xe0" + b"\x00" * 32 + b"\xff\xd9").decode()


class FakeVision:
    def __init__(self, texts=(), error: Exception | None = None):
        self.texts = list(texts)
        self.error = error
        self.calls: list[list[bytes]] = []

    def read_frames(self, images: list[bytes]) -> list[str]:
        self.calls.append(images)
        if self.error:
            raise self.error
        return self.texts[: len(images)]


class FakePreview:
    def __init__(self, title: str | None = "검증된 유튜브 제목", error: Exception | None = None):
        self.title = title
        self.error = error
        self.looked_up: list[str] = []

    def lookup(self, video_id: str) -> VideoPreview:
        self.looked_up.append(video_id)
        if self.error:
            raise self.error
        return VideoPreview(
            video_id=video_id,
            title=self.title,
            thumbnail_url=f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
            embeddable=self.title is not None,
        )


class FakeTopicWriter:
    def __init__(self):
        self.calls = 0

    def write(self, system: str, user: str) -> LLMTopic:
        self.calls += 1
        return LLMTopic(title="보혜사와 약속의 목자 강의", summary="요약", keywords=["보혜사"])


@pytest.fixture
def make_client(embedder, store):
    def _make(findings=(), vision_texts=(), vision_error=None, preview_title="검증된 유튜브 제목", preview_error=None):
        state = {"version": "v1"}
        vision = FakeVision(vision_texts, vision_error)
        preview = FakePreview(preview_title, preview_error)
        analyzer = FakeAnalyzer(LLMAnalysis(summary="요약", findings=list(findings)))
        writer = FakeTopicWriter()
        repository = InMemoryRepository()
        app.dependency_overrides[get_extraction_mode] = lambda: "client"
        app.dependency_overrides[get_vision_reader] = lambda: vision
        app.dependency_overrides[get_preview_source] = lambda: preview
        app.dependency_overrides[get_engine] = lambda: AnalysisEngine(embedder, store, analyzer)
        app.dependency_overrides[get_topic_service] = lambda: TopicService(writer, embedder)
        app.dependency_overrides[get_repository] = lambda: repository
        app.dependency_overrides[get_analysis_version] = lambda: state["version"]
        app.dependency_overrides[get_related_min_similarity] = lambda: 0.9
        client = TestClient(app)
        client.vision = vision
        client.preview = preview
        client.analyzer = analyzer
        client.state = state
        client.repository = repository
        client.writer = writer
        return client

    yield _make
    app.dependency_overrides.clear()


def test_uncached_url_only_request_requires_client_extraction(make_client):
    client = make_client()

    response = client.post("/videos", json={"url": VIDEO_A})

    assert response.status_code == 428
    assert "확장 프로그램" in response.json()["detail"]
    assert client.repository.analyses == {}


def test_client_extraction_with_captions_and_frames_analyzes_without_ytdlp(make_client):
    client = make_client(
        findings=[llm_finding(segment_index=0, quote="약속의 목자", score=85)],
        vision_texts=["칠판 도표: 배도·멸망·구원", "칠판 도표: 배도·멸망·구원"],
    )

    created = client.post(
        "/videos",
        json={
            "url": VIDEO_A,
            "extracted": {
                "title": "클라이언트 제목",
                "duration": 180,
                "caption_kind": "auto",
                "captions": [{"time": "00:10", "text": PASTOR, "source": "caption"}],
                "frames": [
                    {"time": "00:15", "image_base64": SAMPLE_JPEG},
                    {"time": "00:30", "image_base64": SAMPLE_JPEG},
                ],
                "warnings": [],
            },
        },
    )

    assert created.status_code == 202
    body = client.get(f"/videos/{created.json()['id']}").json()
    assert body["status"] == "done"
    # oEmbed 검증 제목이 있으면 클라이언트 제목보다 우선한다.
    assert body["transcript"]["title"] == "검증된 유튜브 제목"
    assert body["transcript"]["duration"] == 180
    assert body["sources"] == ["caption", "ocr"]
    # 같은 화면 글자 2장이 dedupe 로 1구간으로 합쳐진다.
    assert [(s["source"], s["time"], s["text"]) for s in body["transcript"]["segments"]] == [
        ("caption", "00:10", PASTOR),
        ("ocr", "00:15", "칠판 도표: 배도·멸망·구원"),
    ]
    assert len(client.vision.calls) == 1
    assert len(client.vision.calls[0]) == 2
    assert any("자동 자막 1구간" in line for line in body["log"])
    assert any("화면에서 글자 1구간을 읽었습니다." in line for line in body["log"])
    assert body["result"]["verdict"] == "danger"


def test_client_extraction_with_frames_only_supports_captionless_shorts(make_client):
    client = make_client(
        findings=[llm_finding(segment_index=0, quote="약속의 목자", score=80)],
        vision_texts=["구원받으려면 오늘날 약속의 목자를 만나야 합니다"],
    )

    created = client.post(
        "/videos",
        json={
            "url": VIDEO_A,
            "extracted": {
                "title": "쇼츠 카드뉴스",
                "duration": 45,
                "caption_kind": "none",
                "captions": [],
                "frames": [{"time": "00:05", "image_base64": SAMPLE_JPEG}],
                "warnings": ["이 영상에는 한국어 자막이 없습니다."],
            },
        },
    )

    assert created.status_code == 202
    body = client.get(f"/videos/{created.json()['id']}").json()
    assert body["status"] == "done"
    assert body["sources"] == ["ocr"]
    assert body["transcript"]["warnings"] == ["이 영상에는 한국어 자막이 없습니다."]
    assert body["result"]["score"] == 80


def test_url_only_request_returns_cached_result_and_reuses_transcript_on_version_change(make_client):
    client = make_client(vision_texts=["성경 구절"])
    first_created = client.post(
        "/videos",
        json={
            "url": VIDEO_A,
            "extracted": {
                "title": "강의",
                "duration": 120,
                "caption_kind": "manual",
                "captions": [{"time": "00:05", "text": PASTOR, "source": "caption"}],
                "frames": [],
                "warnings": [],
            },
        },
    )
    assert first_created.status_code == 202
    first_id = first_created.json()["id"]

    # 확장 프로그램이 없는 모바일/웹에서도 URL만으로 저장된 결과를 바로 조회할 수 있다.
    cached = client.post("/videos", json={"url": "https://www.youtube.com/watch?v=AAAAAAAAAAA&t=20s"})
    assert cached.status_code == 200
    assert cached.json()["id"] == first_id
    assert cached.json()["cached"] is True

    # 판별 버전이 바뀌어도 저장된 추출 결과를 재사용해 URL만으로 재판별한다.
    client.state["version"] = "v2"
    reanalyzed = client.post("/videos", json={"url": VIDEO_A})
    assert reanalyzed.status_code == 202
    assert reanalyzed.json()["id"] != first_id
    reanalyzed_body = client.get(f"/videos/{reanalyzed.json()['id']}").json()
    assert reanalyzed_body["status"] == "done"
    assert len(client.repository.transcripts) == 1

    # force=True 이면서 extracted 가 없으면 client 모드에서는 428 을 돌려준다.
    forced_without_extracted = client.post("/videos", json={"url": VIDEO_A, "force": True})
    assert forced_without_extracted.status_code == 428


def test_client_extraction_keeps_captions_when_ocr_fails(make_client):
    client = make_client(vision_error=AnalysisError("비전 API 일시 오류"))

    created = client.post(
        "/videos",
        json={
            "url": VIDEO_A,
            "extracted": {
                "title": "강의",
                "duration": 90,
                "caption_kind": "manual",
                "captions": [{"time": "00:01", "text": PASTOR, "source": "caption"}],
                "frames": [{"time": "00:10", "image_base64": SAMPLE_JPEG}],
                "warnings": [],
            },
        },
    )

    assert created.status_code == 202
    body = client.get(f"/videos/{created.json()['id']}").json()
    assert body["status"] == "done"
    assert [s["source"] for s in body["transcript"]["segments"]] == ["caption"]
    assert any("화면 글자 인식에 실패했습니다" in w for w in body["transcript"]["warnings"])


def test_client_extraction_rejects_missing_or_private_video(make_client):
    client = make_client(preview_error=VideoNotFound())

    response = client.post(
        "/videos",
        json={
            "url": VIDEO_A,
            "extracted": {
                "title": "없는 영상",
                "duration": 30,
                "caption_kind": "manual",
                "captions": [{"time": "00:01", "text": PASTOR, "source": "caption"}],
                "frames": [],
                "warnings": [],
            },
        },
    )

    assert response.status_code == 404


def test_client_extraction_falls_back_to_client_title_when_unembeddable(make_client):
    client = make_client(preview_title=None)

    created = client.post(
        "/videos",
        json={
            "url": VIDEO_A,
            "extracted": {
                "title": "퍼가기 금지 설교 제목",
                "duration": 60,
                "caption_kind": "manual",
                "captions": [{"time": "00:01", "text": PASTOR, "source": "caption"}],
                "frames": [],
                "warnings": [],
            },
        },
    )

    assert created.status_code == 202
    body = client.get(f"/videos/{created.json()['id']}").json()
    assert body["transcript"]["title"] == "퍼가기 금지 설교 제목"


def test_default_video_extraction_mode_is_client():
    from app.config import Settings

    assert Settings(_env_file=None).video_extraction_mode == "client"


def test_unhandled_analysis_error_returns_structured_503():
    from app.api.deps import get_engine

    def broken_engine():
        raise AnalysisError("VOYAGE_API_KEY 가 설정되지 않았습니다.")

    app.dependency_overrides[get_engine] = broken_engine
    try:
        response = TestClient(app, raise_server_exceptions=False).post("/videos", json={"url": VIDEO_A})
        assert response.status_code == 503
        assert "VOYAGE_API_KEY" in response.json()["detail"]
    finally:
        app.dependency_overrides.clear()


def test_client_extraction_force_reextracts_and_replaces_cached_result(make_client):
    client = make_client()
    payload = {
        "title": "초기 제목",
        "duration": 90,
        "caption_kind": "auto",
        "captions": [{"time": "00:02", "text": PASTOR, "source": "caption"}],
        "frames": [],
        "warnings": [],
    }
    first = client.post("/videos", json={"url": VIDEO_A, "extracted": payload})
    assert first.status_code == 202

    forced = client.post("/videos", json={"url": VIDEO_A, "force": True, "extracted": payload})
    assert forced.status_code == 202
    assert forced.json()["id"] != first.json()["id"]
    assert len(client.repository.transcripts) == 2


def test_client_extraction_survives_transient_preview_error(make_client):
    client = make_client(preview_error=AnalysisError("oEmbed 일시 장애"))

    created = client.post(
        "/videos",
        json={
            "url": VIDEO_A,
            "extracted": {
                "title": "클라이언트 제목",
                "duration": 60,
                "caption_kind": "manual",
                "captions": [{"time": "00:01", "text": PASTOR, "source": "caption"}],
                "frames": [],
                "warnings": [],
            },
        },
    )

    assert created.status_code == 202
    body = client.get(f"/videos/{created.json()['id']}").json()
    assert body["status"] == "done"
    assert body["transcript"]["title"] == "클라이언트 제목"


@pytest.mark.parametrize(
    "extracted",
    [
        {"title": "빈 추출", "duration": 10, "caption_kind": "none", "captions": [], "frames": []},
        {
            "title": "잘못된 출처",
            "duration": 10,
            "captions": [{"time": "00:01", "text": "발언", "source": "stt"}],
            "frames": [],
        },
        {
            "title": "잘못된 base64",
            "duration": 10,
            "captions": [],
            "frames": [{"time": "00:01", "image_base64": "!!!not-base64!!!"}],
        },
        {
            "title": "JPEG 아님(PNG 헤더)",
            "duration": 10,
            "captions": [],
            "frames": [{"time": "00:01", "image_base64": base64.b64encode(b"\x89PNG\r\n\x1a\n").decode()}],
        },
    ],
)
def test_invalid_client_extraction_is_422(make_client, extracted):
    response = make_client().post("/videos", json={"url": VIDEO_A, "extracted": extracted})
    assert response.status_code == 422
