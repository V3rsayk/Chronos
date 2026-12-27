FROM node:24-slim AS web
LABEL app=chronos
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend ./
RUN npm run build

FROM python:3.12-slim
LABEL app=chronos
COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /bin/uv
WORKDIR /opt/chronos
COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project --no-cache
COPY backend/chronos chronos
COPY --from=web /web/dist web
ENV PATH=/opt/chronos/.venv/bin:$PATH PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    CHRONOS_DATA=/data CHRONOS_WEB=/opt/chronos/web
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=1m --start-interval=2s \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=4)"]
CMD ["uvicorn", "chronos.app:app", "--host", "0.0.0.0", "--port", "8000"]
