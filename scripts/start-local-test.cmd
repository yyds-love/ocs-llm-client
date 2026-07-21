@echo off
setlocal
cd /d "%~dp0.."
set "HOST=127.0.0.1"
set "PORT=32145"
set "QUESTION_BANK_DATA_DIR=%CD%\data\local-test"
title Question Bank Local Test Server
echo Local test page: http://127.0.0.1:32145
echo Keep this window open while testing.
echo.
npm start
echo.
echo The local test server has stopped.
pause
