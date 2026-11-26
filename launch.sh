#!/usr/bin/env bash
# Viral Clipper launcher (local setup)
#   viralclipper          start the app (web UI on http://localhost:3000, this PC only)
#   viralclipper stop     stop the web app and the Python backend
#   viralclipper logs     follow the backend log and the newest job's log
set -u
APP="$HOME/ViralClipper"
LOCAL_NODE="$HOME/.local/share/node-v22.23.5-linux-x64/bin"
cd "$APP" || { echo "Viral Clipper not found in $APP"; exit 1; }

port_busy() { ss -ltn 2>/dev/null | grep -q "127.0.0.1:$1 "; }

case "${1:-start}" in
  stop)
    WEB_PID=$(ss -ltnpH 'sport = :3000' 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | head -1)
    if pkill -f "$APP/frontend/node_modules/.bin/next" || [ -n "$WEB_PID" ]; then
      [ -n "$WEB_PID" ] && grep -q next-server "/proc/$WEB_PID/cmdline" 2>/dev/null && kill "$WEB_PID"
      echo "Web app stopped."
    else
      echo "Web app was not running."
    fi
    pkill -f "$APP/backend/server.py" && echo "Backend stopped." || echo "Backend was not running."
    exit 0 ;;
  logs)
    JOB=$(ls -td backend/data/*/ 2>/dev/null | head -1)
    FILES="backend/data/server.log"
    [ -n "$JOB" ] && [ -f "${JOB}process.log" ] && FILES="$FILES ${JOB}process.log"
    exec tail -n 30 -F $FILES ;;
  start) ;;
  *) echo "Usage: viralclipper [start|stop|logs]"; exit 1 ;;
esac

if port_busy 3000; then
  echo "Viral Clipper is already running: open http://localhost:3000"
  echo "(To restart it: viralclipper stop, then viralclipper)"
  exit 0
fi

# Use the system Node if it works, otherwise the private copy in ~/.local/share
if ! node --version >/dev/null 2>&1; then
  if [ -x "$LOCAL_NODE/node" ]; then
    export PATH="$LOCAL_NODE:$PATH"
  else
    echo "No working Node.js found (system Node is broken and $LOCAL_NODE is missing)."; exit 1
  fi
fi

. .venv/bin/activate
# Let faster-whisper find the pip-installed CUDA libraries
NV_LIBS=$(python -c 'import os,glob,nvidia; print(":".join(d for b in nvidia.__path__ for d in glob.glob(os.path.join(b,"*","lib"))))' 2>/dev/null)
[ -n "$NV_LIBS" ] && export LD_LIBRARY_PATH="$NV_LIBS:${LD_LIBRARY_PATH:-}"

echo "==================================================="
echo "  Viral Clipper By MrBitBlox   (Node $(node --version))"
echo "  Open http://localhost:3000"
echo "  Ctrl+C stops the web app. 'viralclipper stop' stops everything."
echo "  Backend log: viralclipper logs"
echo "==================================================="
cd frontend && npm run dev -- -H 127.0.0.1 2>&1 | tee "$APP/frontend.log"
