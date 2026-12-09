# test

C++-проект для Visual Studio Code на MSVC + MSBuild: заполняет контейнеры,
создаёт набор куч разного вида, после чего сам пишет полный дамп памяти
процесса. Дампы нужны для проверки скриптов анализа памяти (`js/walk.js`).

## Поведение

1. Перезапускает себя с **пустым блоком окружения** (`CreateProcessW` с блоком
   из двух NUL, `CREATE_UNICODE_ENVIRONMENT`). Родитель ждёт завершения и
   возвращает код ребёнка. Переменные окружения хоста (пути профиля, токены
   CI) в дочерний процесс не попадают.
2. Добавляет 16 элементов с сигнатурой `0xFEDCBA00 | i` в `std::list<std::uint32_t>`.
3. Добавляет 16 элементов в `std::map<std::uint32_t, std::shared_ptr<std::wstring>>`
   (стандартное дерево C++), ключи — те же сигнатуры `0xFEDCBA00 | i`.
4. Создаёт кучи, покрывающие разные варианты, которые встречаются в дампах:
   - обычная куча `HeapCreate(0, 0, 0)`;
   - куча с `HEAP_NO_SERIALIZE`;
   - куча с `HEAP_GENERATE_EXCEPTIONS`;
   - куча с принудительно включённым LFH (`HeapSetInformation`);
   - куча с собственными `reserve`/`commit` (0x100000 / 0x10000);
   - 20 однотипных куч — суммарно больше 16, из-за чего ntdll
     переаллоцирует массив `PEB.ProcessHeaps`.
   Каждая куча наполняется блоками разных размеров (включая один крупный
   на 0x40000), чтобы появились сегменты, а не только пустые заголовки.
5. LFH-куча наполняется отдельно, чтобы в одном хипе были видны все виды:
   - 60 блоков по 0x80, каждый второй освобождается — в подсегментах
     гарантированно есть и занятые, и свободные блоки;
   - 40 блоков по 0x2000 — вместе с предыдущими переполняют 64-килобайтный
     резерв, и куча вынуждена открыть второй сегмент;
   - два выделения выше `_HEAP.VirtualMemoryThreshold` (0x100000 и 0x180000),
     они уходят в `_HEAP.VirtualAllocdBlocks`.
   Резерв кучи — 0x10000, сразу за ним ставится забор: `VirtualAlloc` с
   `PAGE_NOACCESS`, так что продлить сегмент нельзя и рост идёт в новый.
6. Вызывает `MiniDumpWriteDump` для собственного процесса.
7. Сохраняет дамп в текущую рабочую папку:

```
test-<архитектура>-<major>.<minor>.<build>-<PID>.dmp
```

Примеры:

- `test-x64-10.0.17763-128.dmp`
- `test-x86-10.0.17763-2044.dmp`

Архитектура в имени определяется на этапе компиляции: `_M_X64` → `x64`,
`_M_IX86` → `x86`. Версия ОС берётся через `RtlGetVersion` (`GetVersionEx`
без манифеста совместимости сообщает неверную версию). PID берётся через
`GetCurrentProcessId()`.

Дамп содержит полную память (`MiniDumpWithFullMemory`), поэтому файл
получается крупным (~40 МБ для этой программы).

## Совместимость с Windows XP

Код не использует то, чего нет в XP, чтобы его можно было собрать
подходящим тулчейном (например, v141_xp) и запустить там:

- нет `std::filesystem` — каталог и путь собираются через
  `GetCurrentDirectoryW` и `join_path`;
- нет `std::string::data()` в неконстантном виде (C++17) — командная строка
  для `CreateProcessW` копируется в `std::vector<wchar_t>`;
- нет `swprintf_s` — шестнадцатеричный вывод убран вместе с остальным
  выводом в консоль;
- `HeapSetInformation(HeapCompatibilityInformation)` на XP возвращает
  `ERROR_INVALID_PARAMETER`, это не считается ошибкой: тест просто работает
  без LFH;
- `MiniDumpWithFullMemory` и `MiniDumpWriteDump` в XP есть, но `dbghelp.dll`
  из системы старый — рядом с exe нужен `dbghelp.dll` из отладочных средств
  того времени.

Предупреждение сборки C4996 (`GetVersionEx`) не возникает: версия берётся
через `RtlGetVersion`.

## Чувствительные данные

Процесс запускается с пустым окружением, поэтому переменные хоста в дамп не
попадают. Проверено на дампе: `EnvironmentSize` равен `4` (две NUL),
`Environment` — пустая строка, поиск по всей памяти не находит ни одной
переменной.

Что остаётся в дампе:

- `ImagePathName` и `CommandLine` — путь к exe и аргумент `--child`. Ядро
  заполняет их само, убрать нельзя. Поэтому запускайте тест из нейтрального
  каталога (например, `C:\test-dump\`), а не из профиля пользователя.
- `CurrentDirectory` — каталог запуска, тоже задаётся расположением exe.
- `DesktopInfo` — `Winsta0\Default`, одинаково у всех процессов.
- Список загруженных модулей — системные DLL, не секрет.

`DllPath` пуст, `CurrentDirectores[]` не заполнены, потому что рабочая папка
не передаётся в `CreateProcessW`.

## Структура

```
test/
  src/
    main.cpp
  test.vcxproj
  test.vcxproj.filters
  .vscode/
    tasks.json
    launch.json
    c_cpp_properties.json
    extensions.json
```

## Тулчейн

- Visual Studio Community 2019 (16.11.25), PlatformToolset `v142`
- MSVC 14.29.30133
- Windows SDK 10.0.19041.0
- MSBuild 16.11
- Языковой стандарт: C++17
- Платформы: x64 и Win32 (x86)

## Сборка

Откройте папку `test` в VS Code и нажмите `Ctrl+Shift+B`
(задача по умолчанию — **build (Debug x64)**).

Доступные задачи (`Terminal → Run Build Task`):

- `build (Debug x64)`
- `build (Release x64)`
- `build (Debug x86)`
- `build (Release x86)`
- `rebuild (Debug x64)`
- `rebuild (Debug x86)`
- `clean (Debug x64)`
- `clean (Debug x86)`

Сборка из терминала:

```powershell
& "C:\Program Files (x86)\Microsoft Visual Studio\2019\Community\MSBuild\Current\Bin\MSBuild.exe" `
  .\test.vcxproj /p:Configuration=Debug /p:Platform=x64 /m
```

Для x86 замените `Platform=x64` на `Platform=Win32`.

Если открыт дамп, использующий тот же `.pdb`, сборка в `build\` упадёт с
`LNK1201`. В этом случае собирайте в отдельный каталог:

```powershell
& "C:\Program Files (x86)\Microsoft Visual Studio\2019\Community\MSBuild\Current\Bin\MSBuild.exe" `
  .\test.vcxproj /p:Configuration=Debug /p:Platform=x64 `
  /p:OutDir=.\build_sig\x64\Debug\ /p:IntDir=.\build_sig\obj\x64\Debug\ /m
```

## Запуск и отладка

- `F5` → выбор конфигурации **Debug test (x64)** или **Debug test (x86)**.
- Готовые бинарники:
  - `build\x64\Debug\test.exe`
  - `build\x64\Release\test.exe`
  - `build\Win32\Debug\test.exe`
  - `build\Win32\Release\test.exe`

Дамп создаётся в рабочей папке процесса. При запуске из VS Code это корень
проекта (`${workspaceFolder}`), при запуске из терминала — каталог, где
лежит `test.exe`.

## Что смотреть в дампе

Адреса куч процесс печатает в консоль при запуске. Контейнеры приходится
искать по памяти, так как глобальных переменных с их адресами больше нет.

Сигнатуры элементов — `0xFEDCBA00`–`0xFEDCBA0F`; последний байт равен индексу
элемента `i`:

```text
s -d 0 L?0x7fffffff fedcba00
```

Список куч без `!heap` и без символов проекта перечисляет команда `heap`
из `js/walk.js`.
