#!/usr/bin/env bash
# Start AI Interview Coach locally (loopback only: 127.0.0.1:8000 + localhost:5173).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

if [ ! -d "backend/venv" ]; then
    echo "Backend virtual environment not found. Running setup.sh first..."
    bash "$ROOT_DIR/setup.sh"
fi

cleanup() {
    trap - EXIT INT TERM
    if [ -n "${BACKEND_PID:-}" ] && kill -0 "$BACKEND_PID" 2>/dev/null; then
        kill "$BACKEND_PID" 2>/dev/null || true
    fi
}
trap cleanup EXIT INT TERM

echo "Starting backend on http://127.0.0.1:8000 ..."
(
    cd "$ROOT_DIR/backend"
    # shellcheck disable=SC1091
    source venv/bin/activate 2>/dev/null || source venv/Scripts/activate
    exec python -m uvicorn backend_app.main:app --host 127.0.0.1 --port 8000
) &
BACKEND_PID=$!

echo "Starting frontend on http://localhost:5173 ..."
cd "$ROOT_DIR/frontend"
npm run dev
