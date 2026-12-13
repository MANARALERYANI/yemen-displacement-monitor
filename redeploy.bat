@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo ===========================================================
echo   Yemen Escalation Displacement Tracker  -  REDEPLOY
echo   refresh data  ^>  build  ^>  publish to GitHub Pages
echo ===========================================================
echo.
echo   Tip: drop the newest RDT / escalation .xlsx into "scripts\"
echo        first (newest of each kind wins). No new file? It just
echo        rebuilds and redeploys the current data.
echo.

REM --- locate Python (Anaconda has the geo/dtm deps) ---
set "PY=%USERPROFILE%\anaconda3\python.exe"
if not exist "%PY%" set "PY=python"

echo [1/3] Refreshing data from workbooks in scripts\ ...
"%PY%" -I scripts\refresh_dtm.py
if errorlevel 1 (
  echo.
  echo   ERROR: data refresh failed. Nothing was deployed.
  echo   ^(Check that Anaconda Python + deps are installed.^)
  pause & exit /b 1
)

echo.
echo [2/3] Building the app ...
call npm run build
if errorlevel 1 (
  echo.
  echo   ERROR: build failed. Nothing was deployed.
  pause & exit /b 1
)

echo.
echo [3/3] Publishing built site to the gh-pages branch ...
pushd dist
if not exist ".nojekyll" type nul > ".nojekyll"
if exist ".git" rmdir /s /q ".git"
git init -q -b gh-pages
git config user.name "Manar Aleryani"
git config user.email "MANARALERYANI@users.noreply.github.com"
git add -A
git commit -q -m "redeploy %date% %time%"
git push -q -f https://github.com/MANARALERYANI/yemen-displacement-monitor.git gh-pages
set "PUSHERR=%errorlevel%"
rmdir /s /q ".git"
popd
if not "%PUSHERR%"=="0" (
  echo.
  echo   ERROR: deploy push failed. Is git signed in to GitHub?
  pause & exit /b 1
)

echo.
echo ===========================================================
echo   DONE.  Live in about a minute at:
echo   https://manaraleryani.github.io/yemen-displacement-monitor/
echo ===========================================================
echo.
pause
