@echo off
if "%JAVA_HOME%"=="" (
  echo JAVA_HOME is required.
  exit /b 1
)
if "%ANDROID_HOME%"=="" (
  echo ANDROID_HOME is required.
  exit /b 1
)
set "ANSWERS=%TEMP%\android-sdk-license-answers.txt"
(for /L %%i in (1,1,30) do @echo y)>"%ANSWERS%"
call "%ANDROID_HOME%\cmdline-tools\latest\bin\sdkmanager.bat" --sdk_root="%ANDROID_HOME%" --licenses < "%ANSWERS%"
del "%ANSWERS%"
