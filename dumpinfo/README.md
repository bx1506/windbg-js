# dumpinfo

WinDbg/cdb extension `dumpinfo.dll` — данные user-mode minidump без символов ntdll/PDB.
Спецификация протокола и всех записей: [`../docs/dumpinfo.md`](../docs/dumpinfo.md).

## Состав

- `src/dumpinfo.cpp` — исходник расширения (WinDbg/cdb extension).
- `dumpinfo.vcxproj` — проект Visual Studio (Release: статический CRT `/MT`).
- `build.cmd` — сборка Release/Debug для `x64`, `x86`, `arm64` без Visual Studio IDE.
Все промежуточные и выходные файлы сборки складываются в `.tmp/dumpinfo/`
(игнорируется git):
- `.tmp/dumpinfo/bin/<arch>/dumpinfo.dll` — результаты сборки.
- `.tmp/dumpinfo/obj/...` — промежуточные `.obj`/`.lib`/`.exp`/`.pdb`/tlog.

После сборки DLL копируется в `ext/<arch>/dumpinfo.dll` (обеими сборками:
`build.cmd` и MSBuild-проектом).

## Сборка

```cmd
dumpinfo\build.cmd all Release
```

или по отдельности:

```cmd
dumpinfo\build.cmd x64 Release
dumpinfo\build.cmd x86 Release
dumpinfo\build.cmd arm64 Release
```

Release-сборки используют статический CRT (`/MT`): `dumpinfo.dll` зависит только от
`KERNEL32.dll`, без `VCRUNTIME140.dll`/`ucrtbase.dll`.

Особенности окружения:
- `x64`/`x86` собираются компилятором по умолчанию (v143).
- `arm64` собирается компилятором MSVC 14.16 (`HostX64\arm64\cl.exe`), т.к. в
  установленном наборе только он содержит ARM64-компилятор. Для совместимости с
  Windows SDK 10.0.26100 в `dumpinfo.cpp` есть shim для ARM64-интринсиков, а при
  линковке используется ARM64 `libucrt.lib` из SDK 10.0.10240.0.

## VS Code

В `dumpinfo/.vscode/` лежит конфигурация для открытия папки `dumpinfo` в VS Code:

- `tasks.json` — сборка/пересборка/очистка через MSBuild для `x64`, `x86` (`Win32`) и
  `ARM64` в `Debug`/`Release`; задача по умолчанию — `build (Release x64)`
  (`Ctrl+Shift+B`). Используется `C:\programs\buildTools\MSBuild\Current\Bin\MSBuild.exe`.
- `c_cpp_properties.json` — IntelliSense для x64/x86/ARM64 (MSVC и Windows SDK 10.0.26100.0).
- `extensions.json` — рекомендация `ms-vscode.cpptools`.

Сборка из задачи MSBuild также копирует DLL в `ext\<arch>\dumpinfo.dll` (PostBuildEvent).

## Загрузка и команды

```text
.load C:\path\ext\x64\dumpinfo.dll
!dumpinfo info
!dumpinfo map,modules,threads,process
!dumpinfo all
```

Одна команда `!dumpinfo [sections]`; секции: `info`, `process`, `threads`, `modules`,
`map`, `extras`, `handles`, `all` (без аргумента — `info`). Формат вывода — ASCII TSV
с записями `#TAG`, заголовком `#DUMPINFO` и завершением `#END <count> <crc32>`.
