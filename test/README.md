# test

C++-проект для Visual Studio Code на MSVC + MSBuild: заполняет контейнеры,
после чего сам пишет полный дамп памяти процесса.

## Поведение

1. Добавляет 16 элементов с сигнатурой `0xFEDCBA00 | i` в `std::list<std::uint32_t>`.
2. Добавляет 16 элементов в `std::map<std::uint32_t, std::shared_ptr<std::wstring>>`
   (стандартное дерево C++), ключи — те же сигнатуры `0xFEDCBA00 | i`.
3. Сохраняет в глобальные переменные с C-именем:
   - `g_list_first_node` — адрес первого узла списка;
   - `g_list_first_value` — адрес значения первого узла;
   - `g_tree_root_node` — адрес корневого узла дерева.
4. Вызывает `MiniDumpWriteDump` для собственного процесса.
5. Сохраняет дамп в текущую рабочую папку:

```
test-<архитектура>-<PID>.dmp
```

Примеры:

- `test-x64-2280.dmp`
- `test-x86-12252.dmp`

Архитектура в имени определяется на этапе компиляции: `_M_X64` → `x64`,
`_M_IX86` → `x86`. PID берётся через `GetCurrentProcessId()`.
Дамп содержит полную память (`MiniDumpWithFullMemory`), поэтому файл
получается крупным (~19–20 МБ для этой программы).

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

## Запуск и отладка

- `F5` → выбор конфигурации **Debug test (x64)** или **Debug test (x86)**.
- Готовые бинарники:
  - `build\x64\Debug\test.exe`
  - `build\x64\Release\test.exe`
  - `build\Win32\Debug\test.exe`
  - `build\Win32\Release\test.exe`

Дамп создаётся в рабочей папке процесса. При запуске из VS Code это корень
проекта (`${workspaceFolder}`).

## Что смотреть в дампе

Глобальные переменные ищутся без сканирования памяти:

```text
x test!g_list_first_node
x test!g_list_first_value
x test!g_tree_root_node
```

Сигнатуры элементов — `0xFEDCBA00`–`0xFEDCBA0F`; последний байт равен индексу
элемента `i`. Их можно найти поиском:

```text
s -d 0 L?0x7fffffff fedcba00
```
