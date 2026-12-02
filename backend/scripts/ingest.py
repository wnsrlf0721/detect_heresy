"""기준 데이터를 임베딩해 Vector DB에 적재한다. 같은 id 는 갱신하고, data/ 에서 빠진 청크는 검색에서 뺀다.

실행: python -m scripts.ingest (venv 에서)
"""

import argparse

import psycopg

from app.config import get_settings
from app.db import init_db
from app.rag.corpus import build_chunks, load_corpus
from app.rag.embedder import VoyageEmbedder
from app.rag.store import PgVectorStore


def ingest(*, only_if_empty: bool = False) -> None:
    settings = get_settings()
    with psycopg.connect(settings.database_url) as lock:
        # 겹치는 배포가 같은 자료를 두 번 임베딩하지 않도록 적재가 끝날 때까지 직렬화한다.
        lock.execute("SELECT pg_advisory_xact_lock(hashtextextended('detect_heresy.ingest', 0))")
        init_db(settings.database_url)
        if only_if_empty and lock.execute("SELECT EXISTS (SELECT FROM chunks)").fetchone()[0]:
            print("기준 자료가 있어 초기 적재를 건너뜁니다.")
            return
        chunks = build_chunks(load_corpus())
        embedder = VoyageEmbedder(settings.voyage_api_key, settings.embedding_model)
        embeddings = embedder.embed([c.text for c in chunks], "document")

        PgVectorStore(settings.database_url).replace_all(chunks, embeddings)
        print(f"청크 {len(chunks)}개 적재 완료 ({settings.embedding_model})")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--if-empty", action="store_true", help="기준 자료 테이블이 빌 때만 적재")
    ingest(only_if_empty=parser.parse_args().if_empty)
