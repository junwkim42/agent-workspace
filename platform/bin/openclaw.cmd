@echo off
rem OpenClaw launcher: pinned Node by absolute path, environment from agentws-env.cmd.
setlocal
if not defined AGENTWS_NODE_VERSION set "AGENTWS_NODE_VERSION=24.22.3"
call "%~dp0agentws-env.cmd" "%LOCALAPPDATA%\Volta\tools\image\node\%AGENTWS_NODE_VERSION%\node.exe" "%~dp0..\..\runtime\openclaw\node_modules\openclaw\openclaw.mjs" %*
exit /b %ERRORLEVEL%
