@echo off
setlocal EnableExtensions
rem Build dumpinfo.dll (Release, static CRT /MT) for x86, x64, arm64.
rem Usage: build.cmd [all|x64|x86|arm64] [Release|Debug]
rem
rem x64/x86 use the default MSVC toolset (v143 in this environment).
rem arm64 uses MSVC 14.16 (the installed toolset with an ARM64 compiler) and
rem links against the SDK 10.0.10240 ARM64 UCRT import library, because the
rem 10.0.26100 libucrt.lib expects newer ARM64 compiler intrinsics.

set "ROOT=%~dp0"
for %%I in ("%ROOT%..") do set "REPO=%%~fI"
set "TMPROOT=%REPO%\.tmp\dumpinfo"
set "CONFIG=%~2"
if "%CONFIG%"=="" set "CONFIG=Release"
set "WHAT=%~1"
if "%WHAT%"=="" set "WHAT=all"

set "VCVARS=C:\programs\buildTools\VC\Auxiliary\Build\vcvarsall.bat"
set "SRC=%ROOT%src\dumpinfo.cpp"
set "ARM64_OLDUCRT=C:\Program Files (x86)\Windows Kits\10\Lib\10.0.10240.0\ucrt\arm64"

if /I not "%CONFIG%"=="Release" if /I not "%CONFIG%"=="Debug" (
  echo Invalid configuration: %CONFIG%
  exit /b 2
)

if /I "%WHAT%"=="all" (
  call :build x64 x64 default || exit /b 1
  call :build x86 x64_x86 default || exit /b 1
  call :build arm64 x64_arm64 14.16 || exit /b 1
  exit /b 0
)
if /I "%WHAT%"=="x64" ( call :build x64 x64 default || exit /b 1 & exit /b 0 )
if /I "%WHAT%"=="x86" ( call :build x86 x64_x86 default || exit /b 1 & exit /b 0 )
if /I "%WHAT%"=="arm64" ( call :build arm64 x64_arm64 14.16 || exit /b 1 & exit /b 0 )
echo Invalid target: %WHAT%
exit /b 2

:build
set "ARCH=%~1"
set "VCARCH=%~2"
set "VCVER=%~3"
set "OUT=%TMPROOT%\bin\%ARCH%"
set "OBJ=%TMPROOT%\obj\%ARCH%"
if not exist "%OUT%" mkdir "%OUT%"
if not exist "%OBJ%" mkdir "%OBJ%"
if /I "%VCVER%"=="default" (
  call "%VCVARS%" %VCARCH% >nul
) else (
  call "%VCVARS%" %VCARCH% -vcvars_ver=%VCVER% >nul
)
if errorlevel 1 ( echo Failed to initialize VC environment for %ARCH% & exit /b 1 )
set EXTRA=
set OLDUCRT=
if /I "%ARCH%"=="arm64" (
  set EXTRA=/wd4163
  set OLDUCRT=/LIBPATH:"%ARM64_OLDUCRT%"
)
if /I "%CONFIG%"=="Release" (
  set CFLAGS=/MT /O2 /DNDEBUG
  set LDFLAGS=/OPT:REF /OPT:ICF /INCREMENTAL:NO
) else (
  set CFLAGS=/MTd /Od /Zi /D_DEBUG /Fd"%OBJ%\dumpinfo.pdb"
  set LDFLAGS=/DEBUG /INCREMENTAL:NO /PDB:"%OBJ%\dumpinfo.pdb"
)
set LDFLAGS=%LDFLAGS% /IMPLIB:"%OBJ%\dumpinfo.lib"
cl /nologo /W3 /EHsc %EXTRA% /DUNICODE /D_UNICODE /D_CRT_SECURE_NO_WARNINGS %CFLAGS% ^
   /I"%ROOT%src" /c "%SRC%" /Fo"%OBJ%\dumpinfo.obj" || exit /b 1
link /nologo /DLL %LDFLAGS% %OLDUCRT% /OUT:"%OUT%\dumpinfo.dll" ^
   "%OBJ%\dumpinfo.obj" DbgEng.lib || exit /b 1
if not exist "%OUT%\dumpinfo.dll" exit /b 1
if not exist "%REPO%\ext\%ARCH%" mkdir "%REPO%\ext\%ARCH%"
copy /Y "%OUT%\dumpinfo.dll" "%REPO%\ext\%ARCH%\dumpinfo.dll" >nul || exit /b 1
echo Built %OUT%\dumpinfo.dll (%CONFIG%)
echo Copied %REPO%\ext\%ARCH%\dumpinfo.dll
exit /b 0
