# AGENTS.md — скрипты для WinDbg

Правила и накопленные знания по JS-скриптам для WinDbg/cdb.

## Файлы

- Скрипты: `js\`.
- `walk.js` — обход `std::list` и `std::map`, команды `list`, `tree`, `heap`.
- Комментарии в коде — на русском.
- Не коммить без явного указания пользователя.

## Два провайдера JS

Скрипт должен работать в обоих:

1. **WinDbg из Microsoft Store** (проверено `1.2612.1001.0`) — новый
   провайдер, есть `BigInt`.
2. **cdb/windbg из Windows SDK** (проверено `10.0.22621.755`) — старый
   провайдер Chakra, `BigInt` **отсутствует**.

Единственное отличие, влияющее на скрипт, — `BigInt`. Всё остальное
проверено и работает в обоих: `Set`, `Map`, `Symbol`, `JSON`, `Promise`,
`String.repeat`, `String.padStart`, `Array.from`, `Object.assign`,
`Array.map`, `String.trim`, regex, `Date.now`, `for...of` по
`ExecuteCommand`, `const`/`let`/arrow-функции.

`Int64` в рантайме устроен минимально: `getHighPart()`, `getLowPart()`,
`add()`, `subtract()`, `compareTo()`, `toString(radix)`. Методов `isNull()`
и `equals()` нет; `asNumber()` для адресов не использовать.

Поэтому `BigInt` — только через feature-detection:

```js
var HAS_BIGINT = typeof BigInt === "function";
var BIGINT_32 = HAS_BIGINT ? BigInt(32) : null;
```

Fallback — hex-строка (`Int64.toString(16)`), точность сохраняется.

## Где смотреть API

- Store-версия:
  `C:\Program Files\WindowsApps\Microsoft.WinDbg_<version>_x64__8wekyb3d8bbwe\x86\winext\JsProvider.d.ts`
  (для x64-контекста — `...\amd64\winext\JsProvider.d.ts`).
- SDK-версия:
  `C:\Program Files (x86)\Windows Kits\10\Debuggers\x64\winext\JsProvider.d.ts`
  (и `...\x86\winext\JsProvider.d.ts`).
- **Важно:** `.d.ts` из SDK неполный. В нём нет `Attributes` у сессии,
  `DebuggerInformation`, `Utility.Control`, но в рантайме всё это есть
  (проверено). Отсутствие в `.d.ts` ≠ отсутствие в рантайме.

## Загрузка и вызов

```text
.scriptload <репозиторий>\js\walk.js
dx @$scriptContents.cmd("list 0x015306c8")
```

- После правки файла: `.scriptunload <путь>`, затем `.scriptload <путь>`.
  Иначе выполняется старая версия.
- `.scriptunload` несуществующего пути даёт `Unable to find script` —
  безвредно, следующий `.scriptload` выполняется.
- `dx cmd(...)` не работает. Только `dx @$scriptContents.cmd(...)` или
  `dx Debugger.State.Scripts.<name>.Contents.cmd(...)`.
- `host.*` доступен только внутри скрипта и `dx`, не в произвольном JS.
- Строковые аргументы в `dx` — в кавычках. Поддерживай обе формы:
  `cmd("list 0x...")` и `cmd("list", "0x...")`.
- В cdb команду с `@$scriptContents` надёжнее подавать через `-cf <файл>`,
  а не `-c "<строка>"`: PowerShell и кавычки могут испортить `$`.

## Типы и адреса

- Адреса — `Int64`, не `Number`. Выше `2^53` `Number` теряет точность.
- `host.parseInt64(str, radix)` — разбор в `Int64`.
- `Int64`: `toString(16)`, `getHighPart()`, `getLowPart()`, `add()`,
  `subtract()` — работают в обоих провайдерах.
- `Int64.asNumber()` бросает исключение при потере точности — для адресов
  не использовать.
- `readMemoryValues` на **x86 возвращает `Number`**, на **x64 — `Int64`**.
  Нормализуй в `Int64` перед `getHighPart()`/`getLowPart()`/`add()`.
- `Set`/`Map` с ключами-`Int64` в старом провайдере сравнивают по значению
  (проверено), но опираться на это не надо: ключ — `BigInt` или hex-строка.

## host API

- Размер указателя: `host.currentSession.Attributes.Machine.PointerSize`
  (x64 → 8, x86 → 4). Есть в обоих провайдерах, fallback не нужен.
- Не использовать `sizeof(void*)` и `host.evaluateExpression` для типов:
  это привязывает скрипт к символам.
- В общих командах не использовать `getModuleSymbol*`, `test!...`,
  `sizeof(...)`.
- `host.memory.readMemoryValues(addr, count, size)` — основное чтение.
  Чтение N элементов одним вызовом и чтение 1 байта работают.
- `host.namespace.Debugger.Utility.Control.ExecuteCommand(cmd)` —
  выполнение команды WinDbg. Возвращает **итератор**: у него нет `.length`,
  поэтому только `for...of`, без доступа по индексу.
- Через `ExecuteCommand` не выполнять команды, меняющие состояние
  отладчика (`g`, `p`, `t`, `bc`, `.detach`, `.restart` и т.п.).

## Архитектура команд

Все команды — через `commandTable`:

```js
var commandTable = {
    name: {
        usage: 'name <arg> [-v] [-n count]',
        flags: {
            '-v': 'verbose',                    // булев флаг
            '-n': { name: 'limit', parse: parseLimit }  // флаг со значением
        },
        attrs: [
            { name: 'node', parse: parseAddress, required: true },
            { name: 'offset', parse: parseOffset, required: false }
        ],
        run: runName
    }
};
```

- `cmd()` — единая точка входа: первый параметр — имя команды, дальше
  позиционные атрибуты.
- `splitFlags` отделяет флаги от позиционных атрибутов в любой позиции.
- `parseAttributes` разбирает позиционные атрибуты по описанию.
- Ошибки разбора (неизвестная команда, лишние/недостающие атрибуты, плохой
  адрес) выводятся текстом, команда не выполняется.

### Формат чисел

- По умолчанию **hex**: `10` = `0x10`, `15` = `0x15`.
- Десятичные — с префиксом `0n`: `0n15` = 15, `0n21` = 21.
- Адреса принимаются с `0x` и без.
- Знаковые смещения: `-4`, `+0x10`, `-0n4`.
- Лимит (`-n`) — только положительное целое.

## Защита от зацикливания

- Обязательна для любого обхода связных структур.
- Ключ адреса: `BigInt` из high/low частей, при отсутствии `BigInt` —
  hex-строка.
- Не `Number` (теряет точность) и не `Int64`-объект как ключ.
- Для вывода адреса — `Int64.toString(16)`.

## walk.js: команда list

```text
list <node> [nextOffset] [prevOffset] [-v] [-n count] [-c command]
```

- Без необязательных параметров — односвязный обход, `nextOffset = 0`.
- Один параметр — `nextOffset`. Два — двусвязный режим: `prevOffset`
  задаёт поле `prev`, связи проверяются.
- Обход идёт по `*(node + nextOffset)` до возврата к стартовому узлу.
  Стартовать можно с любой ноды.
- `-v`:
  - односвязный — адрес на строку;
  - двусвязный — `prev -> [node] -> next`.
- Ошибки (обрыв связи `prev`/`_Parent`, нечитаемая память, цикл) печатаются
  всегда, в любом режиме, независимо от `-v`.
- `-n` — максимум нод; при усечении `size: > 0x<hex> (<dec>)`.
- `-c` — последний параметр, весь остаток строки — команда WinDbg для каждой
  ноды. `%x` заменяется на hex-адрес ноды, все вхождения.
- Ошибки чтения завершают обход. Счётчик увеличивается только после
  успешного чтения — узел, на котором упало чтение, в размер не входит.
- `size` печатается всегда в формате `size: 0x<hex> (<dec>)`.

## walk.js: команда tree

```text
tree <node> [-v] [-n count] [-c command]
```

- Обход `std::map` (красно-чёрное дерево) в порядке Left, Self, Right —
  совпадает с сортировкой ключей.
- Раскладка узла не зависит от типа значения:
  - `_Left` +0;
  - `_Parent` +`PointerSize`;
  - `_Right` +2×`PointerSize`;
  - `_Color` +3×`PointerSize`;
  - `_Isnil` +3×`PointerSize`+1.
- `_Left`, `_Parent`, `_Right` читаются одним вызовом
  `readMemoryValues(node, 3, PointerSize)` — проверка `_Parent` не добавляет
  обращений к памяти.
- Без `-n`: подъём по `_Parent` до головного узла (head), корень берётся как
  `head->_Parent`, обходится всё дерево. Head находится из любой ноды
  валидного дерева.
- С `-n`: поиск head выключен, обход идёт от указанного узла, не более
  `count` элементов. Это позволяет смотреть поддерево.
- Sentinel (`_Isnil != 0`) пропускается. Проверять `_Isnil` нужно **до**
  добавления адреса в `Set`, иначе sentinel ложно детектится как цикл.
- Проверки целостности:
  - `_Parent` ребёнка против ожидаемого родителя;
  - `head->_Left` против первого in-order узла;
  - `head->_Right` против последнего in-order узла.
  Ошибки печатаются, обход не прерывают.
- `head:` печатается только при поиске head (без `-n`).
- `size:` печатается всегда.

## walk.js: команда heap

```text
heap [-v] [-n count]
```

- Перечисляет хипы процесса без `!heap`, напрямую по структурам ntdll.
- Источник данных — PEB: массив `ProcessHeaps` на `NumberOfHeaps` указателей
  (то же содержимое, что `ntdll!RtlpProcessHeapsListBuffer`).
- Адрес PEB берётся командой `? @$peb`: `host.evaluateExpression` не
  понимает `@$`-псевдорегистры (`Expected expression at '@$peb'`).
  `?` только вычисляет выражение и состояние отладчика не меняет.
- Смещения полей ntdll читаются через `host.getModuleType`:
  - `_PEB`: `NumberOfHeaps`, `MaximumNumberOfHeaps`, `ProcessHeaps`;
  - `_HEAP`: `Signature`.
  Если символов ntdll нет, используются значения по умолчанию
  (x64 / x86): `NumberOfHeaps` 0xE8 / 0x88, `MaximumNumberOfHeaps`
  0xEC / 0x8C, `ProcessHeaps` 0xF0 / 0x90, `_HEAP.Signature` 0x98 / 0x60.
- Каждый хип проверяется по `_HEAP.Signature` == `0xEEFFEEFF`. Несовпадение
  и нечитаемая память печатаются всегда, обход не прерывают. Ошибка
  относится к записи, поэтому в `size` хип всё равно входит.
- Защита от мусора в PEB: количество обрезается по `MaximumNumberOfHeaps`
  и по твёрдому пределу `MAX_HEAPS` (0x1000), при обрезке печатается
  `broken heap count: ...`.
- `-v` — адрес каждого хипа; без `-v` печатается только `size:`.
- `-n` работает как в `list`. Ошибки чтения PEB/массива завершают
  команду с `size: 0x0 (0)`.
- Проверено на x64 и x86 дампах: 4 и 3 хипа, все с валидной сигнатурой.

### Как работает GetProcessHeaps (дизасм 17763)

`kernel32!GetProcessHeaps` → `kernelbase!GetProcessHeaps` (просто
`jmp qword ptr [__imp_RtlGetProcessHeaps]`) → `ntdll!RtlGetProcessHeaps`,
который вызывает `ntdll!RtlpEnumProcessHeaps(callback, ctx, 2)`.

`RtlpEnumProcessHeaps` перебирает **три** источника, а не один:

1. `PEB->ProcessHeaps[0 .. NumberOfHeaps-1]`;
2. `RtlpProtectedHeapsList[0 .. RtlpNumberOfProtectedHeaps-1]` (при флаге 2);
3. `RtlpHpHeapManager.MetadataHeaps[i].Heap`, `i = 0..2`, null пропускается.

Колбэк `RtlGetProcessHeapsCallback` дедупликацией не занимается — просто
пишет в буфер и увеличивает счётчик.

Сейчас `heap` реализует **только первый источник**. Этого мало: PEB-список
не является полным (см. ниже), поэтому команду нужно доработать до трёх
источников с дедупликацией.

### Почему PEB-список неполный

`RtlCreateHeap` в конце создания вызывает
`RtlpMoveHeapBetweenLists(heap, 0, 1, 0)`, что приводит к
`RtlpAddHeapToUnprotectedList`:

```text
mov eax,dword ptr [rbx+0E8h]      ; PEB.NumberOfHeaps
mov rax,qword ptr [rbx+0F0h]      ; PEB.ProcessHeaps
mov qword ptr [rax+rcx*8],rsi     ; ProcessHeaps[i] = heap
inc eax / mov [rbx+0E8h],eax      ; NumberOfHeaps++
```

При заполнении массив переаллоцируется вдвое больше и копируется. Обратная
операция `RtlpRemoveHeapFromUnprotectedList` удаляет элемент, **сдвигает**
остальные и уменьшает `NumberOfHeaps`. Поэтому `NumberOfHeaps` может быть
меньше числа живых куч: список — это массив с индексом на кучу.

Индекс кучи в массиве — `_HEAP.ProcessHeapsListIndex` (+0xD0 в обоих
провайдерах); у protected-куч индекс хранится в +0x1C. На дампе 17763
у 4 куч индексы 1, 2, 3, 4 — ровно позиции в `PEB->ProcessHeaps`.

### Смещения для остальных источников (17763)

- `RtlpProtectedHeapsList` (символ): x64 `0x7ffb41e9fa78`, x86 `0x7765e78c`;
  счётчик `RtlpNumberOfProtectedHeaps` — x64 `0x7ffb41ea6078`,
  x86 `0x776614e4`. Оба символа есть в обоих провайдерах.
- `RtlpHpHeapManager` (символ), `MetadataHeaps` внутри
  `_RTLP_HP_HEAP_MANAGER`: +0x3090 (x64), +0x1C44 (x86); элемент
  `_RTLP_HP_METADATA_HEAP_CTX` — 0x10 (x64) / 0x8 (x86), поле `Heap` +0.
- `_SEGMENT_HEAP.Signature` — +0x08; у обычных куч `_HEAP.Signature`
  0xEEFFEEFF. Проверять сигнатуру нужно по типу кучи, иначе metadata-кучи
  будут помечены как битые.

На дампе 17763 protected-куч нет (счётчик 0), все `MetadataHeaps` — null,
поэтому результаты PEB-обхода и `!heap -s` совпали (4 адреса).

## std::list в MSVC

- Узел: `_Next` +0, `_Prev` +`PointerSize`, `_Myval` +2×`PointerSize`.
- `PointerSize`: x86 — 4, x64 — 8.
- `&*end()` — головной узел (sentinel).
- В универсальном обходе sentinel не отфильтровывается: команда не знает
  тип списка, поэтому для `std::list` он попадает в вывод.

## std::map в MSVC

- Head (sentinel) хранит якоря: `_Left` — минимальный элемент,
  `_Right` — максимальный, `_Parent` — корень.
- Для пустого дерева `head->_Parent == head`.

## Вывод `-c`

- Первая строка: `<column> | <вывод команды>`.
- Продолжения выравниваются пробелами: `column.length + 1` пробелов, затем
  `| `. Так второй `|` стоит ровно под первым.
- Без `-v` первой колонки нет, поэтому продолжения идут **без** префикса
  ` | `.
- Пустой вывод команды в `-v` завершается переводом строки, чтобы адрес не
  склеивался со следующим.

## Известные грабли

- `for...of` по `ExecuteCommand` работает; замена на индексный цикл ломает
  вывод (`.length` — `undefined`).
- Не передавать `BigInt` туда, где ожидается `Int64` (и наоборот): это была
  реальная ошибка при проверке якорей head.
- `size` не должен учитывать узел, который не удалось прочитать.
- `.opendump` в текущей конфигурации запрещён
  (`SECURE: Operation disallowed`). Не искать обходные пути.

## Проверка изменений

Прямой прогон через cdb из SDK — самый быстрый способ проверить оба
провайдера:

```powershell
$cdb = "C:\Program Files (x86)\Windows Kits\10\Debuggers\x64\cdb.exe"
# файл с командами: .scriptload ..., dx @$scriptContents..., q
& $cdb -z <dump> -y <symbols> -cf <команды.txt>
```

Проверять на x86 и x64 дампах: `list`, `tree`, `-v`, `-n`, `-c`,
двусвязный режим, ошибки чтения, `size` в hex/dec.
