# test

C++-проект для Visual Studio Code на MSVC + MSBuild: заполняет контейнеры,
создаёт набор куч разного вида, после чего сам пишет полный дамп памяти
процесса. Дампы нужны для проверки скриптов анализа памяти (`js/walk.js`).

## Поведение

1. Добавляет 16 элементов с сигнатурой `0xFEDCBA00 | i` в `std::list<std::uint32_t>`.
2. Добавляет 16 элементов в `std::map<std::uint32_t, std::shared_ptr<std::wstring>>`
   (стандартное дерево C++), ключи — те же сигнатуры `0xFEDCBA00 | i`.
3. Создаёт кучи, покрывающие разные варианты, которые встречаются в дампах:
   - обычная куча `HeapCreate(0, 0, 0)`;
   - куча с `HEAP_NO_SERIALIZE`;
   - куча с `HEAP_GENERATE_EXCEPTIONS`;
   - куча с принудительно включённым LFH (`HeapSetInformation`);
   - куча с собственными `reserve`/`commit` (0x100000 / 0x10000);
   - 20 однотипных куч — суммарно больше 16, из-за чего ntdll
     переаллоцирует массив `PEB.ProcessHeaps`.
   Каждая куча наполняется блоками разных размеров (включая один крупный
   на 0x40000), чтобы появились сегменты, а не только пустые заголовки.
4. Вызывает `MiniDumpWriteDump` для собственного процесса.
5. Сохраняет дамп в текущую рабочую папку:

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
получается крупным (~25 МБ для этой программы).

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
