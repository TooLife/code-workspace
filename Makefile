.PHONY: infra-up infra-down migrate dev-api dev-web dev-client lint test-backend test-frontend

infra-up:
	docker compose -f deploy/docker-compose.dev.yml up -d

infra-down:
	docker compose -f deploy/docker-compose.dev.yml down

migrate:
	cd backend && uv run alembic upgrade head

dev-api:
	cd backend && uv run uvicorn app.main:app --reload --host 0.0.0.0 --port 8000

dev-web:
	npm --workspace @code-workspace/frontend run dev

dev-client:
	npm --workspace @code-workspace/frontend run dev:client

lint:
	cd backend && uv run ruff check .
	npm --workspace @code-workspace/frontend run lint:structure
	npm --workspace @code-workspace/frontend run lint:tokens
	npm --workspace @code-workspace/frontend run typecheck

test-backend:
	cd backend && uv run pytest

test-frontend:
	npm --workspace @code-workspace/frontend run test
