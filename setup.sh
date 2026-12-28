#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

echo "AI Interview Coach - Setup"
echo "=========================="

PYTHON_BIN=""
for candidate in python3 python; do
    if command -v "$candidate" >/dev/null 2>&1; then
        if "$candidate" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" 2>/dev/null; then
            PYTHON_BIN="$candidate"
            break
        fi
    fi
done

if [ -z "$PYTHON_BIN" ]; then
    echo "ERROR: Python 3.10 or newer (3.11 recommended) is required."
    exit 1
fi
echo "Using $("$PYTHON_BIN" --version 2>&1)"

if ! command -v node >/dev/null 2>&1; then
    echo "ERROR: Node.js 18+ is required. Install it from https://nodejs.org/"
    exit 1
fi
echo "Using Node.js $(node --version)"

echo ""
echo "Setting up backend..."
cd "$ROOT_DIR/backend"
if [ ! -d "venv" ]; then
    "$PYTHON_BIN" -m venv venv
fi
if [ -f "venv/bin/activate" ]; then
    # macOS / Linux
    # shellcheck disable=SC1091
    source "venv/bin/activate"
elif [ -f "venv/Scripts/activate" ]; then
    # Git Bash on Windows
    # shellcheck disable=SC1091
    source "venv/Scripts/activate"
fi

python -m pip install --upgrade pip
python -m pip install -r requirements.txt

if [ ! -f ".env" ]; then
    cp .env.example .env
    echo "Created backend/.env from .env.example (defaults work out of the box)."
fi

echo ""
echo "Setting up frontend..."
cd "$ROOT_DIR/frontend"
npm install

echo ""
echo "Setup complete!"
echo ""
echo "To run the app:"
echo "  - Windows: double-click start.bat"
echo "  - macOS / Linux: ./start.sh"
echo ""
echo "Or start manually:"
echo "  1. Backend:  cd backend && source venv/bin/activate   # (Windows Git Bash: source venv/Scripts/activate)"
echo "               python -m uvicorn backend_app.main:app --host 127.0.0.1 --port 8000"
echo "  2. Frontend: cd frontend && npm run dev"
echo ""
echo "Open http://localhost:5173 and configure your LLM provider in Settings (http://localhost:5173/settings)."
