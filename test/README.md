# test

C++-проект для Visual Studio Code на MSVC + MSBuild или w64devkit/MinGW-w64:
заполняет контейнеры, создаёт набор куч разного вида, после чего сам пишет
полный дамп памяти процесса. Дампы нужны для проверки скриптов анализа
памяти (`js/walk.js`).

## Поведение

1. Перезапускает себя с **минимальным блоком окружения** (`CreateProcessW`
   с `CREATE_UNICODE_ENVIRONMENT`). По умолчанию блок пустой (две NUL). На XP
   пустой блок ломает CRT — `msvcrt` возвращает `envp == NULL`, и процесс
   падает с R6008 ещё до `wmain`, — поэтому там передаётся одна синтетическая
   переменная `TEST_DUMP=1`. Родитель ждёт завершения и возвращает код
   ребёнка. Переменные окружения хоста (пути профиля, токены CI) в дочерний
   процесс не попадают.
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
     переаллоцирует массив `PEB.ProcessHeaps`; большие наборы блоков им
     не нужны.
   Обычные кучи наполняются небольшим набором блоков разных размеров
   (включая один крупный на 0x40000), чтобы появились сегменты, а не только
   пустые заголовки. Большой набор однотипных блоков нужен только LFH-куче.
5. LFH-куча наполняется отдельно, чтобы в одном хипе были видны все виды:
   - 60000 блоков по 0x80, каждый второй освобождается — получается много
     LFH-подсегментов, и в них гарантированно есть и занятые, и свободные
     блоки;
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
подходящим тулчейном (v141_xp или w64devkit с флагами из раздела «Сборка»)
и запустить там:

- нет `std::filesystem` — каталог и путь собираются через
  `GetCurrentDirectoryW` и `join_path`;
- нет `std::string::data()` в неконстантном виде (C++17) — командная строка
  для `CreateProcessW` копируется в `std::vector<wchar_t>`;
- нет `swprintf_s` — шестнадцатеричный вывод убран вместе с остальным
  выводом в консоль;
- пустой блок окружения на XP не годится: системный `msvcrt` возвращает
  `envp == NULL`, и CRT завершается с R6008 ещё до `wmain`. Поэтому на XP
  дочернему процессу передаётся одна безвредная переменная `TEST_DUMP=1`;
- `HeapSetInformation(HeapCompatibilityInformation)` на XP возвращает
  `ERROR_INVALID_PARAMETER`, это не считается ошибкой: тест просто работает
  без LFH;
- забор за кучей ставится по возможности: если `VirtualAlloc` не находит
  свободную страницу (на XP раскладка адресов другая), тест продолжает
  работу без принудительного второго сегмента;
- `MiniDumpWithFullMemory` и `MiniDumpWriteDump` в XP есть, но `dbghelp.dll`
  из системы старый — рядом с exe нужен `dbghelp.dll` из отладочных средств
  того времени.

Если при запуске на XP появляется `runtime error R6008` («not enough space
for arguments»), значит запущен exe, собранный до этой правки: старый код
передавал дочернему процессу пустой блок окружения. Пересоберите exe.
Для диагностики можно запустить `test.exe --child`: тест выполнится в
текущем окружении, без перезапуска (в дамп тогда попадут переменные хоста).

Предупреждение сборки C4996 (`GetVersionEx`) не возникает: версия берётся
через `RtlGetVersion`.

## Чувствительные данные

Процесс запускается с минимальным окружением, поэтому переменные хоста в
дамп не попадают. На новых системах блок пустой: `EnvironmentSize` равен `4`
(две NUL), `Environment` — пустая строка, поиск по всей памяти не находит ни
одной переменной. На XP в блоке ровно одна синтетическая переменная
`TEST_DUMP=1` — без неё CRT падает с R6008 (см. «Поведение»).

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
  assets/
    dump.7z
  bin/
    x64/test.exe
    x86/test.exe
  test.vcxproj
  test.vcxproj.filters
  build-w64devkit.cmd
  .vscode/
    tasks.json
    launch.json
    c_cpp_properties.json
    extensions.json
```

Сборка идёт только в `Release` и складывается в `.tmp\test\<arch>\`
(игнорируется git); готовые бинари копируются в `bin\<arch>\test.exe`.

## Тулчейн

- Visual Studio Community 2019 (16.11.25), PlatformToolset `v142`
- MSVC 14.29.30133
- Windows SDK 10.0.19041.0
- MSBuild 16.11
- Языковой стандарт: C++17
- Платформы: x64 и Win32 (x86)
- Альтернатива без Visual Studio: w64devkit (GCC, mingw-w64) — см. «Сборка»

## Сборка

### MSVC

Откройте папку `test` в VS Code и нажмите `Ctrl+Shift+B`
(задача по умолчанию — **build (Release x64)**).

Доступные задачи (`Terminal → Run Build Task`):

- `build (Release x64)`
- `build (Release x86)`
- `rebuild (Release x64)`
- `rebuild (Release x86)`
- `clean (Release x64)`
- `clean (Release x86)`

Сборка из терминала:

```powershell
& "C:\Program Files (x86)\Microsoft Visual Studio\2019\Community\MSBuild\Current\Bin\MSBuild.exe" `
  .\test.vcxproj /p:Configuration=Release /p:Platform=x64 /m
```

Для x86 замените `Platform=x64` на `Platform=Win32`.

Результат MSVC-сборки — `.tmp\test\x64\test.exe` (или `.tmp\test\x86\test.exe`)
и копия `bin\x64\test.exe` (или `bin\x86\test.exe`).

Если открыт дамп, использующий тот же `.pdb`, сборка в `.tmp\test\` упадёт с
`LNK1201`. В этом случае собирайте в отдельный каталог:

```powershell
& "C:\Program Files (x86)\Microsoft Visual Studio\2019\Community\MSBuild\Current\Bin\MSBuild.exe" `
  .\test.vcxproj /p:Configuration=Release /p:Platform=x64 `
  /p:OutDir=.\build_sig\x64\ /p:IntDir=.\build_sig\obj\x64\ /m
```

### w64devkit (MinGW-w64)

Тест собирается и портативным [w64devkit](https://github.com/skeeto/w64devkit).
Полных путей в конфигурации нет: компилятор ищется по имени в `Path`, а
исходник и результат заданы относительно корня проекта.

В примерах devkit распакован в `C:\programs\w64devkit`; при другом
расположении подставьте свой путь. В `Path` достаточно добавить каталог
`bin`: в нём лежат `g++` (x64), `i686-w64-mingw32-g++` (x86) и остальные
утилиты.

Добавить в пользовательский `Path`:

1. `Win+R`, выполнить `rundll32 sysdm.cpl,EditEnvironmentVariables`.
2. В верхнем списке выбрать `Path` → **Изменить** → **Создать** и вписать
   `C:\programs\w64devkit\bin`.
3. Подтвердить во всех окнах и перезапустить VS Code: процесс получает
   `Path` при старте, поэтому уже открытые окна и терминалы новый путь не
   увидят.

То же из PowerShell — меняется только пользовательский `Path`, системный не
затрагивается:

```powershell
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
[Environment]::SetEnvironmentVariable(
    'Path', "$userPath;C:\programs\w64devkit\bin", 'User')
```

Для текущего окна терминала:

```powershell
$env:Path = "C:\programs\w64devkit\bin;$env:Path"
```

Проверка:

```powershell
g++ --version
i686-w64-mingw32-g++ --version
```

В VS Code (`Terminal → Run Build Task`) добавлены задачи:

- `build w64devkit (Release x64)`
- `build w64devkit (Release x86)`

Они запускают `build-w64devkit.cmd` по относительному пути из корня проекта.
Скрипт сам создаёт каталоги, берёт `src\main.cpp` и кладёт `test.exe` в
`..\.tmp\test\<архитектура>\`, а копию — в `bin\<архитектура>\test.exe`;
компилятор вызывается по имени из `Path`.

Из терминала:

```powershell
.\build-w64devkit.cmd x64
.\build-w64devkit.cmd x86
```

Результат:

- `.tmp\test\x64\test.exe` и `bin\x64\test.exe`
- `.tmp\test\x86\test.exe` и `bin\x86\test.exe`

Скрипт всегда собирает переносимый бинарь под XP:

- `-static -static-libgcc -static-libstdc++` — libstdc++, libgcc и
  winpthread попадают внутрь exe. Внешних DLL MinGW рядом не нужно.
- `-D_WIN32_WINNT`/`-DWINVER`/`-DNTDDI_VERSION` — x86 нацелен на XP
  (NT 5.1), x64 — на XP x64 Edition (NT 5.2).
- `-Wl,--major-subsystem-version`/`--minor-subsystem-version` — версия
  подсистемы в PE-заголовке тоже 5.1 и 5.2, иначе загрузчик XP откажется
  запускать образ.
- `-municode` — точка входа для `wmain`.

Проверить, что рантайм действительно статический:

```powershell
objdump -p .\bin\x86\test.exe |
    Select-String 'DLL Name'
```

В импорте должны остаться только системные библиотеки:

```text
    DLL Name: dbghelp.dll
    DLL Name: KERNEL32.dll
    DLL Name: msvcrt.dll
```

`dbghelp.dll` — не рантайм MinGW, а системная библиотека для записи дампа.
На XP её версия старая, поэтому рядом с exe нужно положить совместимый
`dbghelp.dll` (см. «Совместимость с Windows XP»).

Другие особенности:

- PDB не создаётся (отладочная информация в exe не встраивается).
- `std::list` и `std::map` используют раскладку libstdc++, а не MSVC,
  поэтому команды `list`/`tree` из `js/walk.js` на таких дампах не
  рассчитаны. Разбор куч (`heap`) от компилятора не зависит.
- x86-сборка требует SSE2 (как и весь x86-комплект w64devkit). Сам
  x64-комплект w64devkit запускается на Windows 7 и новее — это ограничение
  инструментов, а не собранного exe.

## Запуск и отладка

- `F5` → выбор конфигурации **Release test (x64)** или **Release test (x86)**
  (используются MSVC-сборки из `launch.json`).
- Готовые MSVC-бинарники:
  - `.tmp\test\x64\test.exe` (копия — `bin\x64\test.exe`)
  - `.tmp\test\x86\test.exe` (копия — `bin\x86\test.exe`)
- Готовые w64devkit-бинарники (запуск из терминала):
  - `.tmp\test\x64\test.exe` (копия — `bin\x64\test.exe`)
  - `.tmp\test\x86\test.exe` (копия — `bin\x86\test.exe`)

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
