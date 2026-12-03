@echo off
rem Hook PreTaskExec: delega en el despachador unico (scripts\hooks\hook.ps1).
rem Comprueba Steering y Skill (como antes), formato de Specs y entorno. Codigo 2 bloquea la tarea.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\..\scripts\hooks\hook.ps1" -Hook pre-task
exit /b %ERRORLEVEL%
