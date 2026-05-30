@echo off
REM openmcp — Open MCP + A2A bridge for multi-agent interoperability
REM Start script for Windows (double-click or run from terminal)

cd /d "%~dp0"
echo [openmcp] Starting MCP server...
echo [openmcp] A2A endpoint: http://127.0.0.1:4097
echo [openmcp] MCP stdio transport active
echo.
bun run src/server.ts
if %errorlevel% neq 0 (
    echo [openmcp] Error: bun is not installed or server failed to start.
    pause
)