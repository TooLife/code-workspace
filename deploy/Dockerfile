# Persistence API. Local Git and tools stay in the client process, not this image.
FROM python:3.12-slim

WORKDIR /app
COPY backend /app/backend
COPY config.example.yaml /app/config.example.yaml

RUN pip install --no-cache-dir uv \
  && cd /app/backend \
  && uv sync --frozen --no-dev

ENV APP_ENV=production
EXPOSE 8000
WORKDIR /app/backend
CMD ["uv", "run", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
