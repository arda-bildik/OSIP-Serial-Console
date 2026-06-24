@echo off
setlocal EnableDelayedExpansion

:: ---------------------------------------------------------------------------
:: Windows launcher for the instrument web server
:: Usage: start.bat [-port PORT] [-location COMx]
:: ---------------------------------------------------------------------------

cd /d "%~dp0"

:: Find a Python executable
set PYTHON=
for %%P in (python python3) do (
    if not defined PYTHON (
        where %%P >nul 2>&1 && set PYTHON=%%P
    )
)

if not defined PYTHON (
    echo ERROR: Python not found. Install Python 3.9 or later from https://python.org
    pause
    exit /b 1
)

echo Using %PYTHON%
%PYTHON% --version

:: Install / update dependencies
if exist requirements.txt (
    echo Checking dependencies...
    %PYTHON% -m pip install --quiet --disable-pip-version-check -r requirements.txt
    echo Dependencies OK.
) else (
    echo WARNING: requirements.txt not found, skipping dependency check.
)

echo.
echo Starting instrument server...
echo Press Ctrl+C to stop.
echo.

%PYTHON% run.py %*

if %ERRORLEVEL% neq 0 (
    echo.
    echo Server exited with code %ERRORLEVEL%
)

pause
endlocal
