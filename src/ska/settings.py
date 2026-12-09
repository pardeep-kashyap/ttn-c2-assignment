from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # Which chat model the /ask agent uses: "anthropic" or "openrouter" (any OpenAI-compatible
    # model, including free ones). Without a key for the chosen provider the agent runs offline.
    llm_provider: str = "anthropic"

    anthropic_api_key: str | None = None
    # Cheapest Claude model; override with ANTHROPIC_MODEL (e.g. claude-sonnet-5-5) for better answers.
    anthropic_model: str = "claude-haiku-5-5"

    openrouter_api_key: str | None = None
    openrouter_model: str = "google/gemma-4-31b-it:free"
    openrouter_base_url: str = "https://openrouter.ai/api/v1"

    @property
    def llm_enabled(self) -> bool:
        """True when the selected provider has a key, i.e. the agent can call a real LLM."""
        if self.llm_provider == "openrouter":
            return bool(self.openrouter_api_key)
        return bool(self.anthropic_api_key)

    @property
    def llm_model(self) -> str:
        return self.openrouter_model if self.llm_provider == "openrouter" else self.anthropic_model
    ska_data_dir: Path = Path("./data")
    ska_docs_dir: Path = Path("./sample-docs")
    ska_config_dir: Path = Path("./config")
    ska_log_dir: Path = Path("./logs")
    ska_api_keys_file: Path = Path("./config/api_keys.yaml")

    embedding_model: str = "BAAI/bge-small-en-v1.5"
    # Small, fast cross-encoder (~90 MB). The previous default, BAAI/bge-reranker-base
    # (~1.1 GB), is slightly stronger but ~10x slower on CPU; set RERANKER_MODEL to switch back.
    reranker_model: str = "cross-encoder/ms-marco-MiniLM-L6-v2"
    reranker_max_length: int = 384
    # Multiplier on reranker scores of summary sections (FAQ/glossary/appendix); 1.0 disables.
    summary_section_penalty: float = 0.85
    rerank_score_threshold: float = 0.35
    # Above this reranker score the agent skips the LLM relevance check (saves calls on
    # rate-limited free models); the generation step can still refuse.
    grade_skip_llm_above: float = 0.9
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