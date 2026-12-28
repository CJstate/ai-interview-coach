@echo off
setlocal
cd /d "%~dp0"

if not exist "backend\venv\Scripts\python.exe" (
    echo [AI Interview Coach] Python virtual environment not found. Running initial setup...
    cd backend
    where python >nul 2>nul
    if errorlevel 1 (
        echo ERROR: Python was not found on PATH. Please install Python 3.11 and re-run start.bat.
        pause
        exit /b 1
    )
    python -c "import sys; sys.exit(0 if (3,10) <= sys.version_info[:2] < (3,12) else 1)"
    if errorlevel 1 (
        echo ERROR: Python 3.10 or 3.11 is required for the pinned mediapipe version.
        echo Your default "python" is not 3.10/3.11. Install Python 3.11 from https://www.python.org/downloads/
        pause
        exit /b 1
    )
    python -m venv venv
    call "venv\Scripts\activate.bat"
    python -m pip install -r requirements.txt
    if not exist ".env" copy ".env.example" ".env" >nul
    cd ..\frontend
    call npm install
    cd ..
)

echo [AI Interview Coach] Starting backend on http://127.0.0.1:8000 ...
start "AI Interview Coach - Backend" cmd /k "cd /d ""%~dp0backend"" && call ""%~dp0backend\venv\Scripts\activate.bat"" && python -m uvicorn backend_app.main:app --host 127.0.0.1 --port 8000"

echo [AI Interview Coach] Starting frontend on http://localhost:5173 ...
cd /d "%~dp0frontend"
call npm run dev
