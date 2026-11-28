@echo off
rem Shared environment for OpenClaw. Resolves paths from this repo, then runs the command given as arguments.
rem Used by openclaw.cmd (interactive) and by the gateway logon task, so both read the same settings.
setlocal
for %%I in ("%~dp0..\..") do set "AGENTWS_ROOT=%%~fI"
if not exist "%AGENTWS_ROOT%\state\openclaw" (
  echo [agentws] %AGENTWS_ROOT%\state\openclaw not reachable. Data drive missing? Not falling back to another drive. 1>&2
  exit /b 2
)
if not defined AGENTWS_NODE_VERSION set "AGENTWS_NODE_VERSION=24.22.3"
set "AGENTWS_NODE_DIR=%LOCALAPPDATA%\Volta\tools\image\node\%AGENTWS_NODE_VERSION%"
if not exist "%AGENTWS_NODE_DIR%\node.exe" (
  echo [agentws] missing %AGENTWS_NODE_DIR%\node.exe ^(run: volta fetch node@%AGENTWS_NODE_VERSION%^) 1>&2
  exit /b 9009
)
set "OPENCLAW_STATE_DIR=%AGENTWS_ROOT%\state\openclaw"
set "OPENCLAW_CONFIG_PATH=%AGENTWS_ROOT%\state\openclaw\openclaw.json"
set "OPENCLAW_WORKSPACE_DIR=%AGENTWS_ROOT%\workspace\main"
rem OpenClaw stages SQLite snapshots under the cache dir; keep it on the same volume as state
rem (a cross-volume default failed with Windows error 4395).
set "XDG_CACHE_HOME=%AGENTWS_ROOT%\runtime\cache"
if not exist "%XDG_CACHE_HOME%" mkdir "%XDG_CACHE_HOME%"
rem Node 24 first. The Claude Code CLI is deliberately not on the user PATH; expose it to OpenClaw only.
set "PATH=%AGENTWS_NODE_DIR%;%USERPROFILE%\.local\bin;%PATH%"
%*
exit /b %ERRORLEVEL%
