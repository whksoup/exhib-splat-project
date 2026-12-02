@echo off
rem Fine-streaming pilot: start the viewer-v2 dev server on port 5190 and open the Oculus walk.
cd /d "%~dp0.."
start "" "http://localhost:5190/?config=configs/oculus-fine.json&embedded=1&space=b2"
npx vite --port 5190 --strictPort
pause
