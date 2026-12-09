FROM python:3.11-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Pre-download embedding + reranker models at build time
ENV HF_HUB_DISABLE_SYMLINKS_WARNING=1
RUN python -c "from sentence_transformers import SentenceTransformer, CrossEncoder; SentenceTransformer('BAAI/bge-small-en-v1.5'); CrossEncoder('cross-encoder/ms-marco-MiniLM-L6-v2')"

COPY pyproject.toml README.md ./
COPY config ./config
COPY sample-docs ./sample-docs
COPY src ./src
COPY frontend ./frontend
COPY scripts/entrypoint.sh ./scripts/entrypoint.sh
# Strip Windows line endings in case the repo was cloned with core.autocrlf=true.
RUN sed -i 's/\r$//' ./scripts/entrypoint.sh && chmod +x ./scripts/entrypoint.sh

ENV PYTHONPATH=/app/src
ENV SKA_DATA_DIR=/app/data
ENV SKA_LOG_DIR=/app/logs
ENV SKA_DOCS_DIR=/app/sample-docs

EXPOSE 8000 8001

ENTRYPOINT ["./scripts/entrypoint.sh"]
CMD ["api"]