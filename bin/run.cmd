@echo off
REM run.cmd - Launch the MCP server using an available Node.js binary.
setlocal

set "SERVER=%~dp0server.mjs"

set "NODE_EXE="
if defined DSH_DESKTOP_NODE_EXECUTABLE if exist "%DSH_DESKTOP_NODE_EXECUTABLE%" set "NODE_EXE=%DSH_DESKTOP_NODE_EXECUTABLE%"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\bin\node.cmd" set "NODE_EXE=%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\bin\node.cmd"
if not defined NODE_EXE (
  for %%I in (node.exe) do if not "%%~$PATH:I"=="" set "NODE_EXE=%%~$PATH:I"
)

if not defined NODE_EXE (
  echo [run.cmd] Node.js not found. Please set mcp_config.json "command" to your node.exe path. 1>&2
  exit /b 1
)

if not exist "%SERVER%" (
  echo [run.cmd] Missing server entry: %SERVER% 1>&2
  exit /b 1
)

"%NODE_EXE%" "%SERVER%" %*
