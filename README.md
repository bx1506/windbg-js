# windbg-js

Набор инструментов для WinDbg/cdb и WinDbgX: расширения, JavaScript-скрипты и
генератор тестовых дампов памяти.

## Проекты

| Папка | Назначение | Документация |
|---|---|---|
| [`dumpinfo/`](dumpinfo/README.md) | WinDbg/cdb extension `dumpinfo.dll`: данные user-mode minidump без символов ntdll/PDB | [`dumpinfo/README.md`](dumpinfo/README.md), [`dumpinfo/doc/dumpinfo.md`](dumpinfo/doc/dumpinfo.md) |
| [`memview/`](memview/README.md) | UI-расширение WinDbgX «Memory Viewer»: просмотр памяти указателями, значениями и строками | [`memview/README.md`](memview/README.md) |
| [`js/`](js/README.md) | JavaScript-скрипты для WinDbg/cdb: `walk.js` (контейнеры, хипы, карта памяти, поиск, `dumpinfo`) | [`js/README.md`](js/README.md), [`js/AGENTS.md`](js/AGENTS.md) |
| [`test/`](test/README.md) | C++-проект, создающий тестовые дампы памяти с контейнерами и разными видами куч | [`test/README.md`](test/README.md) |

Правила для AI-агентов, общие для всего репозитория, — в [`AGENTS.md`](AGENTS.md).
Правила и детали по JS-скриптам — в [`js/AGENTS.md`](js/AGENTS.md).

## Структура репозитория

```text
windbg-js/
├─ dumpinfo/       WinDbg/cdb extension dumpinfo.dll
│  ├─ bin/         готовые Release-DLL по архитектурам (x64, x86, arm64)
│  ├─ doc/         спецификация протокола dumpinfo
│  └─ src/
├─ memview/        UI-расширение WinDbgX «Memory Viewer»
│  ├─ bin/         готовая Release-DLL
│  └─ src/
├─ js/             JavaScript-скрипты WinDbg/cdb
│  ├─ walk.js
│  ├─ README.md    описание и использование скриптов
│  └─ AGENTS.md    детали API, устройство команд, известные грабли
├─ test/           генератор тестовых дампов
│  ├─ assets/      тестовый дамп (dump.7z)
│  ├─ bin/         готовые Release-exe (x64, x86)
│  └─ src/
└─ .tmp/           временные файлы сборки (игнорируется git)
```

## Сборка

Все проекты собираются только в конфигурации `Release`.

- Промежуточные и выходные файлы сборки складываются в `.tmp/<проект>/`
  (каталог игнорируется git).
- После сборки готовые Release-бинари копируются в `bin/` внутри проекта:
  - `dumpinfo` — `.tmp/dumpinfo/<arch>/` → `dumpinfo/bin/<arch>/dumpinfo.dll`;
  - `memview` — `.tmp/memview/` → `memview/bin/WinDbgMemViewer.dll`;
  - `test` — `.tmp/test/<arch>/` → `test/bin/<arch>/test.exe`;
  - `js` не собирается.

Команды и требования к окружению для каждого проекта — в его README.

## Лицензия

MIT, см. [LICENSE](LICENSE).
