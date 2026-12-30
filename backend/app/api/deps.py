from functools import lru_cache
from typing import Literal

from app.config import get_settings
from app.db.repository import PgRepository, Repository
from app.media.downloader import YtDlpSource
from app.media.ocr import EasyOcrReader, VisionFrameReader, VisionReader
from app.media.pipeline import TranscriptPipeline
from app.media.preview import OEmbedPreview
from app.media.stt import OpenAITranscriber, WhisperTranscriber
from app.rag.embedder import VoyageEmbedder
from app.rag.engine import AnalysisEngine
from app.rag.llm import ClaudeAnalyzer, ClaudeScreener, ClaudeTopicWriter, ClaudeVision
from app.rag.store import PgVectorStore
from app.rag.topic import TopicService
from app.rag.version import analysis_version


@lru_cache
def get_embedder() -> VoyageEmbedder:
    settings = get_settings()
    return VoyageEmbedder(settings.voyage_api_key, settings.embedding_model)


@lru_cache
def get_engine() -> AnalysisEngine:
    settings = get_settings()
    return AnalysisEngine(
        embedder=get_embedder(),
        store=PgVectorStore(settings.database_url),
        analyzer=ClaudeAnalyzer(settings.anthropic_api_key, settings.llm_model, settings.llm_effort),
        screener=ClaudeScreener(settings.anthropic_api_key, settings.filter_model),
    )


@lru_cache
def get_topic_service() -> TopicService:
    settings = get_settings()
    return TopicService(ClaudeTopicWriter(settings.anthropic_api_key, settings.topic_model), get_embedder())


def get_analysis_version() -> str:
    # 캐시하지 않는다. 서버를 켠 채 기준 데이터나 프롬프트를 고쳐도 바로 반영되게 한다.
    return analysis_version(get_settings())


def get_related_min_similarity() -> float:
    return get_settings().related_min_similarity


def get_extraction_mode() -> Literal["client", "server"]:
    return get_settings().video_extraction_mode


@lru_cache
def get_repository() -> Repository:
    return PgRepository(get_settings().database_url)


@lru_cache
def get_preview_source() -> OEmbedPreview:
    return OEmbedPreview()


@lru_cache
def get_vision_reader() -> VisionReader:
    settings = get_settings()
    return ClaudeVision(settings.anthropic_api_key, settings.ocr_model)


@lru_cache
def get_pipeline() -> TranscriptPipeline:
    settings = get_settings()
    if settings.stt_backend == "local":
        transcriber = WhisperTranscriber(settings.local_stt_model, settings.local_device)
    else:
        transcriber = OpenAITranscriber(settings.openai_api_key, settings.stt_model)
    if settings.ocr_backend == "local":
        reader = EasyOcrReader(settings.ocr_interval_seconds, settings.local_device)
    else:
        reader = VisionFrameReader(get_vision_reader(), settings.ocr_interval_seconds)
    return TranscriptPipeline(
        source=YtDlpSource(settings.max_video_seconds), transcriber=transcriber, reader=reader
    )

