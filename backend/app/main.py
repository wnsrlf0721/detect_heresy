import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api import analyses, videos
from app.config import get_settings
from app.db import fail_interrupted_jobs, init_db
from app.errors import AnalysisError

logger = logging.getLogger("uvicorn.error").getChild(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    database_url = get_settings().database_url
    init_db(database_url)
    interrupted = fail_interrupted_jobs(database_url)
    logger.info("database.ready interrupted_jobs=%d", interrupted)
    yield


app = FastAPI(title="이단성 분석 서비스", lifespan=lifespan)


@app.exception_handler(AnalysisError)
def handle_analysis_error(_request: Request, exc: AnalysisError) -> JSONResponse:
    return JSONResponse(status_code=503, content={"detail": str(exc)})


settings = get_settings()
app.add_middleware(
    CORSMiddleware,
    allow_origins=[*settings.cors_origins, *(f"chrome-extension://{id}" for id in settings.cors_extension_ids)],
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(analyses.router)
app.include_router(videos.router)


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
