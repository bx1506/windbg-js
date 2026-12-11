@echo off
rem Сборка теста компилятором w64devkit (MinGW-w64).
rem Рантайм линкуется статически, PE-заголовок и макросы выставлены под
rem Windows XP: x86 — NT 5.1, x64 — NT 5.2 (XP x64 Edition).
rem Требование: каталог <w64devkit>\bin добавлен в Path (см. README).
rem Использование: build-w64devkit.cmd [x64] [Debug]   (или x86/Release)
rem Пути к исходнику и результату считаются от расположения скрипта.

setlocal EnableExtensions

set "ARCH=%~1"
if not defined ARCH set "ARCH=x64"

set "CONFIG=%~2"
if not defined CONFIG set "CONFIG=Debug"

if /I "%ARCH%"=="x64" (
    set "CXX=g++"
    rem Windows XP x64 Edition: NT 5.2.
    set "XPDEFS=-D_WIN32_WINNT=0x0502 -DWINVER=0x0502 -DNTDDI_VERSION=0x05020000"
    set "XPLDFLAGS=-Wl,--major-subsystem-version=5,--minor-subsystem-version=2 -Wl,--major-os-version=5,--minor-os-version=2"
) else if /I "%ARCH%"=="x86" (
    set "CXX=i686-w64-mingw32-g++"
    rem Windows XP: NT 5.1.
    set "XPDEFS=-D_WIN32_WINNT=0x0501 -DWINVER=0x0501 -DNTDDI_VERSION=0x05010000"
    set "XPLDFLAGS=-Wl,--major-subsystem-version=5,--minor-subsystem-version=1 -Wl,--major-os-version=5,--minor-os-version=1"
) else (
    echo Unknown architecture "%ARCH%": use x64 or x86. 1>&2
    exit /b 2
)

if /I "%CONFIG%"=="Debug" (
    set "OPTFLAGS=-g -O0"
) else if /I "%CONFIG%"=="Release" (
    set "OPTFLAGS=-O2 -DNDEBUG"
) else (
    echo Unknown configuration "%CONFIG%": use Debug or Release. 1>&2
    exit /b 2
)

where "%CXX%" >nul 2>nul
if errorlevel 1 (
    echo %CXX% not found in Path. Add the w64devkit bin directory to Path. 1>&2
    exit /b 1
)

set "OUTDIR=%~dp0build\w64devkit\%ARCH%\%CONFIG%"
if not exist "%OUTDIR%" mkdir "%OUTDIR%"

echo %CXX% -std=c++17 %OPTFLAGS% -Wall %XPDEFS% -municode -static -static-libgcc -static-libstdc++ %XPLDFLAGS% -o "%OUTDIR%\test.exe" "%~dp0src\main.cpp" -ldbghelp
%CXX% -std=c++17 %OPTFLAGS% -Wall %XPDEFS% -municode -static -static-libgcc -static-libstdc++ %XPLDFLAGS% -o "%OUTDIR%\test.exe" "%~dp0src\main.cpp" -ldbghelp
exit /b %ERRORLEVEL%
