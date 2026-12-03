@echo off
rem Hook PostTaskExec: delega en el despachador unico (scripts\hooks\hook.ps1).
rem Ejecuta scripts\punto-control.ps1: git diff --check, formato de Specs y validacion con cache.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\..\scripts\hooks\hook.ps1" -Hook post-task
exit /b %ERRORLEVEL%
