from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    anthropic_api_key: str | None = None
    anthropic_model: str = "claude-sonnet-4-20250514"
    ska_data_dir: Path = Path("./data")
    ska_docs_dir: Path = Path("./sample-docs")
    ska_config_dir: Path = Path("./config")
    ska_log_dir: Path = Path("./logs")
    ska_api_keys_file: Path = Path("./config/api_keys.yaml")

    embedding_model: str = "BAAI/bge-small-en-v1.5"
    reranker_model: str = "BAAI/bge-reranker-base"
    rerank_score_threshold: float = 0.35
    hybrid_top_k: int = 20
    default_top_k: int = 5
    chunking_mode: str = "h3_context"

    @property
    def bm25_path(self) -> Path:
        return self.ska_data_dir / "bm25_corpus.json"

    @property
    def registry_path(self) -> Path:
        return self.ska_data_dir / "document_registry.json"

    @property
    def audit_log_path(self) -> Path:
        return self.ska_log_dir / "audit.jsonl"


def get_settings() -> Settings:
    return Settings()