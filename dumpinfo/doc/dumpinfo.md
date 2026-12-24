# dumpinfo.dll — спецификация данных и команд

Расширение WinDbg/cdb: `dumpinfo.dll`, команда `!dumpinfo`.

Назначение — один раз получить из user-mode minidump (и частично из kernel-дампа/живой сессии)
все данные, которые доступны без символов ntdll/PDB, и отдать их JS-скрипту в компактном
потоковом ASCII-протоколе поверх `ExecuteCommand`.

Документ фиксирует:
- канал и формат передачи;
- систему команд;
- полную карту типов данных и всех полей записей;
- источники данных (потоки дампа, DbgEng, PEB/TEB, PE-заголовки);
- ограничения и рекомендации по использованию из JS.

---

## 1. Канал и кодирование

### 1.1. Канал

JS вызывает расширение так:

```js
var output = host.namespace.Debugger.Utility.Control.ExecuteCommand("!dumpinfo map,modules");
for (var line of output) { ... }
```

Расширение печатает строки через `IDebugControl::Output(DEBUG_OUTPUT_NORMAL, ...)`.
WinDbg JS-провайдер перехватывает вывод команды и возвращает его как перечислимый набор строк.
Вывод не дублируется в консоль/лог (проверено на `!address` из JS).

### 1.2. Кодирование полей

Протокол — **чистый ASCII**, без UTF-8 и любых не-ASCII байтов.
Причина: `IDebugControl::Output(PCSTR)` преобразует байты через текущую ANSI-кодовую
страницу; кириллица/UTF-8 в выводе искажается. Табуляция (0x09) при этом сохраняется
(проверено: `ExecuteCommand` возвращает строку с кодами `... 9 ...`).

Формат строки:

```text
<TAG>[\t<field1>\t<field2>\t...]\n
```

- разделитель полей — один символ табуляции `\t` (0x09);
- конец записи — `\n`;
- запись не может содержать `\t` или `\n` внутри поля;
- пустое поле между табами — пустая строка/пустое значение (для строк);
- `-` — значение отсутствует/недоступно (`null`);
- теги и enum-значения — ASCII, начинаются с `#`.

Типы полей:

| Тип | Обозначение | Формат | Парсинг в JS |
|---|---|---|---|
| адрес/указатель | `hexaddr` | lowercase hex без `0x`, до 64 бит | `host.parseInt64(s, 16)` |
| число/размер/счётчик/маска/ID | `hex` | lowercase hex без `0x`; для signed — two's complement | `parseInt(s, 16)` или `Number("0x"+s)` |
| boolean | `bool` | `0` или `1` | `s === "1"` |
| enum | `enum` | ASCII lowercase (`full`, `rsds`, ...) | `s` |
| строка | `S` | `-` = null; иначе lowercase hex от UTF-16LE code units | декодер `decodeH(s)` |
| список строк | `SList` | `-` = нет/недоступно; иначе `S` через запятую | `s.split(",").map(decodeH)` |
| GUID | `guid` | canonical lowercase `8-4-4-4-12` | как строка |

Декодер `S` в JS:

```js
function decodeH(hex) {
    if (hex === "-") return null;
    var out = "";
    for (var i = 0; i + 3 < hex.length; i += 4) {
        out += String.fromCharCode(parseInt(hex.substr(i, 4), 16));
    }
    return out;
}
```

Почему UTF-16LE hex:
- точно сохраняет любые JS-строки, включая суррогатные пары и не-ASCII;
- не зависит от кодовой страницы консоли/дампа;
- не конфликтует с табами, кавычками, пробелами и запятыми;
- несколько строковых значений в одной строке протокола передаются несколькими
  отдельными полями `S` (или полем `SList` для списков).

---

## 2. Общая структура вывода

Любая успешная команда печатает:

```text
#DUMPINFO\t1\t<requested_sections>
#CAP\t...
#ENV\t...
... записи запрошенных секций ...
#END\t<record_count>\t<crc32>
```

- `#DUMPINFO` — первая строка, версия формата `1`, нормализованный список секций
  (например `map,modules` или `all`).
- `#CAP` и `#ENV` печатаются **всегда**, независимо от секций: это дешёвые метаданные,
  нужные JS для интерпретации остальных записей.
- Записи секций идут в каноническом порядке:
  `info`, `process`, `threads`, `modules`, `map`, `extras`, `handles` — независимо от
  порядка секций в аргументе.
- `#END` содержит число записей между `#DUMPINFO` и `#END` (включая `#CAP`, `#ENV`,
  все записи секций и `#WARN`) и CRC-32/IEEE (полином `0xEDB88320`) по ASCII-байтам
  этих строк, каждая строка учитывается вместе с завершающим `\n`. Проверка CRC в JS
  необязательна, но поле `record_count` желательно проверять.
- При фатальной ошибке (неверные аргументы, внутренняя ошибка) печатается `#ERROR`
  и команда завершается без `#END`.
- `#WARN` — не фатальное предупреждение (часть данных недоступна); не отменяет `#END`.

---

## 3. Система команд

Одна команда — одна точка входа. Нет отдельных команд для адресов/потоков/модулей:
всё, что требует множественных вызовов DbgEng или чтения памяти, собирается пакетно
за один вызов команды.

```text
!dumpinfo [sections]
```

- `sections` — список секций через запятую:
  `info`, `process`, `threads`, `modules`, `map`, `extras`, `handles`, `all`.
- Без аргумента — `info`.
- `all` = все секции (`info,process,threads,modules,map,extras,handles`); нельзя
  комбинировать с другими именами.
- Несколько секций можно запросить одной командой: `!dumpinfo map,modules,threads,process`.
  Все секции одного вызова используют общий контекст: файл дампа открывается один раз,
  потоки/заголовки читаются один раз, распознанные сущности переиспользуются.

Примеры:

```text
!dumpinfo
!dumpinfo info
!dumpinfo map
!dumpinfo map,modules,threads,process
!dumpinfo map,process,modules,threads,info
!dumpinfo all
```

Почему команда одна и секции — параметры:
- нет дублирующих команд с пересекающейся логикой;
- JS может получить нужный срез одним вызовом `ExecuteCommand`;
- дорогие пакетные операции (обход регионов/потоков/модулей/PEB, восстановление
  limited-карты) всегда выполняются внутри одной команды, а не циклом JS-вызовов;
- `all` не является отдельным источником данных — это тот же набор записей.

Рекомендуемые наборы для скрипта:

| Задача JS | Секции |
|---|---|
| Первичная карта памяти для `mm`/`s` + классификация | `map,modules,threads,process,info` (или `all`, если нужны extras) |
| Только диапазоны для `s` | `map` |
| Итоговая сводка/счётчики | `info` |
| `heap`: окружение, PEB/кучи, сохранённые страницы | `process,info,map` (+ `modules`, если нужна классификация) |
| Один раз всё | `all` |

---

## 4. Общие записи

### 4.1. `#DUMPINFO`

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `version` | hex | версия формата протокола, сейчас `1` |
| 2 | `sections` | enum-list | нормализованный список секций через запятую: `info`, `map`, ... или `all` |

### 4.2. `#CAP` — доступность источников данных

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `stream_mask` | hex64 | битовая маска присутствующих потоков minidump: бит `n` = поток с типом `n` (0..63) |
| 2 | `meminfo` | bool | есть и разобран `MemoryInfoListStream` (16) |
| 3 | `mem64` | bool | есть `Memory64ListStream` (9) |
| 4 | `memlist` | bool | есть `MemoryListStream` (5) |
| 5 | `threads` | bool | есть `ThreadListStream` (3) или `ThreadExListStream` (8) |
| 6 | `thread_info` | bool | есть `ThreadInfoListStream` (17) |
| 7 | `thread_names` | bool | есть `ThreadNamesStream` (24) |
| 8 | `modules` | bool | есть `ModuleListStream` (4) или список модулей получен через DbgEng/PEB |
| 9 | `unloaded` | bool | есть `UnloadedModuleListStream` (14) |
| 10 | `misc` | bool | есть `MiscInfoStream` (15) |
| 11 | `sysmem` | bool | есть `SystemMemoryInfoStream` (21) |
| 12 | `vm_counters` | bool | есть `ProcessVmCountersStream` (22) |
| 13 | `exception` | bool | есть `ExceptionStream` (6) |
| 14 | `handles` | bool | есть `HandleDataStream` (12) |
| 15 | `comment` | bool | есть `CommentStreamA`/`CommentStreamW` (10/11) |
| 16 | `func_tables` | bool | есть `FunctionTableStream` (13) |
| 17 | `file_rva` | bool | расширение может читать произвольные RVA из файла дампа (путь получен через `GetDumpFileWide`) |
| 18 | `peb_ok` | bool | PEB успешно прочитан из памяти по TEB/PEB-цепочке |
| 19 | `system` | bool | `SystemInfoStream` (7) прочитан |

Если `file_rva = 0` (файл дампа недоступен для прямого чтения), потоки читаются через
`IDebugAdvanced2::Request(7)`, а поля, требующие произвольного RVA (имена/PDB из
ModuleListStream, CSD-строка, ThreadNames, комментарий и т.п.), заполняются `-` либо
по возможности берутся из DbgEng/памяти.

### 4.3. `#ENV` — окружение и архитектура

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `debuggee_class` | hex | DbgEng `GetDebuggeeType` class (`1` kernel, `2` user) |
| 2 | `debuggee_qual` | hex | DbgEng qualifier |
| 3 | `processor_machine` | hex | эффективная архитектура/машина (например `8664`, `14c`, `aa64`) |
| 4 | `ptr_size` | hex | размер указателя цели: `4` или `8` |
| 5 | `page_size` | hex | размер страницы (из `SystemMemoryInfo`, иначе DbgEng/4096) |
| 6 | `is_user_mode` | bool | `debuggee_class == 2` |
| 7 | `is_64` | bool | `ptr_size == 8` |
| 8 | `os_major` | hex | версия ОС: major |
| 9 | `os_minor` | hex | версия ОС: minor |
| 10 | `os_build` | hex | версия ОС: build |

### 4.4. `#WARN`, `#ERROR`, `#END`

`#WARN`:

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `code` | enum | `pe`, `peb`, `file_rva`, `stream`, `rva`, `thread`, `module`, ... |
| 2 | `detail_hex` | S | текстовое пояснение |

`#ERROR`:

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `code` | enum | `ARGS`, `INTERNAL`, `TARGET`, ... |
| 2 | `detail_hex` | S | текст ошибки |

`#END`:

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `record_count` | hex | число записей между `#DUMPINFO` и `#END` |
| 2 | `crc32` | hex32 | CRC-32/IEEE строк между `#DUMPINFO` и `#END` (включая `\n`) |

---

## 5. Секция `info`

Источники: потоки 7 (SystemInfo), 15 (MiscInfo), 21 (SystemMemoryInfo), 22
(ProcessVmCounters); DbgEng `IDebugSystemObjects4`, `IDebugControl`.

### 5.1. `#SYS` — `SystemInfoStream` (7)

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `arch` | hex | `ProcessorArchitecture` |
| 2 | `level` | hex | `ProcessorLevel` |
| 3 | `revision` | hex | `ProcessorRevision` |
| 4 | `cpu_count` | hex | `NumberOfProcessors` |
| 5 | `product_type` | hex | `ProductType` |
| 6 | `major` | hex | `MajorVersion` |
| 7 | `minor` | hex | `MinorVersion` |
| 8 | `build` | hex | `BuildNumber` |
| 9 | `platform_id` | hex | `PlatformId` |
| 10 | `csd_hex` | S | строка `CSDVersion` по `CSDVersionRva` (`-` если недоступна) |
| 11 | `suite_mask` | hex | `SuiteMask` |
| 12 | `cpu_info_hex` | hex | сырые байты union `CPU_INFORMATION` |

### 5.2. `#MISC` — `MiscInfoStream` (15)

Поля, отсутствующие в конкретной версии `MINIDUMP_MISC_INFO` (2/3/4/5), выводятся как `-`.

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `size` | hex | `SizeOfInfo` |
| 2 | `flags` | hex | `Flags1` |
| 3 | `pid` | hex | `ProcessId` |
| 4 | `create_time` | hex | `ProcessCreateTime` (Unix time) |
| 5 | `user_time` | hex | `ProcessUserTime` |
| 6 | `kernel_time` | hex | `ProcessKernelTime` |
| 7 | `max_mhz` | hex | `ProcessorMaxMhz` |
| 8 | `current_mhz` | hex | `ProcessorCurrentMhz` |
| 9 | `mhz_limit` | hex | `ProcessorMhzLimit` |
| 10 | `max_idle_state` | hex | `ProcessorMaxIdleState` |
| 11 | `current_idle_state` | hex | `ProcessorCurrentIdleState` |
| 12 | `integrity_level` | hex | `ProcessIntegrityLevel` |
| 13 | `execute_flags` | hex | `ProcessExecuteFlags` |
| 14 | `protected_process` | hex | `ProtectedProcess` |
| 15 | `timezone_id` | hex | `TimeZoneId` |
| 16 | `tz_bias` | hex | `TIME_ZONE_INFORMATION.Bias` (two's complement) |
| 17 | `tz_std_name_hex` | S | `StandardName` |
| 18 | `tz_day_name_hex` | S | `DaylightName` |
| 19 | `build_string_hex` | S | `BuildString` (MiscInfo4+) |
| 20 | `dbg_build_string_hex` | S | `DbgBldStr` (MiscInfo4+) |
| 21 | `process_cookie` | hex | `ProcessCookie` (MiscInfo5), иначе `-` |

### 5.3. `#SYSMEM*` — `SystemMemoryInfoStream` (21)

Заголовок (один раз, если поток есть):

`#SYSMEM`:

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `revision` | hex | `Revision` |
| 2 | `flags` | hex | `Flags` |
| 3 | `size` | hex | размер потока в байтах |

`#SYSMEM_BASIC` — `MINIDUMP_SYSTEM_BASIC_INFORMATION`:

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `timer_resolution` | hex | `TimerResolution` |
| 2 | `page_size` | hex | `PageSize` |
| 3 | `physical_pages` | hex | `NumberOfPhysicalPages` |
| 4 | `lowest_phys_page` | hex | `LowestPhysicalPageNumber` |
| 5 | `highest_phys_page` | hex | `HighestPhysicalPageNumber` |
| 6 | `allocation_granularity` | hex | `AllocationGranularity` |
| 7 | `min_user_addr` | hexaddr | `MinimumUserModeAddress` |
| 8 | `max_user_addr` | hexaddr | `MaximumUserModeAddress` |
| 9 | `active_affinity` | hex64 | `ActiveProcessorsAffinityMask` |
| 10 | `processor_count` | hex | `NumberOfProcessors` |

`#SYSMEM_FILECACHE` — `MINIDUMP_SYSTEM_FILECACHE_INFORMATION`:

`current_size`, `peak_size`, `page_fault_count`, `min_working_set`, `max_working_set`,
`current_size_transition_pages`, `peak_size_transition_pages`, `transition_repurpose_count`,
`flags` (все `hex`).

`#SYSMEM_BASICPERF` — `MINIDUMP_SYSTEM_BASIC_PERFORMANCE_INFORMATION`:

`available_pages`, `committed_pages`, `commit_limit`, `peak_commitment` (все `hex`).

`#SYSMEM_PERF` — `MINIDUMP_SYSTEM_PERFORMANCE_INFORMATION` / `_2`, поля в порядке
структуры (все `hex`; отсутствующие в `_1` хвостовые поля — `-`):

```text
idle_process_time, io_read_transfer_count, io_write_transfer_count,
io_other_transfer_count, io_read_operation_count, io_write_operation_count,
io_other_operation_count, available_pages, committed_pages, commit_limit,
peak_commitment, page_fault_count, copy_on_write_count, transition_count,
cache_transition_count, demand_zero_count, page_read_count, page_read_io_count,
cache_read_count, cache_io_count, dirty_pages_write_count, dirty_write_io_count,
mapped_pages_write_count, mapped_write_io_count, paged_pool_pages,
nonpaged_pool_pages, paged_pool_allocs, paged_pool_frees, nonpaged_pool_allocs,
nonpaged_pool_frees, free_system_ptes, resident_system_code_page,
total_system_driver_pages, total_system_code_pages, nonpaged_pool_lookaside_hits,
paged_pool_lookaside_hits, available_paged_pool_pages, resident_system_cache_page,
resident_paged_pool_page, resident_system_driver_page, cc_fast_read_no_wait,
cc_fast_read_wait, cc_fast_read_resource_miss, cc_fast_read_not_possible,
cc_fast_mdl_read_no_wait, cc_fast_mdl_read_wait, cc_fast_mdl_read_resource_miss,
cc_fast_mdl_read_not_possible, cc_map_data_no_wait, cc_map_data_wait,
cc_map_data_no_wait_miss, cc_map_data_wait_miss, cc_pin_mapped_data_count,
cc_pin_read_no_wait, cc_pin_read_wait, cc_pin_read_no_wait_miss,
cc_pin_read_wait_miss, cc_copy_read_no_wait, cc_copy_read_wait,
cc_copy_read_no_wait_miss, cc_copy_read_wait_miss, cc_mdl_read_no_wait,
cc_mdl_read_wait, cc_mdl_read_no_wait_miss, cc_mdl_read_wait_miss,
cc_read_ahead_ios, cc_lazy_write_ios, cc_lazy_write_pages, cc_data_flushes,
cc_data_pages, context_switches, first_level_tb_fills, second_level_tb_fills,
system_calls, cc_total_dirty_pages, cc_dirty_page_threshold,
resident_available_pages, shared_committed_pages,
mdl_pages_allocated, pfn_database_committed_pages,
system_page_table_committed_pages, contiguous_pages_allocated
```

### 5.4. `#VMCNT` — `ProcessVmCountersStream` (22)

Поля, отсутствующие согласно `Flags` (`VIRTUALSIZE`, `EX`, `EX2`, `JOB`), выводятся как `-`.

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `revision` | hex | `Revision` |
| 2 | `flags` | hex | `Flags` |
| 3 | `page_fault_count` | hex | `PageFaultCount` |
| 4 | `peak_working_set` | hex | `PeakWorkingSetSize` |
| 5 | `working_set` | hex | `WorkingSetSize` |
| 6 | `quota_peak_paged_pool` | hex | `QuotaPeakPagedPoolUsage` |
| 7 | `quota_paged_pool` | hex | `QuotaPagedPoolUsage` |
| 8 | `quota_peak_nonpaged_pool` | hex | `QuotaPeakNonPagedPoolUsage` |
| 9 | `quota_nonpaged_pool` | hex | `QuotaNonPagedPoolUsage` |
| 10 | `pagefile_usage` | hex | `PagefileUsage` |
| 11 | `peak_pagefile_usage` | hex | `PeakPagefileUsage` |
| 12 | `peak_virtual_size` | hex | `PeakVirtualSize` (VIRTUALSIZE) |
| 13 | `virtual_size` | hex | `VirtualSize` (VIRTUALSIZE) |
| 14 | `private_usage` | hex | `PrivateUsage` (EX+) |
| 15 | `private_working_set` | hex | `PrivateWorkingSetSize` (EX2+) |
| 16 | `shared_commit_usage` | hex | `SharedCommitUsage` (EX2+) |
| 17 | `job_shared_commit_usage` | hex | `JobSharedCommitUsage` (JOB) |
| 18 | `job_private_commit_usage` | hex | `JobPrivateCommitUsage` (JOB) |
| 19 | `job_peak_private_commit_usage` | hex | `JobPeakPrivateCommitUsage` (JOB) |
| 20 | `job_private_commit_limit` | hex | `JobPrivateCommitLimit` (JOB) |
| 21 | `job_total_commit_limit` | hex | `JobTotalCommitLimit` (JOB) |

### 5.5. `#PROC` — идентификация процесса

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `pid` | hex | PID процесса (MiscInfo/PEB/DbgEng) |
| 2 | `peb` | hexaddr | адрес PEB (`-` если неизвестен) |
| 3 | `handle` | hexaddr | DbgEng process handle (`GetCurrentProcessHandle`, `-` если недоступен) |
| 4 | `exe_name_hex` | S | имя исполняемого файла от DbgEng (`-` если недоступно) |

---

## 6. Секция `process`

Источники: чтение памяти PEB/TEB через DbgEng `ReadVirtual`; смещения — те же
таблицы, что в `js/walk.js` (x86/x64); при отсутствии страницы поле `-`.

### 6.1. `#PEB`

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `peb` | hexaddr | адрес PEB |
| 2 | `image_base` | hexaddr | `PEB.ImageBaseAddress` |
| 3 | `ldr` | hexaddr | `PEB.Ldr` |
| 4 | `process_parameters` | hexaddr | `PEB.ProcessParameters` |
| 5 | `process_heap` | hexaddr | `PEB.ProcessHeap` |
| 6 | `api_set_map` | hexaddr | `PEB.ApiSetMap` |
| 7 | `being_debugged` | bool | `PEB.BeingDebugged` |
| 8 | `nt_global_flag` | hex32 | `PEB.NtGlobalFlag` (x64 `+0xbc`, x86 `+0x68`; `-` если не прочитан) |
| 9 | `os_major` | hex | `PEB.OSMajorVersion` |
| 10 | `os_minor` | hex | `PEB.OSMinorVersion` |
| 11 | `os_build` | hex | `PEB.OSBuildNumber` |
| 12 | `number_of_heaps` | hex | `PEB.NumberOfHeaps` |
| 13 | `process_heaps` | hexaddr | `PEB.ProcessHeaps` (указатель на массив) |

### 6.2. `#HEAP` — кучи из `PEB.ProcessHeaps[]`

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `index` | hex | индекс в массиве |
| 2 | `handle` | hexaddr | адрес кучи |
| 3 | `is_default` | bool | `handle == PEB.ProcessHeap` |

### 6.3. `#PARAM` — `RTL_USER_PROCESS_PARAMETERS`

Строковые поля — `S` (hex UTF-16LE). Поля, недоступные из-за версии ОС/страницы, — `-`.

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `flags` | hex | `Flags` |
| 2 | `debug_flags` | hex | `DebugFlags` |
| 3 | `console_handle` | hexaddr | `ConsoleHandle` |
| 4 | `stdin` | hexaddr | `StandardInput` |
| 5 | `stdout` | hexaddr | `StandardOutput` |
| 6 | `stderr` | hexaddr | `StandardError` |
| 7 | `image_path_hex` | S | `ImagePathName` |
| 8 | `command_line_hex` | S | `CommandLine` |
| 9 | `current_dir_hex` | S | `CurrentDirectory.DosPath` |
| 10 | `dll_path_hex` | S | `DllPath` |
| 11 | `window_title_hex` | S | `WindowTitle` |
| 12 | `desktop_info_hex` | S | `DesktopInfo` |
| 13 | `shell_info_hex` | S | `ShellInfo` |
| 14 | `env_count` | hex | число строк окружения (`#ENVSTR`), `0` если нет |

### 6.4. `#ENVSTR` — строки окружения

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `index` | hex | порядковый номер |
| 2 | `value_hex` | S | строка окружения (`Name=Value`) |

---

## 7. Секция `threads`

Источники: `ThreadListStream` (3) / `ThreadExListStream` (8) для TEB, стека и контекста;
DbgEng `IDebugSystemObjects4` для debugger ID; чтение TEB через `ReadVirtual`;
`IDebugRegisters2` (регистры текущего потока; тот же контекст, что отдаёт
`GetThreadContext`) для регистров.

### 7.1. `#THREAD`

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `tid` | hex | системный ThreadId (как в дампе) |
| 2 | `dbg_id` | hex | debugger thread ID (DbgEng), `-` если недоступен |
| 3 | `suspend_count` | hex | `SuspendCount` из потока 3/8 |
| 4 | `priority_class` | hex | `PriorityClass` |
| 5 | `priority` | hex | `Priority` |
| 6 | `teb` | hexaddr | `MINIDUMP_THREAD.Teb` |
| 7 | `peb` | hexaddr | `TEB.PEB` (`-` если не прочитан) |
| 8 | `client_pid` | hex | `TEB.ClientId.UniqueProcess` |
| 9 | `client_tid` | hex | `TEB.ClientId.UniqueThread` |
| 10 | `stack_start` | hexaddr | `MINIDUMP_THREAD.Stack.StartOfMemoryRange` (сохранённый диапазон) |
| 11 | `stack_size` | hex | `MINIDUMP_THREAD.Stack.DataSize` |
| 12 | `stack_base` | hexaddr | `TEB.StackBase` |
| 13 | `stack_limit` | hexaddr | `TEB.StackLimit` |
| 14 | `dealloc_stack` | hexaddr | `TEB.DeallocationStack` |
| 15 | `last_error` | hex | `TEB.LastErrorValue` |
| 16 | `tls_pointer` | hexaddr | `TEB.ThreadLocalStoragePointer` |
| 17 | `context_rva` | hex | RVA контекста из потока 3/8 (для справки), `-` если нет |
| 18 | `context_size` | hex | размер контекста |
| 19 | `backing_start` | hexaddr | `MINIDUMP_THREAD_EX.BackingStore.StartOfMemoryRange` (поток 8), иначе `-` |
| 20 | `backing_size` | hex | `BackingStore.DataSize` (поток 8), иначе `-` |

### 7.2. `#CTX` — регистры потока

Одна запись на поток, если контекст получен через DbgEng (`IDebugRegisters2`
после выбора потока `SetCurrentThreadId`). Для отсутствующих на архитектуре
регистров — `-`.

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `tid` | hex | ThreadId |
| 2 | `arch` | hex | машина/архитектура контекста |
| 3 | `size` | hex | размер контекста в байтах |
| 4 | `ip` | hexaddr | instruction pointer (`Rip`/`Eip`) |
| 5 | `sp` | hexaddr | stack pointer (`Rsp`/`Esp`) |
| 6 | `bp` | hexaddr | frame pointer (`Rbp`/`Ebp`) |
| 7 | `flags` | hex | `EFlags` |
| 8 | `ax` | hexaddr | `Rax`/`Eax` |
| 9 | `bx` | hexaddr | `Rbx`/`Ebx` |
| 10 | `cx` | hexaddr | `Rcx`/`Ecx` |
| 11 | `dx` | hexaddr | `Rdx`/`Edx` |
| 12 | `si` | hexaddr | `Rsi`/`Esi` |
| 13 | `di` | hexaddr | `Rdi`/`Edi` |
| 14 | `r8` | hexaddr | `R8` (x64) |
| 15 | `r9` | hexaddr | `R9` |
| 16 | `r10` | hexaddr | `R10` |
| 17 | `r11` | hexaddr | `R11` |
| 18 | `r12` | hexaddr | `R12` |
| 19 | `r13` | hexaddr | `R13` |
| 20 | `r14` | hexaddr | `R14` |
| 21 | `r15` | hexaddr | `R15` |
| 22 | `fs_base` | hexaddr | `FsBase` (x64), для x86 `-` |
| 23 | `gs_base` | hexaddr | `GsBase` (x64), для x86 `-` |
| 24 | `dr0` | hexaddr | debug register 0 |
| 25 | `dr1` | hexaddr | debug register 1 |
| 26 | `dr2` | hexaddr | debug register 2 |
| 27 | `dr3` | hexaddr | debug register 3 |
| 28 | `dr6` | hexaddr | debug register 6 |
| 29 | `dr7` | hexaddr | debug register 7 |

---

## 8. Секция `modules`

Источники: `ModuleListStream` (4) + RVA-чтение из файла дампа (имена, `CvRecord`,
`VS_FIXEDFILEINFO`); DbgEng `IDebugSymbols3` (актуальные модули, пути, symbol file);
PE-заголовки через `ReadVirtual`/`ReadImageNtHeaders`; fallback — PEB `Ldr`.

### 8.1. `#MOD`

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `base` | hexaddr | `BaseOfImage` |
| 2 | `end` | hexaddr | `base + size` |
| 3 | `size` | hex | `SizeOfImage` |
| 4 | `timestamp` | hex | `TimeDateStamp` |
| 5 | `checksum` | hex | `CheckSum` |
| 6 | `image_path_hex` | S | полный путь образа |
| 7 | `module_name_hex` | S | базовое имя модуля |
| 8 | `source` | enum | `stream4`, `dbgeng`, `ldr` |
| 9 | `symbol_file_hex` | S | загруженный symbol file (если DbgEng знает), иначе `-` |
| 10 | `file_version_hex` | S | отформатированная версия файла `a.b.c.d` из `VS_FIXEDFILEINFO` |
| 11 | `product_version_hex` | S | версия продукта `a.b.c.d` |
| 12 | `file_flags_hex` | hex | `dwFileFlags` (маска/значение объединены как `dwFileFlags`) |
| 13 | `file_os_hex` | hex | `dwFileOS` |
| 14 | `file_type_hex` | hex | `dwFileType` |
| 15 | `file_subtype_hex` | hex | `dwFileSubtype` |
| 16 | `entry` | hexaddr | PE `AddressOfEntryPoint` + base (`-` если PE недоступен) |
| 17 | `pe_machine` | hex | PE `FileHeader.Machine` |
| 18 | `pe_subsystem` | hex | PE `OptionalHeader.Subsystem` |
| 19 | `pdb_sig` | enum | `rsds`, `nb10`, `-` |
| 20 | `pdb_guid` | guid | GUID из RSDS (canonical, `-` для NB10/отсутствия) |
| 21 | `pdb_age` | hex | age из CV-записи (`-` если нет) |
| 22 | `pdb_timestamp` | hex | timestamp для NB10 (`-` для RSDS/нет) |
| 23 | `pdb_path_hex` | S | путь/имя PDB из CV-записи (`-` если нет) |

### 8.2. `#MODSEC` — PE-секции модуля

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `base` | hexaddr | база модуля (ключ связи с `#MOD`) |
| 2 | `index` | hex | номер секции |
| 3 | `name_hex` | S | имя секции (до 8 байт, ASCII/UTF-16LE hex) |
| 4 | `start` | hexaddr | `base + VirtualAddress` |
| 5 | `end` | hexaddr | `start + max(VirtualSize, SizeOfRawData)` |
| 6 | `vsize` | hex | `VirtualSize` |
| 7 | `vaddr` | hex | `VirtualAddress` (RVA) |
| 8 | `raw_size` | hex | `SizeOfRawData` |
| 9 | `raw_ptr` | hex | `PointerToRawData` |
| 10 | `characteristics` | hex32 | `IMAGE_SECTION_HEADER.Characteristics` |

---

## 9. Секция `map`

Источники:
- полный режим: `MemoryInfoListStream` (16) — регионы, `Memory64ListStream` (9) или
  `MemoryListStream` (5) — реально сохранённые данные;
- ограниченный режим (нет 16): сохранённые диапазоны из 9/5; при их отсутствии —
  восстановление через DbgEng (`GetValidRegionVirtual` или
  `GetNextDifferentlyValidOffsetVirtual` + `QueryVirtual`/`ReadVirtual`).

### 9.1. `#MAPMETA`

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `mode` | enum | `full` — есть MemoryInfoList; `limited` — только сохранённые диапазоны; `fallback` — только движок; `none` — карты нет |
| 2 | `regions_source` | enum | `meminfo`, `saved`, `engine` |
| 3 | `saved_source` | enum | `mem64`, `memlist`, `engine`, `none` |
| 4 | `region_count` | hex | число записей `#REGION` |
| 5 | `saved_count` | hex | число записей `#SAVED` |
| 6 | `saved_bytes` | hex | суммарный размер сохранённых байт |
| 7 | `readable_count` | hex | число регионов с флагом READABLE |
| 8 | `readable_bytes` | hex | суммарный размер читаемых регионов |
| 9 | `meta_flags` | hex32 | биты: `1` state, `2` protect, `4` type, `8` allocationBase, `16` allocationProtect, `32` saved, `64` readable authoritative |

### 9.2. `#REGION`

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `base` | hexaddr | начало региона |
| 2 | `end` | hexaddr | конец (исключающий) |
| 3 | `size` | hex | `end - base` |
| 4 | `state` | hex | `MEM_COMMIT`=`1000`, `MEM_RESERVE`=`2000`, `MEM_FREE`=`10000`; `-` в limited/fallback |
| 5 | `protect` | hex | `PAGE_*` битовая маска; `-` в limited/fallback |
| 6 | `type` | hex | `MEM_PRIVATE`=`20000`, `MEM_MAPPED`=`40000`, `MEM_IMAGE`=`1000000`; `-` |
| 7 | `alloc_base` | hexaddr | `AllocationBase` из MemoryInfoList; `-` если нет |
| 8 | `alloc_protect` | hex | `AllocationProtect`; `-` |
| 9 | `flags` | hex32 | биты: `1` SAVED_ANY, `2` SAVED_ALL, `4` READABLE |

Правила:
- `SAVED_ANY` — регион пересекается с сохранёнными диапазонами (Real data present).
- `SAVED_ALL` — регион полностью покрыт сохранёнными диапазонами.
- `READABLE` — при наличии метаданных: `state == MEM_COMMIT` и `protect` без
  `PAGE_NOACCESS`/`PAGE_GUARD`; в limited/fallback — регион считается читаемым по
  сохранённым/валидным данным.
- `#REGION` сортируются по `base`, не пересекаются.
- `kind`/`detail` в расширении не вычисляются: JS классифицирует регионы по
  `#MOD`, `#THREAD`, `#PEB`, `#HEAP`, известным адресам и `heapMapCache`.

### 9.3. `#SAVED`

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `start` | hexaddr | начало диапазона |
| 2 | `end` | hexaddr | конец (исключающий) |
| 3 | `size` | hex | `end - start` |

Слияние соседних сохранённых описателей выполняется расширением; записи
отсортированы по `start`, не пересекаются.

### 9.4. Алгоритм ограниченного режима

1. `full`: читается поток 16; регионы — его записи; сохранённые диапазоны — из 9/5;
   флаги `SAVED_*` считаются слиянием/двухпроходным пересечением.
2. `limited`: поток 16 отсутствует, но есть 9/5. Регионы формируются из сохранённых
   диапазонов (слитые диапазоны), `state/protect/type/alloc_* = -`; флаги:
   `SAVED_ANY|SAVED_ALL|READABLE`.
3. `fallback`: нет ни 16, ни 9/5. Расширение внутри одного вызова перебирает
   валидные диапазоны через DbgEng (`GetValidRegionVirtual`, при необходимости с
   `GetNextDifferentlyValidOffsetVirtual` + проверкой `QueryVirtual`/`ReadVirtual`),
   строит регионы с `state/protect/type/alloc_* = -` и флагом `READABLE`.
   Это специальный пакетный режим: JS не делает множественные вызовы.
4. `none`: данных нет; `#MAPMETA` с `mode=none`, записей регионов нет.

---

## 10. Секция `extras`

Необязательные потоки; если поток отсутствует, соответствующие записи не печатаются
(`#CAP` показывает доступность).

### 10.1. `#EXC` — `ExceptionStream` (6)

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `tid` | hex | `ThreadId` |
| 2 | `code` | hex | `ExceptionCode` |
| 3 | `flags` | hex | `ExceptionFlags` |
| 4 | `record` | hexaddr | `ExceptionRecord` |
| 5 | `address` | hexaddr | `ExceptionAddress` |
| 6 | `num_params` | hex | `NumberParameters` |
| 7..21 | `arg0`..`arg14` | hexaddr | `ExceptionInformation[0..14]` (15 полей) |
| 22 | `context_size` | hex | размер `ThreadContext` |
| 23 | `context_rva` | hex | RVA `ThreadContext` |

### 10.2. `#UNLOADED` — `UnloadedModuleListStream` (14)

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `base` | hexaddr | `BaseOfImage` |
| 2 | `end` | hexaddr | `base + size` |
| 3 | `size` | hex | `SizeOfImage` |
| 4 | `timestamp` | hex | `TimeDateStamp` |
| 5 | `checksum` | hex | `CheckSum` |
| 6 | `name_hex` | S | имя модуля по `ModuleNameRva` |

### 10.3. `#TNAME` — `ThreadNamesStream` (24)

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `tid` | hex | `ThreadId` |
| 2 | `name_hex` | S | имя потока (`MINIDUMP_STRING` по `RvaOfThreadName`) |

### 10.4. `#TINFO` — `ThreadInfoListStream` (17)

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `tid` | hex | `ThreadId` |
| 2 | `dump_flags` | hex | `DumpFlags` |
| 3 | `dump_error` | hex | `DumpError` |
| 4 | `exit_status` | hex | `ExitStatus` |
| 5 | `create_time` | hex | `CreateTime` |
| 6 | `exit_time` | hex | `ExitTime` |
| 7 | `kernel_time` | hex | `KernelTime` |
| 8 | `user_time` | hex | `UserTime` |
| 9 | `start_address` | hexaddr | `StartAddress` |
| 10 | `affinity` | hex64 | `Affinity` |

### 10.5. `#COMMENT` — `CommentStreamA/W` (10/11)

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `kind` | enum | `A` или `W` |
| 2 | `bytes_hex` | hex | сырые байты потока (A — ANSI, W — UTF-16LE) |

### 10.6. `#FUNCHDR`, `#FUNCDESC` — `FunctionTableStream` (13)

`#FUNCHDR`:

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `size_header` | hex | `SizeOfHeader` |
| 2 | `size_descriptor` | hex | `SizeOfDescriptor` |
| 3 | `size_native_descriptor` | hex | `SizeOfNativeDescriptor` |
| 4 | `size_function_entry` | hex | `SizeOfFunctionEntry` |
| 5 | `num_descriptors` | hex | `NumberOfDescriptors` |
| 6 | `size_align_pad` | hex | `SizeOfAlignPad` |

`#FUNCDESC`:

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `index` | hex | номер дескриптора |
| 2 | `min_addr` | hexaddr | `MinimumAddress` |
| 3 | `max_addr` | hexaddr | `MaximumAddress` |
| 4 | `base_addr` | hexaddr | `BaseAddress` |
| 5 | `entry_count` | hex | `EntryCount` |
| 6 | `align_pad` | hex | `SizeOfAlignPad` |

Сами function entries остаются в потоке 13; в v1 не разворачиваются.

---

## 11. Секция `handles`

Источник: `HandleDataStream` (12), если присутствует. Секция вынесена отдельно,
так как размер вывода может быть большим.

`#HANDLEHDR`:

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `size_header` | hex | `SizeOfHeader` |
| 2 | `size_descriptor` | hex | `SizeOfDescriptor` |
| 3 | `count` | hex | `NumberOfDescriptors` |
| 4 | `reserved` | hex | `Reserved` |

`#HANDLE` (на каждый дескриптор):

| # | Поле | Тип | Описание |
|---:|---|---|---|
| 1 | `index` | hex | номер дескриптора |
| 2 | `handle` | hexaddr | `Handle` |
| 3 | `type_name_hex` | S | строка по `TypeNameRva` (`-` если нет) |
| 4 | `object_name_hex` | S | строка по `ObjectNameRva` (`-` если нет) |
| 5 | `attributes` | hex | `Attributes` |
| 6 | `granted_access` | hex | `GrantedAccess` |
| 7 | `handle_count` | hex | `HandleCount` |
| 8 | `pointer_count` | hex | `PointerCount` |
| 9 | `object_info_rva` | hex | `ObjectInfoRva` (`DESCRIPTOR_2`, иначе `-`) |
| 10 | `reserved0` | hex | `Reserved0` (`DESCRIPTOR_2`, иначе `-`) |

Объектные info-записи по `ObjectInfoRva` в v1 не разворачиваются.

---

## 12. Таблица источников

| Данные | Основной источник | Fallback |
|---|---|---|
| Потоки, их состав | minidump directory / `Request(7)` | DbgEng `GetNumberDumpFiles`/проверка `Request` |
| Потоковые данные (streams 3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,21,22,24) | файл дампа по пути из `GetDumpFileWide` | `IDebugAdvanced2::Request(DEBUG_REQUEST_READ_USER_MINIDUMP_STREAM)` |
| RVA-данные (имена модулей/потоков, CSD, `CvRecord`, comment) | тот же файл дампа | DbgEng/память, иначе `-` |
| Архитектура, размер указателя, debuggee class | `IDebugControl::GetDebuggeeType`, `GetEffectiveProcessorType` | `#SYS`/`#ENV` |
| PEB/TEB/ProcessParameters/Heaps | `IDebugDataSpaces4::ReadVirtual` по TEB/PEB | `-` |
| Модули | `ModuleListStream` (4) | DbgEng `IDebugSymbols3`, PEB `Ldr` |
| PE-секции/entry/subsystem | `ReadVirtual`/`ReadImageNtHeaders` по `base` | `-` |
| PDB/версия модуля | `ModuleListStream` (VS_FIXEDFILEINFO/CvRecord) | PE debug directory / `GetModuleVersionInformation` |
| Регионы памяти | `MemoryInfoListStream` (16) | сохранённые диапазоны (9/5) / engine fallback |
| Сохранённые диапазоны | `Memory64ListStream` (9) | `MemoryListStream` (5) / engine fallback |
| Регистры потоков | DbgEng `IDebugRegisters2` (`SetCurrentThreadId` + `GetValue`/`GetInstructionOffset`) | `-` |
| Exception/ThreadNames/ThreadInfo/Unloaded/Handles/FuncTables/Comment | соответствующие потоки | нет записи, если потока нет |

---

## 13. Ограничения

- Без `MemoryInfoListStream` (16) невозможно получить настоящие `State`, `Protect`,
  `Type`, `AllocationBase`, `AllocationProtect`, а также `MEM_FREE`/`MEM_RESERVE`
  регионы. Limited/fallback-карта содержит только реально доступные диапазоны и
  помечает метаданные как отсутствующие (`-`).
- Внутренние неэкспортируемые символы ntdll (`RtlpLFHKey`, `RtlpProcessHeaps`) через
  расширение без PDB не получить; для них остаются существующие JS-fallback'и.
- `QueryVirtual` без `MemoryInfoList` возвращает синтетические
  `MEM_COMMIT`/`PAGE_READWRITE`/`MEM_PRIVATE`; расширение не использует его как
  источник настоящих метаданных (только для fallback-валидности).
- Потоки 6/8/10/11/12/14/17/24/13 присутствуют только если дамп снят с
  соответствующими флагами; в стандартных `MiniDumpWithFullMemory` их может не быть.
- `Request(7)` — user-mode minidump stream. Для kernel-дампа `#CAP` покажет
  `debuggee_class=1`, доступность minidump-потоков будет ложной; v1 расширения
  ориентирован на user-mode дампы, для kernel-дампа заполняются только DbgEng-поля
  (ENV/часть модулей/потоков), остальное `-`.
- ARM64: протокол и записи потоков/регионов архитектурно-независимы (адреса 64-бит),
  но таблица регистров `#CTX` в v1 описана для x86/x64; для ARM64 регистровые поля
  могут быть `-`.

---

## 14. Производительность и использование в JS

Ориентиры на исследовательских дампах (cdb, без символов):

- `map` (full, 275 регионов): ~0.2 мс; 333 региона: ~0.4 мс; 7258 регионов: ~2.9 мс
  (из них ~1.9 мс — старый binary-search saved-флагов; при слиянии двух указателей
  ожидается ~1 мс).
- `map` (limited, поток 9): ~0.37 мс на v1, ~1.7 мс на heap5m.
- Якоря (модули без PE-секций, потоки/TEB, PEB/кучи): ~0.2–0.6 мс.
- Fallback `GetValidRegionVirtual` по всему user space: 28–390 мс; применяется только
  при отсутствии потока 16 и 9/5.

Рекомендации JS:

1. Один вызов `ExecuteCommand("!dumpinfo <sections>")` на снимок; кэшировать
   разобранные записи в `memoryMapCache`/отдельных кэшах.
2. Разбирать потоково (`for (var line of output)`), не склеивать всё в одну строку.
3. Проверять `#DUMPINFO 1`, `#END` и при необходимости CRC/count; при `#ERROR` или
   отсутствии `#END` — fallback на `!address`/старую логику.
4. Для `mm -f`/обновления — повторить вызов и заменить кэш; расширение не хранит
   состояние между вызовами.
5. `mm -v <addr>` не вызывает расширение: использует уже разобранные кэши регионов,
   модулей, потоков, PEB и `heapMapCache`.
