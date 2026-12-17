"use strict";

// Скрипт: обход контейнеров MSVC и перечисление хипов процесса.
//
//   .scriptload <путь>\js\walk.js
//   dx @$scriptContents.cmd("list 015306c8")
//   dx @$scriptContents.cmd("list 015306c8 -v")
//   dx @$scriptContents.cmd("list 015306c8 0")
//   dx @$scriptContents.cmd("list 015306c8 0 4")
//   dx @$scriptContents.cmd("list 015306c8 0 4 -v")
//   dx @$scriptContents.cmd("list 015306c8 0 8 -v -c dd %x L?4; dq %x L?2")
//   dx @$scriptContents.cmd("tree 0152d370 -v")
//   dx @$scriptContents.cmd("heap -v")
//   dx @$scriptContents.cmd("heap 01526000")
//   dx @$scriptContents.cmd("heap -x 01526030")
//   dx @$scriptContents.cmd("s -w 5a4d -r 00007ff6`ce070000 L?1")
//   dx @$scriptContents.cmd("s -d fedcba00 -n 5")
//   dx @$scriptContents.cmd("s -q 1122334455667788 -r 01526000 01526010")
//   dx @$scriptContents.cmd("mem")
//   dx @$scriptContents.cmd("mem 0x0000011e26c12000")
//   dx @$scriptContents.cmd("mem -v 0x0000011e26c12000")
//   dx @$scriptContents.cmd("mem -v")
//   dx @$scriptContents.cmd("dumpinfo")
//   dx @$scriptContents.cmd("dumpinfo map,threads")
//   dx @$scriptContents.cmd("dumpinfo process -v")
//
// Команда mem: карта памяти с глобальным кэшем на скрипт.
//   Без параметров — перестроить карту (dumpinfo/!address) и напечатать
//        число регионов. mem <address> и mem -v используют кэш (если его
//        ещё нет, карта строится один раз).
//   mem <address> — одна строка региона, содержащего адрес;
//   mem -v <address> — строка региона, затем подробные сведения: блок
//        region (alloc_base/alloc_protect/flags/saved из dumpinfo) и блок
//        по kind: heap (путь в формате heap -x), stack (поток, границы TEB,
//        сохранённый стек, контекст), teb/peb (поля _TEB/_PEB, контекст,
//        кучи, параметры процесса), image (модуль, секция, версия, PDB,
//        ближайший символ/экспорт как ln), other (KUSER_SHARED_DATA,
//        API_SET_NAMESPACE, raw bytes), unknown (raw bytes + эвристика);
//        кэш карты хипов при отсутствии строится; unknown-регионы,
//        пересекающиеся с аллокациями, уточняются как heap; clr/free —
//        только регион/пометка;
//   mem -v — все регионы по одной строке:
//        base end size kind type state protect detail readable
//        (end исключающий; kind — heap/stack/image/... маленькими буквами,
//        detail — хвост Usage в скобках или "-", readable — yes/no).
//   mem -stat — общая статистика по памяти из кэша: итог, разбивка по
//        state/type/kind/protect (commit) и readable.
//   mem -flt kind[,kind] — фильтр регионов по kind (для списка -v,
//        статистики -stat и одного адреса); кэш хипов при отсутствии
//        строится, unknown-регионы уточняются;
//   mem -f — принудительно перестроить кэш карты хипов (и уточнить
//        unknown-регионы карты памяти).
//   Другие команды могут брать регион по адресу из кэша через
//   memoryRegionAt(address); s берёт из кэша читаемые диапазоны.
//
// Команда s: поиск одного значения в памяти.
//   -w/-d/-q — искать слово (2 байта), dword (4) или qword (8); без флага —
//        байт (как у native s по умолчанию);
//   value — одно значение, по умолчанию hex, 0n — десятичное;
//   -r start end | -r start L?count — диапазон в семантике native s: end
//        включительно, а L?count задаёт число элементов ширины поиска;
//        без -r поиск идёт по всей пользовательской памяти процесса;
//   -n count — максимум найденных адресов (поиск останавливается на лимите);
//   -flt kind[,kind] — выводить только совпадения из перечисленных типов
//        сегментов памяти (например, -flt stack,heap); кэш карты хипов при
//        отсутствии строится, unknown-регионы уточняются;
//   -v — после найденного адреса печатать kind региона из кэша карты памяти
//        (heap/stack/image/...); с -c kind остаётся после адреса перед " | ";
//   -c command — выполнить команду WinDbg для каждого найденного адреса,
//        %x заменяется на hex-адрес; команда идёт последней.
//
// Команда list: node (обязательный), nextOffset, prevOffset (необязательные).
//   nextOffset — смещение поля со ссылкой на следующий узел, по умолчанию 0;
//   prevOffset — смещение поля со ссылкой на предыдущий узел; если задан,
//        список считается двусвязным и связи проверяются;
//   обход идёт по *(node + nextOffset) до возврата к стартовому узлу.
//
// Команда tree: node (обязательный), обход std::map Left/Self/Right.
//
// Команда heap: адрес хипа (необязательный).
//   Без адреса перечисляет все хипы процесса, с адресом разбирает один.
//   Поддерживает Windows XP/2003, 7, 8 и 10+: формат _HEAP, сегменты,
//   незакоммиченные диапазоны и LFH выбираются по версии ОС.
//   -v — подробный разбор: сегменты, блоки, LFH-блоки, виртуальные блоки,
//        незакоммиченные диапазоны, LFHKey и параметры кодирования.
//        Без адреса -v разбирает все хипы подряд.
//        Без -v печатается только количество хипов.
//   -x <address> — напечатать блок, которому принадлежит адрес, и его предков.
//        С адресом хипа ищет только в нём. Если адрес ничей — ничего не печатает.
//   -r (recover) — при повреждении цепочки записей пытаться восстановить её:
//        resync вперёд от битого/подозрительного блока, обратный проход от
//        конца сегмента по PreviousSize, поиск потерянных сегментов по карте
//        памяти. Восстановленные записи печатаются в общем обходе с пометкой
//        recovered, служебные строки — recovery:.
//
// Карта аллокаций по всем хипам (heapMapCache) не имеет отдельной команды:
// она собирается лениво. Полный обход команды heap (без адреса хипа и без
// -x) заодно обновляет кэш; mem -v <address>, s -v и s -flt при отсутствии
// кэша строят его; mem -f перестраивает принудительно. Если кэш уже есть,
// при построении/обновлении карты памяти unknown-регионы, пересекающиеся с
// аллокациями, помечаются как heap.
//
// Общие флаги:
//   -v — подробный вывод: адрес на строку;
//   -n <count> — максимум элементов; без него ограничения нет;
//   -c <command> — выполнить команду WinDbg для каждого элемента; должна идти
//        последним, весь остаток строки считается командой. Все вхождения
//        %x заменяются на hex-адрес по размеру указателя.
//
// Без флагов печатается только размер. При достижении лимита печатается
// size: > 0x<hex> (<dec>). Ошибки проверок печатаются всегда: в -v — в строке
// элемента, без -v — отдельной строкой.
// Вывод -c печатается как есть; в -v начинается на строке адреса.
// Ошибки чтения завершают обход.
//
// Числа по умолчанию hex: 10 = 0x10. Десятичные — с префиксом 0n: 0n15 = 15.
// Смещения могут быть знаковыми: -4, +0x10, -0n4.

// Команды: usage, attrs, flags, run.
var commandTable = {
    list: {
        usage: 'list <node> [nextOffset] [prevOffset] [-v] [-n count] [-c command]',
        flags: {
            '-v': 'verbose',
            '-n': { name: 'limit', parse: parseLimit }
        },
        attrs: [
            { name: 'node', parse: parseAddress, required: true },
            { name: 'nextOffset', parse: parseOffset, required: false },
            { name: 'prevOffset', parse: parseOffset, required: false }
        ],
        run: runList
    },
    tree: {
        usage: 'tree <node> [-v] [-n count] [-c command]',
        flags: {
            '-v': 'verbose',
            '-n': { name: 'limit', parse: parseLimit }
        },
        attrs: [
            { name: 'node', parse: parseAddress, required: true }
        ],
        run: runTree
    },
    heap: {
        usage: 'heap [addr] [-x address] [-flt size [size]] [-stat] [-v] [-n count] [-r]',
        flags: {
            '-v': 'verbose',
            '-stat': 'statistics',
            '-x': { name: 'target', parse: parseAddress },
            '-flt': { name: 'filter', parse: parseFilter, optional: true },
            '-n': { name: 'limit', parse: parseLimit },
            '-r': 'recover'
        },
        attrs: [
            { name: 'address', parse: parseAddress, required: false }
        ],
        run: runHeap
    },
    s: {
        usage: 's [-w|-d|-q] <value> [-r start end | -r start L?count] [-n count] [-flt kind[,kind]] [-v] [-c command]',
        flags: {
            '-w': 'word',
            '-d': 'dword',
            '-q': 'qword',
            '-r': { name: 'range', parse: parseRange, optional: true },
            '-n': { name: 'limit', parse: parseLimit },
            '-flt': { name: 'kindFilter', parse: parseKindFilter },
            '-v': 'verbose'
        },
        attrs: [
            { name: 'value', required: true }
        ],
        run: runS
    },
    mem: {
        usage: 'mem [address] [-v] [-stat] [-flt kind[,kind]] [-f]',
        flags: {
            '-v': 'verbose',
            '-stat': 'statistics',
            '-flt': { name: 'kindFilter', parse: parseKindFilter },
            '-f': 'forceHeap'
        },
        attrs: [
            { name: 'address', parse: parseRangeAddress, required: false }
        ],
        run: runMemoryMap
    },
    dumpinfo: {
        usage: 'dumpinfo [sections] [-v]',
        flags: {
            '-v': 'verbose'
        },
        attrs: [
            { name: 'sections', required: false }
        ],
        run: runScriptDumpInfo
    }
};

// Разбирает аргументы в имя команды, сырые значения атрибутов и хвост -c.
// -c должен идти последним: весь остаток строки считается командой WinDbg.
function parseCommand(args) {
    var values = Array.prototype.slice.call(args);

    if (values.length === 0) {
        return null;
    }

    var name;
    var raw;
    var trailing = null;

    if (values.length === 1) {
        var text = String(values[0]).trim();
        var head = text.match(/^(\S+)\s*/);

        if (!head) {
            return null;
        }

        name = head[1].toLowerCase();

        var rest = text.substring(head[0].length);
        var marker = rest.match(/(^|\s)-c(\s|$)/);

        if (marker) {
            trailing = rest.substring(marker.index + marker[0].length).trim();
            rest = rest.substring(0, marker.index);
        }

        raw = rest.trim() ? rest.trim().split(/\s+/) : [];
    } else {
        name = String(values[0]).trim().toLowerCase();
        raw = values.slice(1).map(function (value) {
            return String(value);
        });

        var index = raw.indexOf("-c");
        if (index >= 0) {
            trailing = raw.slice(index + 1).join(" ").trim();
            raw = raw.slice(0, index);
        }
    }

    return {
        name: name,
        raw: raw,
        trailing: trailing
    };
}

// Целое число: "10" = 0x10, "0x10" = 0x10, "0n15" = 15, "-0n4" = -4.
function parseInteger(text, what) {
    var value = String(text).trim();
    var sign = 1;

    if (value.charAt(0) === "-") {
        sign = -1;
        value = value.substring(1);
    } else if (value.charAt(0) === "+") {
        value = value.substring(1);
    }

    var radix = 16;
    if (value.toLowerCase().indexOf("0x") === 0) {
        value = value.substring(2);
    } else if (value.toLowerCase().indexOf("0n") === 0) {
        radix = 10;
        value = value.substring(2);
    }

    if (radix === 10 && !/^[0-9]+$/.test(value)) {
        throw new Error("invalid " + what + ": " + text);
    }

    if (radix === 16 && !/^[0-9a-f]+$/i.test(value)) {
        throw new Error("invalid " + what + ": " + text);
    }

    return sign * parseInt(value, radix);
}

// Адрес: hex по умолчанию, "0n..." — десятичный.
function parseAddress(text) {
    var value = String(text).trim();
    var radix = 16;

    if (value.toLowerCase().indexOf("0x") === 0) {
        value = value.substring(2);
    } else if (value.toLowerCase().indexOf("0n") === 0) {
        radix = 10;
        value = value.substring(2);
    }

    if (radix === 10 && !/^[0-9]+$/.test(value)) {
        throw new Error("invalid address: " + text);
    }

    if (radix === 16 && !/^[0-9a-f]+$/i.test(value)) {
        throw new Error("invalid address: " + text);
    }

    return host.parseInt64(value, radix);
}

function parseOffset(text) {
    return parseInteger(text, "offset");
}

// Лимит нод: только положительное целое, по умолчанию hex.
function parseLimit(text) {
    var value = parseInteger(text, "limit");
    if (value <= 0) {
        throw new Error("invalid limit: " + text);
    }
    return value;
}

// -flt X [Y]: размер в hex по умолчанию, 0n.. — десятичный.
// Одно значение — строгое совпадение, два — диапазон X..Y включительно.
function parseFilter(first, second) {
    var low = parseInteger(first, "size");
    var high = second === undefined ? low : parseInteger(second, "size");

    if (low < 0 || high < 0) {
        throw new Error("invalid size filter");
    }

    return { low: Math.min(low, high), high: Math.max(low, high) };
}

// Разбирает позиционные атрибуты по описанию команды.
function parseAttributes(spec, raw) {
    var result = {};

    if (raw.length > spec.attrs.length) {
        throw new Error("too many attributes");
    }

    for (var i = 0; i < spec.attrs.length; i++) {
        var attr = spec.attrs[i];

        if (i >= raw.length) {
            if (attr.required !== false) {
                throw new Error("missing attribute: " + attr.name);
            }
            continue;
        }

        result[attr.name] = attr.parse
            ? attr.parse(raw[i])
            : String(raw[i]);
    }

    return result;
}

// Отделяет флаги команды от позиционных атрибутов.
// Значение флага — либо строка с именем булева флага, либо объект
// { name, parse }, если флаг принимает аргумент.
function splitFlags(spec, raw) {
    var flags = {};
    var rest = [];

    if (!spec.flags) {
        return { raw: raw, flags: flags };
    }

    for (var i = 0; i < raw.length; i++) {
        var token = String(raw[i]);

        if (!Object.prototype.hasOwnProperty.call(spec.flags, token)) {
            rest.push(token);
            continue;
        }

        var entry = spec.flags[token];

        if (typeof entry === "string") {
            flags[entry] = true;
            continue;
        }

        if (i + 1 >= raw.length) {
            throw new Error("missing value for " + token);
        }

        // Флаг может брать несколько значений подряд: -flt X [Y].
        // Второе значение необязательное, его отсутствие определяет сам
        // разборщик (entry.optional).
        var values = [raw[i + 1]];
        var consumed = 1;

        if (entry.optional && i + 2 < raw.length &&
            !Object.prototype.hasOwnProperty.call(spec.flags, raw[i + 2])) {
            values.push(raw[i + 2]);
            consumed = 2;
        }

        flags[entry.name] = entry.parse
            ? entry.parse.apply(null, values)
            : String(values[0]);
        i += consumed;
    }

    return { raw: rest, flags: flags };
}

function printUsage() {
    var names = Object.keys(commandTable);
    for (var i = 0; i < names.length; i++) {
        host.diagnostics.debugLog(
            'usage: cmd("', commandTable[names[i]].usage, '")\n');
    }
}

function cmd() {
    var parsed = parseCommand(arguments);
    if (!parsed) {
        printUsage();
        return;
    }

    var spec = commandTable[parsed.name];
    if (!spec) {
        host.diagnostics.debugLog("unknown command: ", parsed.name, "\n");
        printUsage();
        return;
    }

    var attrs;
    var split;
    try {
        split = splitFlags(spec, parsed.raw);
        attrs = parseAttributes(spec, split.raw);
    } catch (error) {
        host.diagnostics.debugLog("error: ", error.message, "\n");
        return;
    }

    if (parsed.trailing !== null) {
        split.flags.command = parsed.trailing;
    }

    spec.run(attrs, split.flags);
}

function addOffset(address, offset) {
    if (offset === 0) {
        return address;
    }

    if (offset < 0) {
        return address.subtract(-offset);
    }

    return address.add(offset);
}

// 64-битный ключ адреса для защиты от зацикливания.
// BigInt есть в WinDbg из Store, но отсутствует в cdb/windbg из Windows SDK
// (Chakra). Там используем hex-строку: медленнее, но точность сохраняется.
var HAS_BIGINT = typeof BigInt === "function";
var BIGINT_32 = HAS_BIGINT ? BigInt(32) : null;

function addressKey(value) {
    if (!HAS_BIGINT) {
        return value.toString(16).toLowerCase();
    }

    return (BigInt(value.getHighPart() >>> 0) << BIGINT_32) |
           BigInt(value.getLowPart() >>> 0);
}

function spaces(count) {
    return " ".repeat(count);
}

// Размер указателя цели: 4 для x86, 8 для x64.
// Свойство есть и в WinDbg из Store, и в cdb/windbg из Windows SDK.
// Значение кэшируется: readPointerAt обращается сюда на каждое чтение
// указателя, а обращение к host.currentSession заметно дороже.
var pointerSizeCache = 0;

function getPointerSize() {
    if (pointerSizeCache === 0) {
        pointerSizeCache = host.currentSession.Attributes.Machine.PointerSize;
    }

    return pointerSizeCache;
}

// На x86 readMemoryValues возвращает Number, на x64 — Int64.
function toInt64(value) {
    if (typeof value === "number") {
        return host.parseInt64(value.toString(16), 16);
    }
    return value;
}

// Выполняет команду WinDbg для узла, подставляя адрес вместо %x.
// Вывод печатается построчно. Для строк после первой добавляется
// continuationPrefix, чтобы сохранить вторую колонку.
function executeForNode(command, addressHex, continuationPrefix) {
    var line = String(command).split("%x").join(addressHex);
    var count = 0;

    try {
        var output = host.namespace.Debugger.Utility.Control
            .ExecuteCommand(line);

        for (var text of output) {
            if (count > 0 && continuationPrefix) {
                host.diagnostics.debugLog(continuationPrefix);
            }
            host.diagnostics.debugLog(text, "\n");
            count++;
        }
    } catch (error) {
        if (count > 0 && continuationPrefix) {
            host.diagnostics.debugLog(continuationPrefix);
        }
        host.diagnostics.debugLog(
            "command failed at " + addressHex + ": " + error.message, "\n");
        count++;
    }

    return count;
}

// Формат размера: hex, затем десятичное в скобках.
function formatCount(value) {
    return "0x" + value.toString(16) + " (" + value + ")";
}

// Сигнатура нормального хипа ntdll (_HEAP.Signature).
var HEAP_SIGNATURE = 0xeeffeeff;

// Сигнатура обычной кучи: _HEAP.SegmentSignature (+0x10).
var HEAP_MARKER = 0xffeeffee;

// Сигнатура segment heap: _SEGMENT_HEAP.Signature (+0x10).
var SEGMENT_MARKER = 0xddeebdee;

// Твёрдый предел на количество хипов: защита от мусора в PEB.
var MAX_HEAPS = 0x1000;

// Пределы обхода: защита от зацикливания и мусора в памяти.
var MAX_LIST_NODES = 1000000;   // нод в list до принудительной остановки
var MAX_BLOCKS = 0x100000;      // записей на сегмент в heap
var LFH_BUCKET_COUNT = 128;     // бакетов в _HEAP_LFH_CONTEXT
var XP_MAX_SEGMENTS = 64;       // элементов в массиве _HEAP.Segments

// Читает Uint4B. Значение помещается в Number, поэтому приведение безопасно.
// Приведение к беззнаковому обязательно: провайдер отдаёт dword как знаковый,
// и поля вроде Signature иначе приходят отрицательными.
function readUint32(address) {
    var values = host.memory.readMemoryValues(address, 1, 4);

    if (!values || values.length === 0) {
        throw new Error("cannot read uint32 at " + address.toString(16));
    }

    var value = values[0];
    return (typeof value === "number" ? value : value.getLowPart()) >>> 0;
}

// Читает Uint1B.
function readUint8(address) {
    var values = host.memory.readMemoryValues(address, 1, 1);

    if (!values || values.length === 0) {
        throw new Error("cannot read byte at " + address.toString(16));
    }

    return heapValue(values[0]) & 0xff;
}

// Читает указатель и нормализует в Int64 (на x86 приходит Number).
function readPointerAt(address) {
    var values = host.memory.readMemoryValues(address, 1, getPointerSize());

    if (!values || values.length === 0) {
        throw new Error("cannot read pointer at " + address.toString(16));
    }

    return toInt64(values[0]);
}

// Вычисляет адрес через выражение отладчика.
// host.evaluateExpression не понимает @$-псевдорегистры и !-символы, а
// getModuleSymbolAddress на x86 возвращает null для data-символов, поэтому
// единственный общий способ — команда ?. Она только вычисляет выражение и
// состояние отладчика не меняет.
function evaluateAddress(expression) {
    var output = host.namespace.Debugger.Utility.Control
        .ExecuteCommand("? " + expression);
    var message = "";

    for (var line of output) {
        var text = String(line);
        var match = /=\s*([0-9a-f`]+)\s*$/i.exec(text);

        if (match) {
            return host.parseInt64(match[1].replace(/`/g, ""), 16);
        }

        if (!message && text.trim()) {
            message = text.trim();
        }
    }

    throw new Error(message || "cannot evaluate " + expression);
}

// Адрес символа или null, если символ не резолвится.
function tryEvaluateAddress(expression) {
    try {
        return evaluateAddress(expression);
    } catch (error) {
        return null;
    }
}

function getPebAddress() {
    if (dumpInfoCache && dumpInfoCache.peb &&
        dumpInfoCache.peb.peb !== null) {
        return dumpInfoCache.peb.peb;
    }

    return evaluateAddress("@$peb");
}

// Версия ОС цели. Нужна только для выбора значений по умолчанию: часть полей
// _HEAP и весь формат LFH менялись между версиями, и без символов ntdll
// смещения не угадать. Символы, если есть, дают те же значения и имеют
// приоритет.
var osVersionCache = null;

function getOsVersion() {
    if (osVersionCache !== null) {
        return osVersionCache;
    }

    if (dumpInfoCache && dumpInfoCache.env === null &&
        dumpInfoCache.availability !== false) {
        queryDumpInfo("info");
    }

    if (dumpInfoCache && dumpInfoCache.env &&
        dumpInfoCache.env.osMajor !== null &&
        dumpInfoCache.env.osMajor !== undefined &&
        dumpInfoCache.env.osMinor !== null &&
        dumpInfoCache.env.osMinor !== undefined) {
        osVersionCache = {
            major: dumpInfoCache.env.osMajor,
            minor: dumpInfoCache.env.osMinor
        };
        return osVersionCache;
    }

    var x64 = getPointerSize() === 8;
    var at = { major: x64 ? 0x118 : 0xa4, minor: x64 ? 0x11c : 0xa8 };

    try {
        var pebType = host.getModuleType("ntdll", "_PEB");

        if (pebType && pebType.fields && pebType.fields.OSMajorVersion) {
            at.major = pebType.fields.OSMajorVersion.offset.getLowPart();
            at.minor = pebType.fields.OSMinorVersion.offset.getLowPart();
        }
    } catch (error) {
        // символов ntdll нет — остаются значения по умолчанию
    }

    try {
        var peb = getPebAddress();

        osVersionCache = {
            major: readUint32(peb.add(at.major)),
            minor: readUint32(peb.add(at.minor))
        };
    } catch (error) {
        // PEB недоступен — считаем, что формат новый: он наиболее полный
        osVersionCache = { major: 10, minor: 0 };
    }

    return osVersionCache;
}

// Поколение формата кучи: 5 — Windows XP/2003 (массив Segments, ранний LFH),
// 7 — Windows 7 (постоянное смещение первого блока, нет BusyBitmap),
// 8 — Windows 8 (FirstAllocationOffset в UDH), 10 — Windows 10+
// (EncodedOffsets, BusyBitmap, контрольная сумма блока).
function heapGeneration() {
    var version = getOsVersion();

    if (version.major >= 10) {
        return 10;
    }

    if (version.major === 6) {
        return version.minor >= 2 ? 8 : 7;
    }

    return 5;
}

// Профиль поколения формата кучи: как данная версия ОС разбирает
// _HEAP/_HEAP_ENTRY и LFH. Общие функции обхода читают профиль и про
// поколение не знают; отличие версии — другой набор полей ниже. Профиль
// зависит от разрядности (ширина слова битмапа, смещение первого блока),
// поэтому кэш по PointerSize — как у getHeapOffsets/getHeapWalkOffsets.
// Поле-функция со значением null означает «в этом поколении понятия нет»:
// такой путь обхода в этой версии не вызывается. Например, locateFirstBlock
// и blockCodeCheck существуют только при lfhZone === false.
var heapFormatCache = {};

function getHeapFormat(pointerSize) {
    if (heapFormatCache[pointerSize]) {
        return heapFormatCache[pointerSize];
    }

    var is64 = pointerSize === 8;
    var generation = heapGeneration();

    var format = {
        // -- заголовок записи _HEAP_ENTRY --
        encodeHeaders: generation !== 5,        // компакт-заголовок кодируется _HEAP.Encoding
        decodeHeader: generation === 5          // раскладка полей заголовка
            ? decodeXpHeader
            : decodeCompactHeader,

        // -- сегменты --
        staticSegments: generation === 5,       // массив _HEAP.Segments[64] вместо кольца
        rangesInSegment: generation === 5,      // незакоммиченные диапазоны в сегменте

        // -- LFH --
        lfhZone: generation === 5,              // ранний LFH: зона в данных busy-записи
        internalLfh: generation !== 5,          // бит 0x08 занятой записи — обёртка LFH
        locateFirstBlock: generation === 5      // смещение первого блока от UDH
            ? null
            : (generation === 7 ? firstBlockConstant
               : generation === 8 ? firstBlockFromField
               : firstBlockFromKey),
        blockCodeCheck: generation === 5        // проверка кодового слова блока LFH
            ? null
            : (generation === 10 ? checkBlockChecksum : checkBlockAddress),
        hasBlockIndex: generation !== 5 && generation !== 7,   // индекс блока в слове состояния
        busyBitmap: generation !== 5 && generation !== 7,      // BusyBitmap вложен в UDH
        wideBitmapWords: generation === 10 || is64,            // слова битмапа 64-битные
        zeroKeyUnset: generation === 5,         // нулевой RtlpLFHKey = «ещё не задан»
        deriveKey: generation === 5             // вывод ключа LFH без символа ntdll
            ? deriveXpLfhKey
            : deriveLfhKey,
        deriveBlockKey: generation === 10       // вывод ключа из одного internal-блока
            ? deriveWin10LfhKeyFromBlock
            : deriveSubsegmentKey,

        // -- куча --
        protectMarker: generation >= 10,        // маркер 0xFFFF в ProcessHeapsListIndex
        lfhContext: generation === 10,          // есть _HEAP_LFH_CONTEXT
        classify: generation === 5              // классификация кучи по сигнатуре
            ? classifyXpHeap
            : classifyVistaHeap
    };

    heapFormatCache[pointerSize] = format;
    return format;
}

// Смещения полей ntdll для разбора хипов.
// Берутся из типов ntdll; если символов нет — значения по умолчанию для
// текущей разрядности. Результат кэшируется: разбор типов и поиск символов
// на каждом хипе стоил дороже самого обхода.

// Пробует подставить смещения полей из типа ntdll в offsets. При отсутствии
// символов (или отдельных полей) тихо остаются значения по умолчанию.
// pairs — массив пар [имя поля в типе, имя поля в offsets].
function applySymbolFields(offsets, typeName, pairs) {
    try {
        var type = host.getModuleType("ntdll", typeName);

        if (!type || !type.fields) {
            return;
        }

        for (var i = 0; i < pairs.length; i++) {
            if (type.fields[pairs[i][0]]) {
                offsets[pairs[i][1]] =
                    type.fields[pairs[i][0]].offset.getLowPart();
            }
        }
    } catch (error) {
        // символов ntdll нет — остаются значения по умолчанию
    }
}

var heapOffsetsCache = {};

function getHeapOffsets(pointerSize) {
    if (heapOffsetsCache[pointerSize]) {
        return heapOffsetsCache[pointerSize];
    }

    var x64 = pointerSize === 8;
    var generation = heapGeneration();
    var xp = generation === 5;
    var win7 = generation === 7;

    var offsets = {
        // _PEB
        numberOfHeaps: x64 ? 0xe8 : 0x88,
        maximumNumberOfHeaps: x64 ? 0xec : 0x8c,
        processHeaps: x64 ? 0xf0 : 0x90,
        // _HEAP: в XP/2003 Signature лежит сразу после Entry, а не в конце
        // заголовка, как в Windows 7+.
        heapSignature: xp
            ? (x64 ? 0x10 : 0x08)
            : (x64 ? (win7 ? 0xa0 : 0x98) : (win7 ? 0x64 : 0x60)),
        heapSegmentSignature: x64 ? 0x10 : 0x08,
        heapListEntry: x64 ? 0x188 : 0xdc,
        // XP/2003 перечисляют сегменты массивом _HEAP.Segments[64];
        // LastSegmentIndex — последний заполненный индекс.
        heapSegments: x64 ? 0xa0 : 0x58,
        heapLastSegmentIndex: x64 ? 0xae3 : 0x587,
        // RtlpAddHeapToProtectedList ставит 0xFFFF в ProcessHeapsListIndex:
        // _HEAP +0xD0/+0x7C, _SEGMENT_HEAP +0x1C/+0x14 (x64/x86).
        // Проверено по дизасму 17763 x86 и x64.
        heapProtectedIndex: x64 ? 0xd0 : 0x7c,
        segmentProtectedIndex: x64 ? 0x1c : 0x14,
        // ReadOnly и InternalFlags читаются только если поле есть в
        // символах: запасные смещения на старых сборках попадают в чужие поля.
        heapReadOnly: -1,
        // _SEGMENT_HEAP
        segmentSignature: x64 ? 0x10 : 0x08,
        segmentInternalFlags: -1,
        segmentListEntry: x64 ? 0x38 : 0x24
    };

    applySymbolFields(offsets, "_PEB", [
        ["NumberOfHeaps", "numberOfHeaps"],
        ["MaximumNumberOfHeaps", "maximumNumberOfHeaps"],
        ["ProcessHeaps", "processHeaps"]
    ]);

    applySymbolFields(offsets, "_HEAP", [
        ["Signature", "heapSignature"],
        ["SegmentSignature", "heapSegmentSignature"],
        ["UserContext", "heapListEntry"],
        ["Segments", "heapSegments"],
        ["LastSegmentIndex", "heapLastSegmentIndex"],
        ["ProcessHeapsListIndex", "heapProtectedIndex"],
        ["ReadOnly", "heapReadOnly"]
    ]);

    applySymbolFields(offsets, "_SEGMENT_HEAP", [
        ["Signature", "segmentSignature"],
        ["InternalFlags", "segmentInternalFlags"],
        ["ProcessHeapListIndex", "segmentProtectedIndex"],
        ["UserContext", "segmentListEntry"]
    ]);

    heapOffsetsCache[pointerSize] = offsets;
    return offsets;
}

// Описание записи связного списка ntdll!RtlpProcessHeaps.
// Запись выделяется через RtlAllocateHeap(ProcessHeap, 8, 0x30) для x64
// и 0x1C для x86 (RtlpProcessHeapsInsert).
function getHeapListLayout(pointerSize) {
    var x64 = pointerSize === 8;

    return {
        heap: x64 ? 0x10 : 0x08,
        flags: x64 ? 0x18 : 0x0c,
        size: x64 ? 0x30 : 0x1c
    };
}

// Определяет тип кучи по полю +0x10: у классического _HEAP там
// SegmentSignature (0xFFEEFFEE), у _SEGMENT_HEAP — Signature (0xDDEEDDEE).
// Именно на это поле смотрит RtlpHeapIsProtected.
function classifyHeap(address, offsets) {
    return getHeapFormat(getPointerSize()).classify(address, offsets);
}

// XP/2003: на +0x10 (x64) / +0x8 (x86) лежит _HEAP.Signature, а не
// SegmentSignature — формат заголовка тогда был другим, _SEGMENT_HEAP нет.
function classifyXpHeap(address, offsets) {
    var marker;

    try {
        marker = readUint32(address.add(offsets.heapSignature));
    } catch (error) {
        return { kind: "unknown", marker: null, error: error.message };
    }

    return marker === HEAP_SIGNATURE
        ? { kind: "heap", marker: marker }
        : { kind: "unknown", marker: marker };
}

// Vista+: на +0x10 лежит SegmentSignature (классический _HEAP) или Signature
// (_SEGMENT_HEAP).
function classifyVistaHeap(address, offsets) {
    var marker;

    try {
        marker = readUint32(address.add(offsets.segmentSignature));
    } catch (error) {
        return { kind: "unknown", marker: null, error: error.message };
    }

    if (marker === HEAP_MARKER) {
        return { kind: "heap", marker: marker };
    }

    if (marker === SEGMENT_MARKER) {
        return { kind: "segment_heap", marker: marker };
    }

    return { kind: "unknown", marker: marker };
}

// Признак protected-кучи. Основной — маркер 0xFFFF в ProcessHeapsListIndex,
// который ставят RtlpAddHeapToProtectedList и проверяет RtlpIsProtectedHeap:
// классический _HEAP +0x7C, _SEGMENT_HEAP +0x14. Дополнительно, если поля
// ReadOnly/InternalFlags есть в символах, проверяются и они.
function isProtectedHeap(address, kind, offsets) {
    if (kind !== "heap" && kind !== "segment_heap") {
        return false;
    }

    try {
        if (getHeapFormat(getPointerSize()).protectMarker) {
            var marker = kind === "segment_heap"
                ? offsets.segmentProtectedIndex
                : offsets.heapProtectedIndex;

            if (marker >= 0 &&
                (readUint32(address.add(marker)) & 0xffff) === 0xffff) {
                return true;
            }
        }

        if (kind === "segment_heap") {
            if (offsets.segmentInternalFlags < 0) {
                return false;
            }

            var flags = host.memory.readMemoryValues(
                address.add(offsets.segmentInternalFlags), 1, 2)[0];
            var value = typeof flags === "number"
                ? flags
                : flags.getLowPart();

            return (value >> 1) & 1;
        }

        if (offsets.heapReadOnly < 0) {
            return false;
        }

        var value2 = host.memory.readMemoryValues(
            address.add(offsets.heapReadOnly), 1, 1)[0];

        return (typeof value2 === "number"
            ? value2
            : value2.getLowPart()) & 1;
    } catch (error) {
        return false;
    }
}

// Обход списка с указанного узла.
function runList(attrs, flags) {
    var pointerSize = getPointerSize();
    var digits = pointerSize * 2;
    var nextOffset = attrs.nextOffset === undefined ? 0 : attrs.nextOffset;
    var bidir = attrs.prevOffset !== undefined;
    var prevOffset = bidir ? attrs.prevOffset : 0;
    var verbose = !!(flags && flags.verbose);
    var command = flags && flags.command ? flags.command : null;
    var limit = flags && flags.limit !== undefined ? flags.limit : null;

    function toHex(value) {
        return toHexAddress(value, digits);
    }

    function reportSize() {
        host.diagnostics.debugLog("size: ", formatCount(count), "\n");
    }

    function reportLimitedSize() {
        host.diagnostics.debugLog(
            "size: > ", formatCount(limit), "\n");
    }

    function reportError(message) {
        host.diagnostics.debugLog(message, "\n");
        reportSize();
    }

    var start = attrs.node;
    var startKey = addressKey(start);

    var seen = new Set();
    var current = start;
    var count = 0;
    var previousKey = null;
    var startPrevKey = null;
    var first = true;
    var stop = false;

    while (count < MAX_LIST_NODES && !stop) {
        if (limit !== null && count >= limit) {
            reportLimitedSize();
            return;
        }

        var key = addressKey(current);

        if (seen.has(key)) {
            reportError("loop detected at " + toHex(current));
            return;
        }

        seen.add(key);

        var nextAddress = addOffset(current, nextOffset);
        var values;

        try {
            values = host.memory.readMemoryValues(
                nextAddress, 1, pointerSize);
        } catch (error) {
            reportError(bidir
                ? "cannot read node at " + toHex(current)
                : "cannot read next at " + toHex(nextAddress));
            return;
        }

        if (!values || values.length === 0) {
            reportError(bidir
                ? "cannot read node at " + toHex(current)
                : "cannot read next at " + toHex(nextAddress));
            return;
        }

        var next = toInt64(values[0]);
        var nextKey = addressKey(next);
        var notes = [];
        var prevHex = "?";

        if (bidir) {
            var prevAddress = addOffset(current, prevOffset);

            try {
                var prevValues = host.memory.readMemoryValues(
                    prevAddress, 1, pointerSize);

                if (!prevValues || prevValues.length === 0) {
                    notes.push("cannot read prev at " + toHex(prevAddress));
                } else {
                    var prev = toInt64(prevValues[0]);
                    var prevKey = addressKey(prev);
                    prevHex = toHex(prev);

                    if (first) {
                        startPrevKey = prevKey;
                    } else if (prevKey !== previousKey) {
                        notes.push("broken prev: " + prevHex +
                                   ", expected " + toHex(previousKey));
                    }

                    if (nextKey === startKey && startPrevKey !== key) {
                        notes.push("broken start.prev: " +
                                   toHex(startPrevKey) +
                                   ", expected " + toHex(current));
                    }
                }
            } catch (error) {
                notes.push("cannot read prev at " + toHex(prevAddress));
            }

            previousKey = key;
            first = false;
        }

        // Адрес печатается без перевода строки: вывод -c должен начинаться
        // на той же строке. Ошибки в -v дописываются в эту же строку.
        var column = "";

        if (verbose) {
            if (bidir) {
                column = prevHex + " -> [" + toHex(current) + "] -> " +
                         toHex(next);
            } else {
                column = toHex(current);
            }

            if (notes.length) {
                column += "  ! " + notes.join("; ");
            }

            host.diagnostics.debugLog(column);
        } else {
            for (var n = 0; n < notes.length; n++) {
                host.diagnostics.debugLog(notes[n], "\n");
            }
        }

        var printed = 0;

        if (command) {
            if (verbose) {
                host.diagnostics.debugLog(" | ");

                // Первая строка: column + " | ". Значит '|' стоит на позиции
                // column.length + 1, продолжение выравнивается туда же.
                var filler = spaces(column.length + 1) + "| ";
                printed = executeForNode(command, toHex(current), filler);
            } else {
                // Без -v первой колонки нет: продолжения идут как есть.
                printed = executeForNode(command, toHex(current), null);
            }
        }

        if (verbose && printed === 0) {
            host.diagnostics.debugLog("\n");
        }

        count++;

        current = next;

        if (nextKey === startKey) {
            stop = true;
        }
    }

    reportSize();
}

// Обход std::map (красно-чёрное дерево) в порядке Left, Self, Right.
// Раскладка служебных полей узла одинакова для любого типа значения:
// +0 _Left, +<ptr> _Parent, +2*<ptr> _Right, +3*<ptr> _Color, +3*<ptr>+1 _Isnil.
function runTree(attrs, flags) {
    var pointerSize = getPointerSize();
    var digits = pointerSize * 2;
    var parentOffset = pointerSize;
    var isnilOffset = pointerSize * 3 + 1;
    var verbose = !!(flags && flags.verbose);
    var limit = flags && flags.limit !== undefined ? flags.limit : null;
    var command = flags && flags.command ? flags.command : null;
    var useRoot = limit === null;

    function toHex(value) {
        return toHexAddress(value, digits);
    }

    function readPointer(address) {
        var values = host.memory.readMemoryValues(address, 1, pointerSize);
        if (!values || values.length === 0) {
            throw new Error("cannot read pointer at " + toHex(address));
        }
        return toInt64(values[0]);
    }

    function readIsnil(node) {
        var flags = host.memory.readMemoryValues(
            addOffset(node, isnilOffset), 1, 1);
        if (!flags || flags.length === 0) {
            throw new Error("cannot read node at " + toHex(node));
        }
        return flags[0] !== 0;
    }

    // _Left, _Parent, _Right одним чтением: проверка _Parent не добавляет
    // обращений к памяти.
    function readNode(node) {
        var values = host.memory.readMemoryValues(node, 3, pointerSize);
        if (!values || values.length < 3) {
            throw new Error("cannot read node at " + toHex(node));
        }

        return {
            left: toInt64(values[0]),
            parent: toInt64(values[1]),
            right: toInt64(values[2])
        };
    }

    // Поднимаемся по _Parent до головного узла (sentinel). Для валидного
    // дерева цепочка из любой ноды приводит к head.
    function findHead(node) {
        var current = node;
        var seenParents = new Set();

        for (;;) {
            var key = addressKey(current);

            if (seenParents.has(key)) {
                host.diagnostics.debugLog(
                    "loop detected at " + toHex(current), "\n");
                return null;
            }

            seenParents.add(key);

            if (readIsnil(current)) {
                return current;
            }

            current = readPointer(addOffset(current, parentOffset));
        }
    }

    var head = null;
    var root;

    if (useRoot) {
        try {
            head = findHead(attrs.node);

            if (head === null) {
                host.diagnostics.debugLog("size: ", formatCount(0), "\n");
                return;
            }

            root = readPointer(addOffset(head, parentOffset));
        } catch (error) {
            host.diagnostics.debugLog(
                "cannot read node at " + toHex(attrs.node), "\n");
            host.diagnostics.debugLog("size: ", formatCount(0), "\n");
            return;
        }
    } else {
        root = attrs.node;
    }

    var seen = new Set();
    var count = 0;
    var failed = false;
    var truncated = false;
    var firstNode = null;
    var lastNode = null;

    function visit(node, expectedParent) {
        if (failed || truncated) {
            return;
        }

        var info;
        var isnil;

        // _Isnil помечает головной узел (sentinel). Проверяем до seen и до
        // лимита: sentinel не элемент, поэтому не должен включать усечение.
        try {
            info = readNode(node);
            isnil = readIsnil(node);
        } catch (error) {
            host.diagnostics.debugLog(
                "cannot read node at " + toHex(node), "\n");
            failed = true;
            return;
        }

        if (isnil) {
            return;
        }

        if (limit !== null && count >= limit) {
            truncated = true;
            return;
        }

        var key = addressKey(node);

        if (seen.has(key)) {
            host.diagnostics.debugLog("loop detected at " + toHex(node), "\n");
            return;
        }

        seen.add(key);

        // обратная ссылка: _Parent ребёнка должен указывать на текущий узел.
        if (expectedParent !== null &&
            addressKey(info.parent) !== addressKey(expectedParent)) {
            host.diagnostics.debugLog(
                "broken parent at " + toHex(node) + ": " +
                toHex(info.parent) + ", expected " + toHex(expectedParent),
                "\n");
        }

        visit(info.left, node);

        if (!failed && !truncated) {
            var column = "";

            if (verbose) {
                column = toHex(node);
                host.diagnostics.debugLog(column);
            }

            if (command) {
                if (verbose) {
                    host.diagnostics.debugLog(" | ");

                    // Как в list: '|' у первой строки стоит на позиции
                    // column.length + 1, продолжение выравнивается туда же.
                    var filler = spaces(column.length + 1) + "| ";
                    var printed = executeForNode(
                        command, toHex(node), filler);

                    if (printed === 0) {
                        host.diagnostics.debugLog("\n");
                    }
                } else {
                    // Без -v первой колонки нет: продолжения идут как есть.
                    executeForNode(command, toHex(node), null);
                }
            } else if (verbose) {
                host.diagnostics.debugLog("\n");
            }

            if (firstNode === null) {
                firstNode = node;
            }
            lastNode = node;
            count++;
        }

        visit(info.right, node);
    }

    visit(root, useRoot ? head : null);

    // Якоря головного узла: крайние элементы дерева.
    if (useRoot && !failed && !truncated && count > 0) {
        try {
            var headInfo = readNode(head);

            if (addressKey(firstNode) !== addressKey(headInfo.left)) {
                host.diagnostics.debugLog(
                    "broken first: " + toHex(headInfo.left) +
                    ", expected " + toHex(firstNode), "\n");
            }

            if (addressKey(lastNode) !== addressKey(headInfo.right)) {
                host.diagnostics.debugLog(
                    "broken last: " + toHex(headInfo.right) +
                    ", expected " + toHex(lastNode), "\n");
            }
        } catch (error) {
            host.diagnostics.debugLog(
                "cannot read head at " + toHex(head), "\n");
        }
    }

    if (useRoot) {
        host.diagnostics.debugLog("head: ", toHex(head), "\n");
    }

    if (truncated) {
        host.diagnostics.debugLog(
            "size: > ", formatCount(limit), "\n");
    } else {
        host.diagnostics.debugLog("size: ", formatCount(count), "\n");
    }
}

// ---------------------------------------------------------------------------
// Обход содержимого хипа.
//
// Формат блока (_HEAP_ENTRY) и проверка цепочки восстановлены по дизасму
// ntdll!RtlpWalkHeap (26100):
//
//   mov  eax,[rbp+8]              ; первые 4 байта заголовка блока
//   test [rbx+7Ch],eax            ; EncodeFlagMask & raw != 0 => закодирован
//   xor  ax,word ptr [rbx+88h]    ; Size         ^= Encoding.Size
//   xor  dx,word ptr [rbx+8Ch]    ; PreviousSize ^= Encoding.PreviousSize
//   movzx eax,byte ptr [rbp+0Ah]  ; Flags
//   movzx eax,byte ptr [rbp+0Fh]  ; UnusedBytes
//   shl  rax,4                    ; размеры в 16-байтных единицах
//
// Занятость — младший бит Flags. Биты 0x80 в UnusedBytes помечают блок,
// внутри которого живут LFH-подсегменты (RtlpWalkLFHBlock).
//
// Сегменты: _HEAP.SegmentList -> _HEAP_SEGMENT.SegmentListEntry.
// Незакоммиченные диапазоны: _HEAP.UCRList (не UCRSegmentList — там список
// сегментов, в которых лежат сами дескрипторы).
// ---------------------------------------------------------------------------

// Приводит значение к Number (на x86 приходит Number, на x64 — Int64).
function heapValue(value) {
    return typeof value === "number" ? value : value.getLowPart();
}

// Сравнение Int64 без риска потери точности.
function compareAddress(left, right) {
    var lh = left.getHighPart();
    var rh = right.getHighPart();

    if (lh !== rh) {
        return lh < rh ? -1 : 1;
    }

    var ll = left.getLowPart() >>> 0;
    var rl = right.getLowPart() >>> 0;

    if (ll === rl) {
        return 0;
    }

    return ll < rl ? -1 : 1;
}

function isNullAddress(value) {
    return value.getHighPart() === 0 && value.getLowPart() === 0;
}

// 64-битное значение как пара 32-битных половин. Нужно там, где арифметика
// выходит за 53 бита: адреса, сдвиги, XOR с 40-битными кодовыми словами.
// BigInt есть только в новом провайдере, поэтому счёт идёт по половинам.
// Принимает Int64, а на x86 — пришедший из readMemoryValues Number.
function addressParts(value) {
    if (typeof value === "number") {
        return { lo: value >>> 0, hi: 0 };
    }

    return { lo: value.getLowPart() >>> 0, hi: value.getHighPart() >>> 0 };
}

function xor32(left, right) {
    return (left ^ right) >>> 0;
}

// XOR двух 64-битных значений, заданных половинами.
function xorParts(left, right) {
    return { lo: xor32(left.lo, right.lo), hi: xor32(left.hi, right.hi) };
}

// Логический сдвиг вправо на 4 с переносом из старшей половины в младшую.
function shiftRight4(value) {
    return {
        lo: ((value.lo >>> 4) | (value.hi << 28)) >>> 0,
        hi: value.hi >>> 4
    };
}

// Сдвиг влево на 4 с переносом из младшей половины в старшую.
function shiftLeft4(value) {
    return {
        lo: (value.lo << 4) >>> 0,
        hi: ((value.hi << 4) | (value.lo >>> 28)) >>> 0
    };
}

// Смещения полей для обхода. Берутся из типов ntdll, при отсутствии
// символов остаются значения для текущей разрядности. Кэш обязателен:
// функция вызывается для каждого хипа и каждого LFH-подсегмента.
var heapWalkOffsetsCache = {};

// Копирует значения из source в target (оба — плоские словари смещений).
function assignOffsets(target, source) {
    for (var key in source) {
        if (Object.prototype.hasOwnProperty.call(source, key)) {
            target[key] = source[key];
        }
    }
}

// Запасная раскладка по умолчанию (Windows 8.1/10), по разрядности.
// Отличия поколений накладываются поверх в heapWalkDeltaOffsets.
var heapWalkBaseOffsets = {
    4: {
        encodeFlagMask: 0x04c,
        encoding: 0x050,
        heapSegments: 0x058,          // XP/2003: массив сегментов
        heapLastSegmentIndex: 0x587,  // XP/2003: последний заполненный индекс
        segmentList: 0x0a4,
        virtualAllocdBlocks: 0x09c,
        ucrList: 0x08c,
        frontEndHeap: 0x0e4,
        frontEndHeapType: 0x0ea,
        totalFreeSize: 0x084,
        segmentLink: 0x010,
        segmentSignature: 0x008,
        segmentHeap: 0x018,
        segmentBase: 0x01c,
        segmentPages: 0x020,
        segmentFirst: 0x024,
        segmentLast: 0x028,
        segmentUcr: -1,
        vaCommit: 0x010,
        vaReserve: 0x014,
        // BusyBlock — заголовок _HEAP_ENTRY внутри _HEAP_VIRTUAL_ALLOC_ENTRY.
        // RtlpWalkHeap берёт его как node + 0x18 (x86) и разбирает общим путём.
        vaBusyBlock: 0x018,
        // _HEAP_UCR_DESCRIPTOR: Address на +0x10, Size на +0x14.
        ucrAddress: 0x010,
        ucrSize: 0x014,
        // Ранний LFH XP/2003: зона в данных busy-записи. Смещения заданы от
        // начала данных (entry + гранула), а не от начала записи.
        xpSignature: 12,    // 3 * ptr
        xpFirst: 16,        // 4 * ptr
        xpSubFirst: 4,      // ptr
        xpSubBlockSize: 0x010,
        xpSubBlockCount: 0x014,
        lfhBuckets: 0x180,
        lfhAvailable: 0x014,
        lfhFull: 0x01c,
        lfhBlockSize: 0x01c,
        lfhFreeCount: 0x014,
        lfhBlockCount: 0x016,
        // _HEAP_USERDATA_HEADER — заголовок данных внутренней LFH-записи.
        // SubSegment (+0) указывает на дескриптор подсегмента, Signature — метка
        // LFH (0xF0E0D0C0). С Windows 10 здесь же EncodedOffsets — закодированное
        // смещение первого блока (RtlpGetFirstBlockAddress).
        udhSubSegment: 0x000,
        udhSignature: 0x00c,
        udhEncodedOffsets: 0x010,
        // FirstAllocationOffset — смещение первого блока от UDH в Windows 8.
        // В Windows 10 его заменил EncodedOffsets.
        udhFirstOffset: 0x010,
        // BusyBitmap — _RTL_BITMAP (x86): SizeOfBitMap и Buffer.
        udhBitmapSize: 0x014,
        udhBitmapBuffer: 0x018,
        // _HEAP_SUBSEGMENT — дескриптор подсегмента: BlockSize в гранулах,
        // Flags (младшие 2 бита — крупный резерв) и BlockCount.
        subBlockSize: 0x014,
        subFlags: 0x016,
        subBlockCount: 0x018,
        subUserBlocks: 0x004
    },
    8: {
        encodeFlagMask: 0x07c,
        encoding: 0x080,
        heapSegments: 0x0a0,
        heapLastSegmentIndex: 0xae3,
        segmentList: 0x120,
        virtualAllocdBlocks: 0x110,
        ucrList: 0x0f0,
        frontEndHeap: 0x198,
        frontEndHeapType: 0x1a2,
        totalFreeSize: 0x0c0,
        segmentLink: 0x018,
        segmentSignature: 0x010,
        segmentHeap: 0x028,
        segmentBase: 0x030,
        segmentPages: 0x038,
        segmentFirst: 0x040,
        segmentLast: 0x048,
        segmentUcr: -1,
        vaCommit: 0x020,
        vaReserve: 0x028,
        vaBusyBlock: 0x030,
        ucrAddress: 0x020,
        ucrSize: 0x028,
        xpSignature: 24,
        xpFirst: 32,
        xpSubFirst: 8,
        xpSubBlockSize: 0x018,
        xpSubBlockCount: 0x01c,
        lfhBuckets: 0x1c0,
        lfhAvailable: 0x018,
        lfhFull: 0x028,
        lfhBlockSize: 0x028,
        lfhFreeCount: 0x020,
        lfhBlockCount: 0x022,
        udhSubSegment: 0x000,
        udhSignature: 0x014,
        udhEncodedOffsets: 0x018,
        udhFirstOffset: 0x018,
        udhBitmapSize: 0x020,
        udhBitmapBuffer: 0x028,
        subBlockSize: 0x024,
        subFlags: 0x026,
        subBlockCount: 0x028,
        subUserBlocks: 0x008
    }
};

// Отличия поколений от базы, по коду heapGeneration().
var heapWalkDeltaOffsets = {
    5: {  // XP/2003: сегменты массивом, UCR в сегменте, ранний LFH, список
          // крупных блоков сразу после AlignMask.
        4: {
            virtualAllocdBlocks: 0x050,
            ucrList: -1,
            frontEndHeap: 0x580,
            frontEndHeapType: 0x586,
            totalFreeSize: 0x028,
            segmentBase: 0x018,
            segmentPages: 0x01c,
            segmentFirst: 0x020,
            segmentLast: 0x024,
            segmentUcr: 0x030,    // цепочка _HEAP_UNCOMMMTTED_RANGE: Next +0, Address, Size
            ucrAddress: 4,
            ucrSize: 8
        },
        8: {
            virtualAllocdBlocks: 0x090,
            ucrList: -1,
            frontEndHeap: 0xad8,
            frontEndHeapType: 0xae2,
            totalFreeSize: 0x040,
            segmentBase: 0x028,
            segmentPages: 0x030,
            segmentFirst: 0x038,
            segmentLast: 0x040,
            segmentUcr: 0x050,
            ucrAddress: 8,
            ucrSize: 16
        }
    },
    7: {  // Windows 7: AlignRound/AlignMask и _INTERLOCK_SEQ сдвигают поля;
          // BusyBitmap в UDH нет.
        4: {
            segmentList: 0x0a8,
            virtualAllocdBlocks: 0x0a0,
            ucrList: 0x090,
            frontEndHeap: 0x0d4,
            frontEndHeapType: 0x0da,
            totalFreeSize: 0x078,
            subBlockSize: 0x010,
            subFlags: 0x012,
            subBlockCount: 0x014
        },
        8: {
            segmentList: 0x128,
            virtualAllocdBlocks: 0x118,
            ucrList: 0x0f8,
            frontEndHeap: 0x178,
            frontEndHeapType: 0x182,
            totalFreeSize: 0x0c8,
            udhSignature: 0x018,
            subBlockSize: 0x018,
            subFlags: 0x01a,
            subBlockCount: 0x01c
        }
    },
    8: {  // Windows 8: FrontEndHeap/FrontEndHeapType ещё по старому смещению.
        4: {
            frontEndHeap: 0x0d0,
            frontEndHeapType: 0x0d6
        },
        8: {
            frontEndHeap: 0x170,
            frontEndHeapType: 0x17a
        }
    }
};

function getHeapWalkOffsets(pointerSize) {
    if (heapWalkOffsetsCache[pointerSize]) {
        return heapWalkOffsetsCache[pointerSize];
    }

    var offsets = {};

    assignOffsets(offsets, heapWalkBaseOffsets[pointerSize]);

    var delta = heapWalkDeltaOffsets[heapGeneration()];
    if (delta && delta[pointerSize]) {
        assignOffsets(offsets, delta[pointerSize]);
    }

    applySymbolFields(offsets, "_HEAP", [
        ["EncodeFlagMask", "encodeFlagMask"],
        ["Encoding", "encoding"],
        ["Segments", "heapSegments"],
        ["LastSegmentIndex", "heapLastSegmentIndex"],
        ["SegmentList", "segmentList"],
        ["VirtualAllocdBlocks", "virtualAllocdBlocks"],
        ["UCRList", "ucrList"],
        ["FrontEndHeap", "frontEndHeap"],
        ["FrontEndHeapType", "frontEndHeapType"],
        ["TotalFreeSize", "totalFreeSize"]
    ]);

    applySymbolFields(offsets, "_HEAP_SEGMENT", [
        ["SegmentSignature", "segmentSignature"],
        ["SegmentListEntry", "segmentLink"],
        ["Heap", "segmentHeap"],
        ["BaseAddress", "segmentBase"],
        ["NumberOfPages", "segmentPages"],
        ["FirstEntry", "segmentFirst"],
        ["LastValidEntry", "segmentLast"],
        ["UnCommittedRanges", "segmentUcr"]
    ]);

    applySymbolFields(offsets, "_HEAP_VIRTUAL_ALLOC_ENTRY", [
        ["CommitSize", "vaCommit"],
        ["ReserveSize", "vaReserve"],
        ["BusyBlock", "vaBusyBlock"]
    ]);

    applySymbolFields(offsets, "_HEAP_UCR_DESCRIPTOR", [
        ["Address", "ucrAddress"],
        ["Size", "ucrSize"]
    ]);

    applySymbolFields(offsets, "_HEAP_UNCOMMMTTED_RANGE", [
        ["Address", "ucrAddress"],
        ["Size", "ucrSize"]
    ]);

    applySymbolFields(offsets, "_HEAP_LFH_CONTEXT", [
        ["Buckets", "lfhBuckets"]
    ]);

    applySymbolFields(offsets, "_HEAP_USERDATA_HEADER", [
        ["SubSegment", "udhSubSegment"],
        ["Signature", "udhSignature"],
        ["EncodedOffsets", "udhEncodedOffsets"]
    ]);

    applySymbolFields(offsets, "_HEAP_SUBSEGMENT", [
        ["BlockSize", "subBlockSize"],
        ["Flags", "subFlags"],
        ["BlockCount", "subBlockCount"],
        ["UserBlocks", "subUserBlocks"]
    ]);

    // BusyBitmap вложен в _HEAP_USERDATA_HEADER: смещения udhBitmapSize и
    // udhBitmapBuffer уже заданы от начала UDH, а тип _RTL_BITMAP_EX даёт
    // смещения от начала самого битмапа. Подстановка через applySymbolFields
    // здесь не годится.

    heapWalkOffsetsCache[pointerSize] = offsets;
    return offsets;
}

// LFH-ключ процесса: ntdll!RtlpLFHKey.
// На x64 это 64-битное значение (в Windows 7 — младшие 32 бита, в Windows 8+
// старшая половина участвует в декодировании подсегмента); на x86 — dword.
// Возвращается как {low, high} в 32-битных половинах: сам ключ не влезает
// в Number, а склеивать его в строку для арифметики неудобно.
//
// Адрес символа кэшируется: readLfhKey вызывается для каждой LFH-зоны, а
// разрешение символа через ExecuteCommand стоит несоизмеримо дороже чтения
// самого ключа.
var lfhKeySymbolAddress;

function readLfhKey() {
    if (lfhKeySymbolAddress === undefined) {
        lfhKeySymbolAddress = tryEvaluateAddress("ntdll!RtlpLFHKey");
    }

    var address = lfhKeySymbolAddress;

    if (address === null) {
        // Символа нет — остаётся значение, выведенное из подсегмента (если его
        // уже нашли) или null. Саму попытку делает cachedLfhKey.
        return derivedLfhKey;
    }

    try {
        var key;

        if (getPointerSize() === 8) {
            var words = host.memory.readMemoryValues(address, 2, 4);

            key = {
                low: heapValue(words[0]) >>> 0,
                high: heapValue(words[1]) >>> 0
            };
        } else {
            key = { low: heapValue(host.memory.readMemoryValues(
                address, 1, 4)[0]) >>> 0, high: 0 };
        }

        // В XP/2003 нулевой RtlpLFHKey означает, что ключ ещё не задан:
        // его нужно вывести из зоны.
        if (getHeapFormat(getPointerSize()).zeroKeyUnset &&
            key.low === 0 && key.high === 0) {
            return derivedLfhKey;
        }

        return key;
    } catch (error) {
        return derivedLfhKey;
    }
}

// Выведенный ключ запоминается на процесс: ntdll!RtlpLFHKey один на процесс,
// поэтому разбирать подсегменты для каждого хипа не нужно. Кэшируется только
// успех: если в первом хипе LFH не оказалось, следующий хип попробует снова.
var derivedLfhKey = null;

function cachedLfhKey(ctx) {
    if (derivedLfhKey === null) {
        derivedLfhKey = ctx.format.deriveKey(
            ctx.heap, ctx.offsets, ctx.encoding, ctx.is64);
    }

    return derivedLfhKey;
}

// Кодировщик заголовков: EncodeFlagMask и Encoding из _HEAP.
// Encoding — это не размеры, а XOR-ключ, которым закодированы заголовки
// блоков. На x64 нужные байты лежат в младших двух dword'ах по +8/+12,
// на x86 — в единственных двух dword'ах по +0/+4.
//
// EncodeFlagMask — не ключ, а признак: при нулевой маске блоки не
// кодируются, поэтому ключ считается нулевым.
function readHeapEncoding(ctx) {
    // В XP/2003 _HEAP.Encoding и EncodeFlagMask отсутствуют: заголовки не
    // кодируются. Ключ печатается нулевым, как и при нулевой маске.
    if (!ctx.format.encodeHeaders) {
        return {
            encodeFlagMask: 0,
            size: 0,
            previousSize: 0,
            flags: 0,
            lowKey: 0,
            highKey: 0,
            keyHex: "0"
        };
    }

    try {
        var mask = readUint32(ctx.heap.add(ctx.offsets.encodeFlagMask));
        var at = ctx.heap.add(ctx.offsets.encoding);
        var words = host.memory.readMemoryValues(at, ctx.is64 ? 4 : 2, 4);

        if (!words || words.length < (ctx.is64 ? 4 : 2)) {
            return null;
        }

        var lowWord = heapValue(ctx.is64 ? words[2] : words[0]);
        var highWord = heapValue(ctx.is64 ? words[3] : words[1]);

        if (mask === 0) {
            lowWord = 0;
            highWord = 0;
        }

        return {
            encodeFlagMask: mask,
            size: lowWord & 0xffff,
            previousSize: highWord & 0xffff,
            flags: (lowWord >>> 16) & 0xff,
            // Младшая и старшая половины ключа по отдельности: на x64
            // компакт-заголовок записи (+8) кодируется старшей половиной.
            lowKey: lowWord >>> 0,
            highKey: highWord >>> 0,
            // Для вывода — без ведущих нулей: это свойство кучи, а не
            // повторяющаяся строка, выравнивать нечего. Склейка через строки,
            // потому что 64-битное значение не влезает в Number.
            keyHex: joinKey(highWord >>> 0, lowWord >>> 0)
        };
    } catch (error) {
        return null;
    }
}

// Ключ без ведущих нулей: старшая половина печатается как есть, младшая —
// восемью цифрами, чтобы граница половин не размывалась.
function joinKey(highWord, lowWord) {
    return highWord === 0
        ? (lowWord >>> 0).toString(16)
        : (highWord >>> 0).toString(16) + hex8(lowWord >>> 0);
}

// Восемь hex-цифр dword'а без префикса.
function hex8(value) {
    var text = (value >>> 0).toString(16);
    while (text.length < 8) {
        text = "0" + text;
    }
    return text;
}

// Декодирует заголовок блока: раскладку даёт профиль поколения.
// format можно передать из обхода, чтобы не дёргать кэш на каждый блок.
function decodeHeapEntry(entryAddress, encoding, is64, format) {
    if (format === undefined) {
        format = getHeapFormat(getPointerSize());
    }

    return format.decodeHeader(entryAddress, encoding, is64);
}

// Компакт-заголовок Vista+.
// x64: заголовок 16 байт (Size/Flags в +8, PreviousSize/Unused в +12),
//      размеры в 16-байтных единицах.
// x86: заголовок 8 байт (Size/Flags в +0, PreviousSize/Unused в +4),
//      размеры в 8-байтных единицах (Granularity = 8).
//
// Помимо размеров кодируются и флаги: Flags ^= Encoding.Flags.
// SmallTagIndex — контрольная сумма заголовка: sizeLo ^ sizeHi ^ Flags
// (RtlpValidateHeapEntry).
function decodeCompactHeader(entryAddress, encoding, is64) {
    var words = host.memory.readMemoryValues(entryAddress, is64 ? 4 : 2, 4);

    if (!words || words.length < (is64 ? 4 : 2)) {
        throw new Error("cannot read entry at " + entryAddress.toString(16));
    }

    var raw = heapValue(is64 ? words[2] : words[0]);
    var tail = heapValue(is64 ? words[3] : words[1]);

    var unit = is64 ? 16 : 8;
    var sizeUnits = raw & 0xffff;
    var flags = (raw >>> 16) & 0xff;
    var tag = (raw >>> 24) & 0xff;
    var prevUnits = tail & 0xffff;
    var unused = (tail >>> 24) & 0xff;
    var encoded = false;

    if (encoding && (raw & encoding.encodeFlagMask) !== 0) {
        encoded = true;
        sizeUnits = (sizeUnits ^ encoding.size) & 0xffff;
        prevUnits = (prevUnits ^ encoding.previousSize) & 0xffff;
        flags = (flags ^ encoding.flags) & 0xff;
        // Ключ покрывает весь dword, поэтому SmallTagIndex тоже кодируется.
        tag = (tag ^ (encoding.lowKey >>> 24)) & 0xff;
    }

    // SmallTagIndex == sizeLo ^ sizeHi ^ Flags (RtlpValidateHeapEntry).
    // При нулевой маске блоки не кодируются и проверка не применяется.
    var checksum = ((sizeUnits & 0xff) ^ ((sizeUnits >>> 8) & 0xff) ^ flags) & 0xff;
    var checksumOk = !encoded || checksum === tag;

    return {
        size: sizeUnits * unit,
        prev: prevUnits * unit,
        flags: flags,
        unused: unused,
        busy: (flags & 1) !== 0,
        lfh: (unused & 0x80) !== 0,
        checksumOk: checksumOk,
        // Для сообщения о расхождении: вычисленное и записанное значения.
        checksum: checksum,
        tag: tag
    };
}

// Заголовок _HEAP_ENTRY в XP/2003. Раскладка другая: Size и PreviousSize
// занимают один dword, а поля SmallTagIndex/Flags/UnusedBytes/SegmentIndex —
// второй (x64: dwords по +8/+0xC; x86: по +0/+4). Кодирования и контрольной
// суммы нет — RtlWalkHeap читает поля напрямую.
//
// Если UnusedBytes равен 0xFF, точное значение лежит в конце блока: последний
// указатель записи (RtlAllocateHeapSlowly). RtlWalkHeap берёт его целиком.
function decodeXpHeader(entryAddress, encoding, is64) {
    var words = host.memory.readMemoryValues(entryAddress, is64 ? 4 : 2, 4);

    if (!words || words.length < (is64 ? 4 : 2)) {
        throw new Error("cannot read entry at " + entryAddress.toString(16));
    }

    var raw = heapValue(is64 ? words[2] : words[0]);
    var tail = heapValue(is64 ? words[3] : words[1]);
    var unit = is64 ? 16 : 8;

    var sizeUnits = raw & 0xffff;
    var prevUnits = (raw >>> 16) & 0xffff;
    var tag = tail & 0xff;
    var flags = (tail >>> 8) & 0xff;
    var unused = (tail >>> 16) & 0xff;
    var segment = (tail >>> 24) & 0xff;
    var busy = (flags & 1) !== 0;

    // 0xFF — маркер: реальный UnusedBytes записан в последнем указателе блока.
    // Для LFH-блока (SegmentIndex 0xFF) размер берётся из подсегмента, но такие
    // блоки разбирает отдельный обход зоны, а не цепочка записей.
    if (busy && unused === 0xff && segment !== 0xff && sizeUnits > 0) {
        try {
            var tailAddress = entryAddress.add(
                sizeUnits * unit - getPointerSize());
            unused = heapValue(readPointerAt(tailAddress)) >>> 0;
        } catch (error) {
            // поле недоступно — оставляем маркер
        }
    }

    return {
        size: sizeUnits * unit,
        prev: prevUnits * unit,
        flags: flags,
        // У свободной записи UnusedBytes не имеет смысла: RtlWalkHeap для неё
        // считает размер как Size, не вычитая поле.
        unused: busy ? unused : 0,
        busy: busy,
        // Бит 0x08 в XP/2003 — не обёртка LFH: ранний LFH живёт в отдельной
        // зоне, которую ищут по сигнатуре.
        lfh: false,
        checksumOk: true,
        checksum: 0,
        tag: tag
    };
}

// Обходит двусвязный список и возвращает адреса базовых структур.
// head — адрес поля связи в голове списка, linkOffset — смещение поля связи
// внутри базовой структуры.
function collectList(head, linkOffset, limit) {
    var headKey = addressKey(head);
    var current = readPointerAt(head);
    var result = [];
    var seen = new Set();

    while (addressKey(current) !== headKey) {
        var key = addressKey(current);

        if (seen.has(key) || result.length >= limit) {
            break;
        }

        seen.add(key);
        result.push(current.subtract(linkOffset));
        current = readPointerAt(current);
    }

    return result;
}

// Обходит список хипов процесса и возвращает дедуплицированный массив адресов
// куч. Основной источник — связный список ntdll!RtlpProcessHeaps (Windows 10
// 2004+, проверено на 26100); если символа нет (17763) или он не резолвится,
// берётся PEB.ProcessHeaps[0..NumberOfHeaps-1]. Оба источника сливаются без
// дублей по адресу.
//
// report — необязательный колбэк диагностики. Если передан, печатаются цикл в
// списке, битый счётчик PEB и ошибки чтения; без него ошибки игнорируются
// молча — вызывающий получает то, что удалось собрать.
//
// Возвращает { heaps, usedList, pebFailed }: usedList — true, если связный
// список RtlpProcessHeaps удалось пройти целиком; pebFailed — true, если
// чтение PEB упало. Сочетание pebFailed && !usedList означает, что куч
// собрать не удалось вовсе — это решает вызывающий.
function collectProcessHeaps(offsets, listLayout, report) {
    var heaps = [];
    var seen = new Set();
    var usedList = false;
    var pebFailed = false;
    var digits = getPointerSize() * 2;

    function add(heap) {
        if (isNullAddress(heap)) {
            return;
        }

        var key = addressKey(heap);

        if (!seen.has(key)) {
            seen.add(key);
            heaps.push(heap);
        }
    }

    // Связный список ntdll!RtlpProcessHeaps.
    try {
        var head = tryEvaluateAddress("ntdll!RtlpProcessHeaps");

        if (head !== null) {
            var headKey = addressKey(head);
            var current = readPointerAt(head);
            var hops = new Set();
            var count = 0;

            while (addressKey(current) !== headKey && count < MAX_HEAPS) {
                var key = addressKey(current);

                if (hops.has(key)) {
                    if (report) {
                        report("heap: " + toHexAddress(current, digits) +
                               ": loop in process heap list");
                    }
                    break;
                }

                hops.add(key);
                add(readPointerAt(current.add(listLayout.heap)));
                count++;
                current = readPointerAt(current);
            }

            usedList = true;
        }
    } catch (error) {
        if (report) {
            report("process heaps: " + error.message);
        }
    }

    // PEB.ProcessHeaps — резервный источник.
    try {
        var peb = getPebAddress();
        var number = readUint32(peb.add(offsets.numberOfHeaps));
        var maximum = readUint32(peb.add(offsets.maximumNumberOfHeaps));
        var array = readPointerAt(peb.add(offsets.processHeaps));
        var count = number;

        if (number > maximum) {
            if (report) {
                report("peb: broken heap count " + number +
                       ", maximum " + maximum);
            }
            count = maximum;
        }

        if (count > MAX_HEAPS) {
            if (report) {
                report("peb: heap count " + count +
                       " limited to " + MAX_HEAPS);
            }
            count = MAX_HEAPS;
        }

        if (count > 0 && !isNullAddress(array)) {
            var values = host.memory.readMemoryValues(
                array, count, getPointerSize());

            if (!values || values.length < count) {
                throw new Error("cannot read ProcessHeaps at " +
                                toHexAddress(array, digits));
            }

            for (var i = 0; i < count; i++) {
                add(toInt64(values[i]));
            }
        }
    } catch (error) {
        pebFailed = true;

        if (report) {
            report((usedList ? "peb: " : "process heaps: ") + error.message);
        }
    }

    return { heaps: heaps, usedList: usedList, pebFailed: pebFailed };
}

// Незакоммиченные диапазоны хипа: массив { start, end }.
function readUncommittedRanges(heap, offsets) {
    var ranges = [];

    try {
        var descriptors = collectList(
            heap.add(offsets.ucrList), 0, 0x1000);

        for (var i = 0; i < descriptors.length; i++) {
            var start = readPointerAt(
                descriptors[i].add(offsets.ucrAddress));
            var size = readPointerAt(
                descriptors[i].add(offsets.ucrSize));

            ranges.push({
                start: start,
                end: start.add(size),
                size: size
            });
        }
    } catch (error) {
        // список недоступен — работаем без пропусков
    }

    return ranges;
}

// Сегменты кучи. Vista+ — кольцо _HEAP.SegmentList; XP/2003 — массив
// _HEAP.Segments[0..LastSegmentIndex]. report получает текст о битом индексе,
// чтобы вызывающий сам решил, как его напечатать.
function collectHeapSegments(heap, offsets, report) {
    if (!getHeapFormat(getPointerSize()).staticSegments) {
        return collectList(heap.add(offsets.segmentList),
                           offsets.segmentLink, 0x1000);
    }

    var last = readUint8(heap.add(offsets.heapLastSegmentIndex));

    if (last >= XP_MAX_SEGMENTS) {
        if (report) {
            report("invalid LastSegmentIndex 0x" + last.toString(16));
        }
        last = XP_MAX_SEGMENTS - 1;
    }

    var result = [];
    var pointerSize = getPointerSize();

    for (var index = 0; index <= last; index++) {
        var segment = readPointerAt(heap.add(
            offsets.heapSegments + index * pointerSize));

        if (isNullAddress(segment)) {
            break;
        }

        result.push(segment);
    }

    return result;
}

// Незакоммиченные диапазоны сегмента в XP/2003: односвязная цепочка
// _HEAP_UNCOMMMTTED_RANGE (Next +0, Address, Size). Это не кольцо, поэтому
// обход заканчивается на NULL.
function readXpUncommittedRanges(segment, offsets) {
    var ranges = [];

    try {
        var current = readPointerAt(segment.add(offsets.segmentUcr));
        var seen = new Set();

        while (!isNullAddress(current) && ranges.length < 0x1000) {
            var key = addressKey(current);

            if (seen.has(key)) {
                break;
            }

            seen.add(key);

            var start = readPointerAt(current.add(offsets.ucrAddress));
            var size = readPointerAt(current.add(offsets.ucrSize));

            ranges.push({
                start: start,
                end: start.add(size),
                size: size
            });

            current = readPointerAt(current);
        }
    } catch (error) {
        // цепочка оборвалась — работаем с прочитанной частью
    }

    return ranges;
}

function findUncommittedRange(ranges, address) {
    for (var i = 0; i < ranges.length; i++) {
        if (compareAddress(address, ranges[i].start) >= 0 &&
            compareAddress(address, ranges[i].end) < 0) {
            return ranges[i];
        }
    }

    return null;
}

// Значение поля фиксированной ширины — hex без префикса 0x, с ведущими
// нулями. Ширины подобраны по предельным значениям полей (см. AGENTS.md):
// размеры и смещения 5, флаги и unused 2, индекс LFH-блока 3.
// Принимает и Number, и Int64: у обоих есть toString(radix).
function hexField(width, value) {
    var text = value.toString(16);

    // Отрицательное значение — признак битых данных: не дополняем, чтобы
    // минус не терялся за ведущими нулями.
    if (text.charAt(0) === "-") {
        return text;
    }

    while (text.length < width) {
        text = "0" + text;
    }

    return text;
}

// Значение поля, выровненное пробелами слева: числа не искажаются ведущими
// нулями, а колонки всё равно совпадают.
function padField(width, value) {
    var text = value.toString(16);

    while (text.length < width) {
        text = " " + text;
    }

    return text;
}

// Форматирование строки вывода: "<отступ><тип> <адрес>: <детали>".
// Отступ — один пробел на уровень вложенности: heap 0, segment 1,
// entry 2, lfhSubsegment 3, lfhEntry 4.
function heapLine(level, type, addressHex, detail) {
    var text = spaces(level) + type;

    if (addressHex) {
        text += " " + addressHex;
    }

    if (detail) {
        text += ": " + detail;
    } else {
        text += ":";
    }

    return text;
}

// Гистограмма размеров: ключ — размер в байтах, значение — количество.
function bumpSize(hist, size) {
    hist[size] = (hist[size] || 0) + 1;
}

function mergeHist(target, source) {
    for (var size in source) {
        if (Object.prototype.hasOwnProperty.call(source, size)) {
            target[size] = (target[size] || 0) + source[size];
        }
    }
}

// Печать статистики по размерам: строки по убыванию общего размера.
// Итог считается по самой гистограмме, чтобы он всегда совпадал с суммой
// строк: в гистограмму попадают и записи, и блоки LFH.
// Size печатается в hex с выравниванием пробелами, count и total — в dec.
// limit ограничивает число строк (top X), итог всё равно полный.
function printSizeStats(title, hist, out, limit) {
    var rows = [];
    var total = 0;

    for (var size in hist) {
        if (Object.prototype.hasOwnProperty.call(hist, size)) {
            var bytes = Number(size);
            var row = { size: bytes, count: hist[size], total: bytes * hist[size] };

            total += row.total;
            rows.push(row);
        }
    }

    rows.sort(function (a, b) { return b.total - a.total; });

    out.stat(title + total + " bytes");

    var shown = limit === null ? rows.length : Math.min(rows.length, limit);

    for (var i = 0; i < shown; i++) {
        out.stat(" size " + padField(5, rows[i].size) +
                 " count " + rows[i].count +
                 " total " + rows[i].total);
    }
}

// Обработка одной валидной записи сегмента: статистика, коллектор,
// печать строки entry и вложенных LFH-блоков. notes — замечания к записи,
// они печатаются после её строки. recovered — запись найдена восстановлением
// цепочки после повреждения.
function emitSegmentEntry(current, decoded, ctx, stats, base, segment,
                         notes, recovered) {
    var xpZone = ctx.format.lfhZone && decoded.busy
        ? readXpLfhZone(current, decoded.size, ctx.offsets, ctx.is64)
        : null;
    var lfhContainer = isLfhInternalBlock(decoded, ctx.format) ||
                       xpZone !== null;

    if (decoded.busy) {
        stats.busy++;
        var usedSize = decoded.size - decoded.unused;
        stats.busySize += usedSize;

        if (ctx.out.statistics) {
            bumpSize(stats.busyHist, usedSize);
        }
    } else {
        stats.free++;
        stats.freeSize += decoded.size;

        if (ctx.out.statistics) {
            bumpSize(stats.freeHist, decoded.size);
        }
    }

    if (ctx.collector) {
        ctx.collector({
            kind: "entry",
            heap: ctx.heap,
            segment: segment,
            segmentBase: base,
            address: current,
            prev: decoded.prev,
            size: decoded.size,
            used: decoded.busy
                ? decoded.size - decoded.unused
                : decoded.size,
            unused: decoded.unused,
            flags: decoded.flags,
            busy: decoded.busy,
            internal: isLfhInternalBlock(decoded, ctx.format),
            lfhZone: xpZone !== null,
            recovered: recovered ? true : undefined
        });
    }

    if (recovered && ctx.recovery) {
        ctx.recovery.entries++;
    }

    if (ctx.verbose && !ctx.out.exhausted()) {
        var shownUsed = decoded.busy
            ? decoded.size - decoded.unused
            : decoded.size;
        var insideLfh = ctx.out.target !== null &&
                        lfhContainer &&
                        ctx.out.contains(current, decoded.size) &&
                        (xpZone !== null
                            ? xpCoversTarget(xpZone, ctx.out.target)
                            : lfhCoversTarget(current, ctx.out.target, ctx.is64));

        if (!insideLfh && ctx.out.matches(shownUsed) &&
            ctx.out.hits(current, decoded.size)) {
            ctx.out.final(2, heapLine(2, "entry",
                toHexAddress(current, ctx.digits),
                "prev " + padField(5, decoded.prev) +
                " size " + padField(5, decoded.size) +
                " flags " + hexField(2, decoded.flags) +
                " used " + padField(5, shownUsed) +
                " (" + hexField(2, decoded.unused) + ")" +
                (decoded.busy ? " busy" : " free") +
                (xpZone !== null
                    ? " lfhZone"
                    : (isLfhInternalBlock(decoded, ctx.format)
                        ? " internal" : "")) +
                (recovered ? " recovered" : "")));
        }
    }

    for (var ni = 0; ni < notes.length; ni++) {
        ctx.out.error(notes[ni]);
    }

    if (lfhContainer) {
        var previousRecovered = ctx.entryRecovered;
        ctx.entryRecovered = recovered;

        var lfhStats = xpZone !== null
            ? walkXpLfhZone(current, decoded.size, xpZone, ctx)
            : walkLfhSubsegment(current, decoded.size, ctx);

        ctx.entryRecovered = previousRecovered;

        stats.lfhBlocks += lfhStats.blocks;
        stats.lfhBusy += lfhStats.busy;
        stats.lfhFree += lfhStats.free;
        stats.lfhBusySize += lfhStats.busySize;
        stats.lfhFreeSize += lfhStats.freeSize;
        mergeHist(stats.busyHist, lfhStats.busyHist);
        mergeHist(stats.freeHist, lfhStats.freeHist);
        stats.broken += lfhStats.broken;
    }

    stats.blocks++;
}

// Обход цепочки блоков одного сегмента.
// Пишет строки "entry" и вложенные "lfhEntry", копит статистику.
function walkSegmentEntries(segment, ranges, ctx) {
    var stats = { blocks: 0, busy: 0, free: 0, broken: 0,
                  busySize: 0, freeSize: 0,
                  lfhBlocks: 0, lfhBusy: 0, lfhFree: 0,
                  lfhBusySize: 0, lfhFreeSize: 0,
                  busyHist: {}, freeHist: {} };
    var base;
    var pages;
    var first;
    var last;

    try {
        base = readPointerAt(segment.add(ctx.offsets.segmentBase));
        pages = readUint32(segment.add(ctx.offsets.segmentPages));
        first = readPointerAt(segment.add(ctx.offsets.segmentFirst));
        last = readPointerAt(segment.add(ctx.offsets.segmentLast));
    } catch (error) {
        ctx.out.error(" segment " + toHexAddress(segment, ctx.digits) +
                    ": cannot read header");
        stats.broken++;
        return stats;
    }

    // В XP/2003 незакоммиченные диапазоны принадлежат сегменту, а не куче.
    if (ctx.format.rangesInSegment) {
        ranges = readXpUncommittedRanges(segment, ctx.offsets);
    }

    var segmentText = heapLine(1, "segment", toHexAddress(base, ctx.digits),
        "range " + toHexAddress(first, ctx.digits) +
        ".." + toHexAddress(last, ctx.digits) +
        " pages " + pages.toString(16));

    if (ctx.verbose) {
        // Сегмент — строка контекста уровня 1. Новый сегмент отменяет
        // накопленное от прошлого, но строки внутри сегмента копятся.
        ctx.out.reset(1);
        ctx.out.context(1, segmentText);
    }

    if (ctx.recover) {
        return walkSegmentEntriesRecover(
            segment, ranges, ctx, stats, base, first, last);
    }

    var current = first;
    var prevSize = -1;
    var seen = new Set();

    while (compareAddress(current, last) < 0) {
        var key = addressKey(current);

        if (seen.has(key)) {
            ctx.out.error("  entry " + toHexAddress(current, ctx.digits) +
                        ": loop detected");
            stats.broken++;
            break;
        }

        seen.add(key);

        var gap = findUncommittedRange(ranges, current);

        if (gap !== null) {
            if (ctx.verbose) {
                // Незакоммиченный диапазон — информационная строка: это факт
                // о памяти, а не контекст для вложенных строк. Печатается
                // сразу, поэтому два диапазона подряд не теряются.
                ctx.out.info(2, heapLine(2, "uncommitted",
                    toHexAddress(current, ctx.digits) +
                    ".." + toHexAddress(gap.end, ctx.digits),
                    "0x" + gap.size.toString(16) + " bytes"));
            }

            current = gap.end;
            prevSize = -1;
            continue;
        }

        var decoded;
        var notes = [];

        try {
            decoded = decodeHeapEntry(
                current, ctx.encoding, ctx.is64, ctx.format);
        } catch (error) {
            ctx.out.error("  entry " + toHexAddress(current, ctx.digits) +
                        ": cannot read");
            stats.broken++;
            break;
        }

        if (decoded.size === 0) {
            ctx.out.error("  entry " + toHexAddress(current, ctx.digits) +
                        ": zero size");
            stats.broken++;
            break;
        }

        // Цепочка размеров: PreviousSize обязан совпасть с Size предыдущего.
        if (prevSize >= 0 && decoded.prev !== prevSize) {
            notes.push("  entry " + toHexAddress(current, ctx.digits) +
                       ": broken prev 0x" + decoded.prev.toString(16) +
                       ", expected 0x" + prevSize.toString(16));
            stats.broken++;
        }

        // Контрольная сумма заголовка: SmallTagIndex == sizeLo ^ sizeHi ^ Flags.
        if (!decoded.checksumOk) {
            notes.push("  entry " + toHexAddress(current, ctx.digits) +
                       ": broken checksum, expected " +
                       hexField(2, decoded.checksum) +
                       ", actual " + hexField(2, decoded.tag) +
                       ", diff " +
                       hexField(2, decoded.checksum ^ decoded.tag) +
                       ", size=0x" + decoded.size.toString(16) +
                       " flags " + decoded.flags.toString(16));
            stats.broken++;
        }

        var next = current.add(decoded.size);

        if (compareAddress(next, last) > 0) {
            ctx.out.error("  entry " + toHexAddress(current, ctx.digits) +
                        ": overruns segment by 0x" +
                        next.subtract(last).toString(16));
            stats.broken++;
            break;
        }

        emitSegmentEntry(
            current, decoded, ctx, stats, base, segment, notes, false);

        prevSize = decoded.size;
        current = next;

        if (stats.blocks > MAX_BLOCKS) {
            ctx.out.error("  entry " + toHexAddress(current, ctx.digits) +
                        ": too many blocks, stop");
            stats.broken++;
            break;
        }
    }

    return stats;
}

// ---------------------------------------------------------------------------
// Восстановление цепочки записей повреждённого сегмента (heap -r).
// ---------------------------------------------------------------------------

// Проверяет, что по адресу лежит правдоподобный заголовок записи:
// читается, размер ненулевой и кратен грануле, контрольная сумма верна,
// запись не выходит за LastValidEntry и не пересекает uncommitted-диапазон.
function decodeRecoverEntry(ctx, address, first, last, ranges) {
    if (compareAddress(address, first) < 0 ||
        compareAddress(address, last) >= 0) {
        return null;
    }

    if (findUncommittedRange(ranges, address) !== null) {
        return null;
    }

    var granularity = ctx.is64 ? 0x10 : 0x08;
    var decoded;

    try {
        decoded = decodeHeapEntry(
            address, ctx.encoding, ctx.is64, ctx.format);
    } catch (error) {
        return null;
    }

    if (!decoded || decoded.size <= 0 ||
        (decoded.size % granularity) !== 0) {
        return null;
    }

    if (!decoded.checksumOk) {
        return null;
    }

    if (decoded.busy && decoded.unused > decoded.size) {
        return null;
    }

    var next = address.add(decoded.size);

    if (compareAddress(next, last) > 0) {
        return null;
    }

    if (compareAddress(next, last) < 0 &&
        findUncommittedRange(ranges, next) !== null) {
        return null;
    }

    return { address: address, decoded: decoded, next: next };
}

// Ищет следующий валидный блок после anchor (подозрительного/битого блока).
// Проверяется не только сам кандидат, но и его связь с anchor через
// PreviousSize, а также следующий за ним блок.
function findForwardResync(ctx, anchor, first, last, ranges) {
    var granularity = ctx.is64 ? 0x10 : 0x08;
    var candidate = anchor.add(granularity);

    while (compareAddress(candidate, last) < 0) {
        var gap = findUncommittedRange(ranges, candidate);

        if (gap !== null) {
            if (compareAddress(gap.end, candidate) <= 0) {
                break;
            }

            candidate = gap.end;
            continue;
        }

        var item = decodeRecoverEntry(ctx, candidate, first, last, ranges);

        if (item !== null && item.decoded.prev > 0) {
            var previousAddress = candidate.subtract(item.decoded.prev);

            // Предыдущий блок может быть как самим anchor, так и одним из
            // потерянных блоков внутри пропуска: важно, чтобы он не уходил
            // до anchor и не оказывался позже кандидата.
            if (compareAddress(previousAddress, anchor) >= 0 &&
                compareAddress(previousAddress, candidate) < 0) {
                if (compareAddress(item.next, last) === 0) {
                    return item;
                }

                var nextItem = decodeRecoverEntry(
                    ctx, item.next, first, last, ranges);

                if (nextItem !== null &&
                    nextItem.decoded.prev === item.decoded.size) {
                    return item;
                }
            }
        }

        candidate = candidate.add(granularity);
    }

    return null;
}

// Ищет заголовок последнего блока сегмента, сканируя назад от LastValidEntry.
// Для подтверждения требуется, чтобы h + Size == last и предыдущий блок
// (по PreviousSize) тоже был валиден.
function findSegmentTailEntry(ctx, first, last, ranges) {
    var granularity = ctx.is64 ? 0x10 : 0x08;
    var candidate = last.subtract(granularity);

    while (compareAddress(candidate, first) >= 0) {
        var gap = findUncommittedRange(ranges, candidate);

        if (gap !== null) {
            candidate = gap.start.subtract(granularity);
            continue;
        }

        var item = decodeRecoverEntry(ctx, candidate, first, last, ranges);

        if (item !== null && compareAddress(item.next, last) === 0) {
            if (compareAddress(candidate, first) === 0) {
                return item;
            }

            if (item.decoded.prev > 0) {
                var previousAddress = candidate.subtract(item.decoded.prev);

                if (compareAddress(previousAddress, first) >= 0) {
                    var previous = decodeRecoverEntry(
                        ctx, previousAddress, first, last, ranges);

                    if (previous !== null &&
                        previous.decoded.size === item.decoded.prev &&
                        compareAddress(previous.next, candidate) === 0) {
                        return item;
                    }
                }
            }
        }

        candidate = candidate.subtract(granularity);
    }

    return null;
}

// Собирает цепочку блоков назад от найденного последнего блока по PreviousSize.
function collectBackwardEntries(ctx, first, last, ranges, tail) {
    var list = [tail];
    var seen = new Set();
    seen.add(addressKey(tail.address));

    var current = tail;

    while (compareAddress(current.address, first) > 0 &&
           list.length <= MAX_BLOCKS) {
        if (current.decoded.prev <= 0) {
            break;
        }

        var previousAddress = current.address.subtract(current.decoded.prev);

        if (compareAddress(previousAddress, first) < 0) {
            break;
        }

        var previous = decodeRecoverEntry(
            ctx, previousAddress, first, last, ranges);

        if (previous === null ||
            previous.decoded.size !== current.decoded.prev ||
            compareAddress(previous.next, current.address) !== 0) {
            break;
        }

        var key = addressKey(previous.address);

        if (seen.has(key)) {
            break;
        }

        seen.add(key);
        list.push(previous);
        current = previous;
    }

    list.reverse();
    return list;
}

// Обход сегмента в режиме -r: обычный forward-проход с resync после
// подозрительных/битых заголовков, затем при необходимости backward-проход
// от конца сегмента и слияние результатов.
function walkSegmentEntriesRecover(segment, ranges, ctx, stats, base,
                                   first, last) {
    var emittedKeys = new Set();
    var lastForwardEnd = null;
    var current = first;
    var prevSize = -1;
    var seen = new Set();
    var pendingRecovered = false;

    function emit(currentAddress, decoded, notes, recovered) {
        emittedKeys.add(addressKey(currentAddress));
        emitSegmentEntry(
            currentAddress, decoded, ctx, stats, base, segment,
            notes, recovered);
    }

    while (compareAddress(current, last) < 0) {
        var key = addressKey(current);

        if (seen.has(key)) {
            ctx.out.error("  entry " + toHexAddress(current, ctx.digits) +
                        ": loop detected");
            stats.broken++;
            break;
        }

        seen.add(key);

        var gap = findUncommittedRange(ranges, current);

        if (gap !== null) {
            if (ctx.verbose) {
                ctx.out.info(2, heapLine(2, "uncommitted",
                    toHexAddress(current, ctx.digits) +
                    ".." + toHexAddress(gap.end, ctx.digits),
                    "0x" + gap.size.toString(16) + " bytes"));
            }

            current = gap.end;
            prevSize = -1;
            continue;
        }

        var decoded = null;
        var failure = null;
        var notes = [];

        try {
            decoded = decodeHeapEntry(
                current, ctx.encoding, ctx.is64, ctx.format);
        } catch (error) {
            failure = "cannot read";
        }

        if (failure === null && decoded.size === 0) {
            failure = "zero size";
        }

        var next = null;

        if (failure === null) {
            next = current.add(decoded.size);

            if (compareAddress(next, last) > 0) {
                failure = "overruns segment by 0x" +
                          next.subtract(last).toString(16);
            }
        }

        if (failure === null && !decoded.checksumOk) {
            notes.push("  entry " + toHexAddress(current, ctx.digits) +
                       ": broken checksum, expected " +
                       hexField(2, decoded.checksum) +
                       ", actual " + hexField(2, decoded.tag) +
                       ", diff " +
                       hexField(2, decoded.checksum ^ decoded.tag) +
                       ", size=0x" + decoded.size.toString(16) +
                       " flags " + decoded.flags.toString(16));
            stats.broken++;
            // Размеру записи с битой контрольной суммой доверять нельзя:
            // ищем следующий блок сканированием от её начала.
            failure = "broken checksum";
        }

        if (failure !== null) {
            if (failure === "cannot read") {
                ctx.out.error("  entry " + toHexAddress(current, ctx.digits) +
                            ": cannot read");
                stats.broken++;
            } else if (failure === "zero size") {
                ctx.out.error("  entry " + toHexAddress(current, ctx.digits) +
                            ": zero size");
                stats.broken++;
            } else if (failure !== "broken checksum") {
                ctx.out.error("  entry " + toHexAddress(current, ctx.digits) +
                            ": " + failure);
                stats.broken++;
            } else {
                for (var nn = 0; nn < notes.length; nn++) {
                    ctx.out.error(notes[nn]);
                }
            }

            var resync = findForwardResync(
                ctx, current, first, last, ranges);

            if (resync !== null) {
                ctx.out.recovery(
                    "recovery: entry " + toHexAddress(current, ctx.digits) +
                    " (" + failure + "), resync -> " +
                    toHexAddress(resync.address, ctx.digits) +
                    " (skipped 0x" +
                    addressDelta(resync.address, current).toString(16) +
                    ")");
                if (ctx.recovery) {
                    ctx.recovery.gaps++;
                }
                current = resync.address;
                prevSize = -1;
                pendingRecovered = true;
                continue;
            }

            ctx.out.recovery(
                "recovery: entry " + toHexAddress(current, ctx.digits) +
                " (" + failure + "), no valid entry ahead");
            break;
        }

        if (prevSize >= 0 && decoded.prev !== prevSize) {
            notes.push("  entry " + toHexAddress(current, ctx.digits) +
                       ": broken prev 0x" + decoded.prev.toString(16) +
                       ", expected 0x" + prevSize.toString(16));
            stats.broken++;
        }

        var entryRecovered = pendingRecovered;
        pendingRecovered = false;
        emit(current, decoded, notes, entryRecovered);
        lastForwardEnd = next;
        prevSize = decoded.size;
        current = next;

        if (stats.blocks > MAX_BLOCKS) {
            ctx.out.error("  entry " + toHexAddress(current, ctx.digits) +
                        ": too many blocks, stop");
            stats.broken++;
            break;
        }
    }

    if (compareAddress(current, last) >= 0) {
        return stats;
    }

    // Forward-проход не дошёл до конца — пробуем восстановить хвост сегмента
    // обратным проходом от LastValidEntry по PreviousSize.
    var tail = findSegmentTailEntry(ctx, first, last, ranges);

    if (tail === null) {
        ctx.out.recovery(
            "recovery: cannot locate tail of segment " +
            toHexAddress(base, ctx.digits));
        if (ctx.recovery) {
            ctx.recovery.gaps++;
        }
        return stats;
    }

    var backward = collectBackwardEntries(ctx, first, last, ranges, tail);
    var toEmit = [];

    for (var bi = 0; bi < backward.length; bi++) {
        var item = backward[bi];

        if (!emittedKeys.has(addressKey(item.address))) {
            toEmit.push(item);
        }
    }

    if (toEmit.length === 0) {
        return stats;
    }

    var firstBackward = toEmit[0].address;

    if (lastForwardEnd !== null &&
        compareAddress(firstBackward, lastForwardEnd) > 0) {
        ctx.out.recovery(
            "recovery: gap " + toHexAddress(lastForwardEnd, ctx.digits) +
            ".." + toHexAddress(firstBackward, ctx.digits) +
            " (0x" + addressDelta(firstBackward, lastForwardEnd).toString(16) +
            " bytes) not recovered");
        if (ctx.recovery) {
            ctx.recovery.gaps++;
        }
    }

    ctx.out.recovery(
        "recovery: segment " + toHexAddress(base, ctx.digits) +
        " tail recovered backward from " +
        toHexAddress(last, ctx.digits) + " to " +
        toHexAddress(firstBackward, ctx.digits));

    for (var ei = 0; ei < toEmit.length; ei++) {
        if (stats.blocks > MAX_BLOCKS) {
            break;
        }

        emit(toEmit[ei].address, toEmit[ei].decoded, [], true);
    }

    return stats;
}

// Восстановление потерянных сегментов кучи: ищем в карте памяти кандидатов
// с сигнатурой _HEAP_SEGMENT, у которых поле Heap указывает на этот heap.
function recoverHeapSegments(heap, existing, ctx) {
    var offsets = ctx.offsets;
    var found = [];
    var known = new Set();
    var candidates = [];
    var candidateKeys = new Set();

    for (var si = 0; si < existing.length; si++) {
        known.add(addressKey(existing[si]));

        try {
            var existingBase = readPointerAt(
                existing[si].add(offsets.segmentBase));
            known.add(addressKey(existingBase));
        } catch (error) {
            // нечитаемый существующий сегмент — просто пропускаем
        }
    }

    function addCandidate(address) {
        if (address === null || address === undefined ||
            isNullAddress(address)) {
            return;
        }

        var key = addressKey(address);

        if (!candidateKeys.has(key)) {
            candidateKeys.add(key);
            candidates.push(address);
        }
    }

    try {
        var map = getMemoryMap(false);

        for (var ri = 0; ri < map.regions.length; ri++) {
            var region = map.regions[ri];
            addCandidate(region.base);

            if (region.allocBase !== undefined && region.allocBase !== null) {
                addCandidate(region.allocBase);
            }
        }
    } catch (error) {
        // карты нет — обходим только сегменты из списка
        return found;
    }

    for (var ci = 0; ci < candidates.length; ci++) {
        var candidate = candidates[ci];

        if (known.has(addressKey(candidate))) {
            continue;
        }

        try {
            if (readUint32(candidate.add(offsets.segmentSignature)) !==
                HEAP_MARKER) {
                continue;
            }

            var owner = readPointerAt(candidate.add(offsets.segmentHeap));

            if (compareAddress(owner, heap) !== 0) {
                continue;
            }

            var base = readPointerAt(candidate.add(offsets.segmentBase));
            var pages = readUint32(candidate.add(offsets.segmentPages));
            var first = readPointerAt(candidate.add(offsets.segmentFirst));
            var last = readPointerAt(candidate.add(offsets.segmentLast));

            if (isNullAddress(base) || pages === 0 || pages > 0x40000) {
                continue;
            }

            var span = pages * 0x1000;

            if (compareAddress(first, base) < 0 ||
                compareAddress(last, first) <= 0 ||
                compareAddress(last, base.add(span)) > 0) {
                continue;
            }

            if (compareAddress(candidate, base) !== 0 &&
                (compareAddress(candidate, base) < 0 ||
                 compareAddress(candidate, last) > 0)) {
                continue;
            }

            if (known.has(addressKey(base))) {
                continue;
            }

            known.add(addressKey(candidate));
            known.add(addressKey(base));
            found.push(candidate);

            ctx.out.recovery(
                "recovery: segment " + toHexAddress(base, ctx.digits) +
                " (not in segment list)");

            if (ctx.recovery) {
                ctx.recovery.segments++;
            }
        } catch (error) {
            // кандидат не читается — пропускаем
        }
    }

    return found;
}

// Адрес в hex с ведущими нулями по разрядности.
function toHexAddress(value, digits) {
    var text = value.toString(16).toLowerCase();
    while (text.length < digits) {
        text = "0" + text;
    }
    return text;
}

// LFH-блоки внутри "internal"-блока.
//
// LFH-аллокации не входят в цепочку блоков: они размещены внутри блока
// с флагом 0x08 (internal). Сразу за заголовком записи идёт
// _HEAP_USERDATA_HEADER, за ним — блоки.
//
// Всё, что относится к подсегменту, читается из полей, а не выводится из
// размеров: так это делает ntdll (RtlpWalkLFHBlock, RtlpGetFirstBlockAddress,
// RtlpGetReservedBlockSize).
//
// Состояние: бит 0x80 — блок существует; младшие 6 бит — UnusedBytes
// (бит 0x40 — отдельный флаг, в UnusedBytes не входит); блок занят, если
// UnusedBytes не нулевые. Размер занятого блока = blockSize - UnusedBytes.
var LFH_INTERNAL_FLAG = 0x08;

// Метка LFH-подсегмента в _HEAP_USERDATA_HEADER.Signature.
var LFH_SIGNATURE = 0xf0e0d0c0;

// LFH-обёртка — занятая запись с флагом 0x08. Флаг сам по себе не признак:
// у свободной записи он означает декоммиченные страницы.
function isLfhInternalBlock(decoded, format) {
    // В XP/2003 бит 0x08 у занятой записи не означает LFH-обёртку.
    if (format === undefined) {
        format = getHeapFormat(getPointerSize());
    }

    return format.internalLfh &&
           decoded.busy && (decoded.flags & LFH_INTERNAL_FLAG) !== 0;
}

// Ранний LFH XP/2003: зона лежит в данных обычной busy-записи. Смещения
// (от начала данных = entry + гранула): SubSegment +0, Signature +3*ptr,
// первый заголовок блока +4*ptr. Дескриптор подсегмента: FirstBlock +ptr,
// BlockSize +0x10/+0x18, BlockCount +0x14/+0x1C (x86/x64).
function readXpLfhZone(entry, size, offsets, is64) {
    var granularity = is64 ? 0x10 : 0x08;

    if (size < granularity + offsets.xpFirst) {
        return null;
    }

    try {
        var data = entry.add(granularity);

        if (readUint32(data.add(offsets.xpSignature)) !== LFH_SIGNATURE) {
            return null;
        }

        var sub = readPointerAt(data);

        if (isNullAddress(sub)) {
            return null;
        }

        // FirstBlock подсегмента обязан указывать на данные самой зоны.
        if (compareAddress(readPointerAt(sub.add(offsets.xpSubFirst)), data) !== 0) {
            return null;
        }

        return {
            entry: entry,
            data: data,
            sub: sub,
            step: (readUint32(sub.add(offsets.xpSubBlockSize)) & 0xffff) *
                  granularity,
            count: readUint32(sub.add(offsets.xpSubBlockCount)) & 0xffff,
            headerOffset: granularity + offsets.xpFirst
        };
    } catch (error) {
        return null;
    }
}

// Попадает ли адрес в сетку блоков зоны XP/2003.
function xpCoversTarget(zone, target) {
    if (zone.step === 0 || zone.count === 0) {
        return false;
    }

    var start = zone.entry.add(zone.headerOffset);
    var end = start.add(zone.step * zone.count);

    return compareAddress(target, start) >= 0 &&
           compareAddress(target, end) < 0;
}

// Декодированный SubSegmentCode блока зоны.
// x86: code ^ (block >> 3) ^ heap ^ key, 32 бита.
// x64: ((block ^ heap) >> 4) ^ code40 ^ key, затем << 4 — младшие 40 бит
//      кодового слова (qword по +8).
function xpBlockSubParts(header, heap, key, is64) {
    if (!is64) {
        var value = xor32(readUint32(header),
                          (header.getLowPart() >>> 3) >>> 0);
        value = xor32(value, heap.getLowPart() >>> 0);
        value = xor32(value, key.low);

        return { lo: value, hi: 0 };
    }

    var code = {
        lo: readUint32(header.add(8)),
        hi: readUint32(header.add(12)) & 0xff
    };

    var term = shiftRight4(xorParts(addressParts(header), addressParts(heap)));
    term = xorParts(term, code);
    term = xorParts(term, keyParts(key));

    return shiftLeft4(term);
}

// Ключ LFH без символа ntdll: первый блок зоны кодирует адрес её
// подсегмента. Найденное значение проверяется на всех блоках сетки.
function xpDeriveKeyFromZone(zone, heap, is64) {
    if (zone.step === 0 || zone.count === 0 || zone.count > 0x1000) {
        return null;
    }

    var header = zone.entry.add(zone.headerOffset);

    try {
        var sub = addressParts(zone.sub);
        var key;

        if (!is64) {
            var value = xor32(readUint32(header),
                              (header.getLowPart() >>> 3) >>> 0);
            value = xor32(value, heap.getLowPart() >>> 0);
            value = xor32(value, zone.sub.getLowPart() >>> 0);
            key = { low: value, high: 0 };
        } else {
            var code = {
                lo: readUint32(header.add(8)),
                hi: readUint32(header.add(12)) & 0xff
            };

            var term = shiftRight4(
                xorParts(addressParts(header), addressParts(heap)));
            term = xorParts(term, code);
            term = xorParts(term, shiftRight4(sub));
            key = { low: term.lo >>> 0, high: term.hi >>> 0 };
        }

        for (var index = 0; index < zone.count; index++) {
            var block = zone.entry.add(zone.headerOffset + zone.step * index);
            var parts = xpBlockSubParts(block, heap, key, is64);

            if (parts.lo !== sub.lo || parts.hi !== sub.hi) {
                return null;
            }
        }

        return key;
    } catch (error) {
        return null;
    }
}

// Ключ печатается без ведущих нулей, как и xorKey: старшая половина только
// если она не нулевая, младшая — восемью цифрами, чтобы граница половин не
// размывалась.
function lfhKeyText(key) {
    return key.high === 0
        ? (key.low >>> 0).toString(16)
        : (key.high >>> 0).toString(16) + hex8(key.low >>> 0);
}

// Ключ LFH приходит из readLfhKey уже половинами — в Int64 его не завернуть.
function keyParts(key) {
    return { lo: key.low >>> 0, hi: key.high >>> 0 };
}

// Смещение первого LFH-блока от _HEAP_USERDATA_HEADER (RtlpGetFirstBlockAddress).
// Windows 10: FirstAllocationOffset = LFHKey ^ (UDH & 0xffff) ^ EncodedOffsets,
//   все 16 бит. Windows 8: FirstAllocationOffset лежит в UDH готовым числом —
//   ntdll просто прибавляет его к адресу UDH. Windows 7: поля нет, первый блок
//   всегда на UDH + 0x20 (x64) / +0x10 (x86).
function lfhFirstOffset(udh, offsets) {
    return getHeapFormat(getPointerSize()).locateFirstBlock(udh, offsets);
}

// Windows 7: поля нет, первый блок всегда на UDH + 0x20 (x64) / +0x10 (x86).
function firstBlockConstant() {
    return getPointerSize() === 8 ? 0x20 : 0x10;
}

// Windows 8: готовое FirstAllocationOffset лежит в UDH.
function firstBlockFromField(udh, offsets) {
    return readUint32(udh.add(offsets.udhFirstOffset)) & 0xffff;
}

// Windows 10: FirstAllocationOffset = LFHKey ^ (UDH & 0xffff) ^ EncodedOffsets.
function firstBlockFromKey(udh, offsets) {
    var encoded = readUint32(udh.add(offsets.udhEncodedOffsets));
    var key = readLfhKey();
    var low = udh.getLowPart() & 0xffff;

    if (key === null || key === undefined) {
        return null;
    }

    return ((key.low ^ low ^ encoded) & 0xffff);
}

// Размер LFH-блока в байтах (RtlpGetReservedBlockSize). BlockSize хранится
// в гранулах; младшие 2 бита Flags означают крупный резерв, у которого блок
// выравнивается по странице.
function lfhBlockSize(sub, offsets, granularity) {
    var units = readUint32(sub.add(offsets.subBlockSize)) & 0xffff;
    var flags;

    try {
        flags = readUint32(sub.add(offsets.subFlags)) & 0xffff;
    } catch (error) {
        flags = 0;
    }

    if ((flags & 3) === 0) {
        return units * granularity;
    }

    var page = 0x1000;
    var scaled = ((units + 0x100) * granularity) & ~(page - 1);

    return Math.floor((scaled + page) / granularity) * granularity;
}

// Проверка блока LFH по его кодовому слову.
//
// Windows 10 проверяет контрольную сумму (RtlpWalkLFHBlock): младшие 16 бит
// выражения   (addr >> 4) ^ codeword ^ heap(low32) ^ LFHKey(low32)
// должны быть нулём. На x86 сдвиг 3, codeword — первый dword.
//
// В ntdll это именно `test ax,ax`, но проверка слабее заложенного в формат:
// в переполнение адреса маскируется битами, взятыми из смещения блока от
// _HEAP_USERDATA_HEADER (RtlpGetOffsetFromLfhBlock):
//   offset = ((addr - udh) & 0xfffff) << 12  (x86: << 13),
// и это ровно те биты 16..31, которые проверка по маске 0xffff пропускает.
// Поэтому сверяем выражение с offset целиком: настоящий блок даёт точное
// равенство, а повреждённый код или чужая позиция в сетке — нет.
// Проверено на 17763 и 26100 (x86/x64): оба критерия совпадают на всех
// блоках, полное сравнение ошибок не даёт.
//
// Windows 7 и 8 проверяют не сумму, а адрес: codeword кодирует дескриптор
// подсегмента, и ((addr ^ heap) >> 4) ^ codeword ^ LFHKey равен его адресу
// (на x86 без сдвига кучи и с dword вместо 40-битного поля). codeword на x64
// лежит в qword по +8, но значимы только младшие 40 бит.
//
// Проверка возвращает подробности расхождения — их печатает walkLfhSubsegment.
function lfhChecksumOk(entry, heap, key, is64, subSegment, udh, code) {
    return lfhChecksum(entry, heap, key, is64, subSegment, udh, code).ok;
}

// То же, но с подробностями для сообщения о расхождении:
// { ok, expected, actual, diff } — уже готовые hex-строки. expected — то, что
// должно стоять в кодовом слове, actual — прочитанное, diff — их XOR.
//
// Ширина строк зависит от смысла сравнения: на Windows 10 сравниваются
// 32-битные кодовые слова, поэтому 8 знаков; на Windows 7 и 8 — адреса
// дескриптора подсегмента, поэтому ширина указателя.
//
// code — уже прочитанное кодовое слово {lo, hi}; walkLfhSubsegment берёт его
// из общего чтения заголовка блока, чтобы не делать отдельный readMemory.
function lfhChecksum(entry, heap, key, is64, subSegment, udh, code, format) {
    if (format === undefined) {
        format = getHeapFormat(getPointerSize());
    }

    return format.blockCodeCheck(entry, heap, key, is64, subSegment, udh, code);
}

// Windows 10: контрольная сумма (RtlpWalkLFHBlock). Младшие 16 бит выражения
//   (addr >> 4) ^ codeword ^ heap(low32) ^ LFHKey(low32)
// должны быть нулём; сверяем кодовое слово целиком.
function checkBlockChecksum(entry, heap, key, is64, subSegment, udh, code) {
    if (key === null || key === undefined) {
        return { ok: true };
    }

    function word(value) {
        return hexField(8, value >>> 0);
    }

    var codeword = code
        ? code.lo
        : readUint32(is64 ? entry.add(8) : entry);
    var shifted = is64
        ? shiftRight4(addressParts(entry)).lo
        : ((entry.getLowPart() >>> 3) >>> 0);

    var folded = xor32(shifted, codeword);
    folded = xor32(folded, heap.getLowPart() >>> 0);
    folded = xor32(folded, key.low);

    // Смещение блока от начала сетки: старшие 20 бит, сдвинутые в 12..31.
    var offset = entry.subtract(udh).getLowPart() >>> 0;
    var term = is64
        ? ((offset & 0xfffff) * 0x1000) >>> 0
        : ((offset & 0xfffff) * 0x2000) >>> 0;

    // expected и actual — кодовые слова: так сообщение не требует
    // пересчёта в голове. Проверка эквивалентна
    // folded === term, потому что expected = folded ^ term ^ codeword.
    var want = xor32(xor32(shifted, term),
                     xor32(heap.getLowPart() >>> 0, key.low));

    return {
        ok: folded === term,
        expected: word(want),
        actual: word(codeword),
        diff: word(xor32(codeword, want))
    };
}

// Windows 7 и 8: codeword кодирует адрес дескриптора подсегмента, поэтому
// проверяется декодированный адрес против SubSegment (на x86 без сдвига кучи
// и с dword вместо 40-битного поля).
function checkBlockAddress(entry, heap, key, is64, subSegment, udh, code) {
    if (key === null || key === undefined) {
        return { ok: true };
    }

    function address(high, low) {
        return is64
            ? hexField(8, high >>> 0) + hexField(8, low >>> 0)
            : hexField(8, low >>> 0);
    }

    var decoded;

    if (is64) {
        if (!code) {
            code = {
                lo: readUint32(entry.add(8)),
                hi: readUint32(entry.add(12)) & 0xff
            };
        }

        decoded = shiftLeft4(xorParts(
            xorParts(shiftRight4(xorParts(addressParts(entry),
                                          addressParts(heap))), code),
            keyParts(key)));
    } else {
        var plain = xor32(
            (entry.getLowPart() >>> 3) >>> 0,
            code ? code.lo : readUint32(entry));
        plain = xor32(plain, heap.getLowPart() >>> 0);
        plain = xor32(plain, key.low);

        var want32 = subSegment.getLowPart() >>> 0;

        return {
            ok: plain === want32,
            expected: address(0, want32),
            actual: address(0, plain),
            diff: address(0, xor32(plain, want32))
        };
    }

    var want64 = addressParts(subSegment);

    return {
        ok: decoded.lo === want64.lo && decoded.hi === want64.hi,
        expected: address(want64.hi, want64.lo),
        actual: address(decoded.hi, decoded.lo),
        diff: address(xor32(decoded.hi, want64.hi),
                      xor32(decoded.lo, want64.lo))
    };
}

// Выводит ключ LFH для XP/2003 без символа ntdll!RtlpLFHKey: ключ вычисляется
// из первого блока найденной зоны и проверяется на всей сетке. Параметр
// encoding не используется (в XP/2003 кодирования нет) и оставлен ради единой
// сигнатуры deriveKey в профиле.
function deriveXpLfhKey(heap, offsets, encoding, is64) {
    var segments;

    try {
        segments = collectHeapSegments(heap, offsets, null);
    } catch (error) {
        return null;
    }

    for (var s = 0; s < segments.length; s++) {
        var first;
        var last;
        var ranges;

        try {
            first = readPointerAt(segments[s].add(offsets.segmentFirst));
            last = readPointerAt(segments[s].add(offsets.segmentLast));
            ranges = readXpUncommittedRanges(segments[s], offsets);
        } catch (error) {
            continue;
        }

        var current = first;
        var seen = new Set();

        while (compareAddress(current, last) < 0) {
            var key = addressKey(current);

            if (seen.has(key)) {
                break;
            }

            seen.add(key);

            var gap = findUncommittedRange(ranges, current);

            if (gap !== null) {
                current = gap.end;
                continue;
            }

            var decoded;

            try {
                decoded = decodeHeapEntry(current, null, is64);
            } catch (error) {
                break;
            }

            if (decoded.size === 0) {
                break;
            }

            if (decoded.busy) {
                var zone = readXpLfhZone(
                    current, decoded.size, offsets, is64);

                if (zone !== null) {
                    var derived = xpDeriveKeyFromZone(zone, heap, is64);

                    if (derived !== null) {
                        return derived;
                    }
                }
            }

            current = current.add(decoded.size);
        }
    }

    return null;
}

// Windows 10: ключ LFH выводится из самих блоков подсегмента.
//
// Любой валидный блок даёт один и тот же ключ:
//   x86: key = (block >> 3) ^ codeword ^ heap ^ (((block - udh) & 0xfffff) << 13)
//   x64: key = (block >> 4) ^ codeword ^ heap ^ (((block - udh) & 0xfffff) << 12)
//
// Смещение первого блока берётся из Index опорного блока, а не из
// UDH.EncodedOffsets: поэтому испорченный EncodedOffsets или испорченный
// первый блок не мешают. Похожие кандидаты проверяются на всей сетке,
// битые блоки просто не попадают в число подтверждений.
function deriveWin10LfhKeyFromBlock(block, blockSize, heap, offsets,
                                     is64, granularity) {
    var udh = block.add(granularity);
    var sub;
    var count;
    var step;
    var words;

    try {
        if (readUint32(udh.add(offsets.udhSignature)) !== LFH_SIGNATURE) {
            return null;
        }

        sub = readPointerAt(udh.add(offsets.udhSubSegment));

        if (isNullAddress(sub)) {
            return null;
        }

        count = readUint32(sub.add(offsets.subBlockCount)) & 0xffff;
        step = lfhBlockSize(sub, offsets, granularity);
        words = host.memory.readMemoryValues(
            block, Math.ceil(blockSize / 4), 4);
    } catch (error) {
        return null;
    }

    if (count === 0 || count > 0x1000 || step < granularity ||
        !words || words.length < Math.ceil(blockSize / 4)) {
        return null;
    }

    var span = step * count;
    var codeOffset = is64 ? 8 : 0;
    var tailOffset = is64 ? 12 : 4;
    var termShift = is64 ? 12 : 13;
    var heapLow = heap.getLowPart() >>> 0;
    var best = null;

    function dwordAt(offset) {
        var index = offset >>> 2;

        if (index < 0 || index >= words.length) {
            throw new Error("out of entry");
        }

        return heapValue(words[index]) >>> 0;
    }

    function blockBase(address) {
        return is64
            ? shiftRight4(addressParts(address)).lo
            : (address.getLowPart() >>> 3) >>> 0;
    }

    function mix(address, codeword) {
        var value = xor32(blockBase(address), codeword);
        return xor32(value, heapLow);
    }

    // Опорным может быть любой блок сетки: его Index задаёт начало сетки.
    for (var candidate = granularity; candidate + granularity <= blockSize;
         candidate += granularity) {
        var tail;
        var codeword;
        var state;
        var index;
        var first;

        try {
            tail = dwordAt(candidate + tailOffset);
            codeword = dwordAt(candidate + codeOffset);
        } catch (error) {
            break;
        }

        state = (tail >>> 24) & 0xff;

        if ((state & 0x80) === 0) {
            continue;
        }

        index = (tail >>> 8) & 0xffff;

        if (index >= count) {
            continue;
        }

        first = candidate - granularity - index * step;

        if (first < 0 || first > 0xffff ||
            first + span > blockSize - granularity) {
            continue;
        }

        var address = block.add(candidate);
        var offset = candidate - granularity;
        var term = ((offset & 0xfffff) * (1 << termShift)) >>> 0;
        var key = xor32(mix(address, codeword), term);
        var good = 0;
        var read = 0;

        // Проверка кандидата на всей сетке.
        for (var i = 0; i < count; i++) {
            var at = granularity + first + i * step;
            var blockTail;
            var blockCode;
            var blockTerm;
            var folded;

            if (at + step > blockSize) {
                break;
            }

            try {
                blockTail = dwordAt(at + tailOffset);
                blockCode = dwordAt(at + codeOffset);
            } catch (error) {
                break;
            }

            read++;

            if (((blockTail >>> 24) & 0x80) === 0) {
                continue;
            }

            blockTerm = (((at - granularity) & 0xfffff) *
                         (1 << termShift)) >>> 0;
            folded = xor32(mix(block.add(at), blockCode), key);

            if (folded === blockTerm) {
                good++;
            }
        }

        if (best === null || good > best.good) {
            best = { key: key, good: good, read: read };
        }
    }

    // Один блок ничего не доказывает: нужен хотя бы один независимый.
    // Битые блоки не мешают, пока валидных больше половины.
    if (best === null || best.good < 2 || best.good * 2 <= best.read) {
        return null;
    }

    // На Windows 10 старшая половина ключа в LFH не участвует.
    return { low: best.key, high: 0 };
}

// Выводит LFH-ключ процесса из подсегментов.
//
// Windows 7 и 8: адрес первого блока известен заранее (константа или готовое
// поле UDH), поэтому круг «адрес зависит от ключа» не возникает и формула
// точная.
//
// В Windows 7 и 8 codeword блока кодирует адрес дескриптора подсегмента:
//   x64: ((block ^ heap) >> 4) ^ codeword40 ^ key40 == sub >> 4
//   x86: (block >> 3) ^ codeword32 ^ heap ^ key32 == sub
// Отсюда ключ вычисляется за одно действие. Найденное значение проверяется
// на всех блоках сетки тем же lfhChecksumOk, который для этих версий как раз
// сравнивает декодированный адрес с дескриптором.
//
// Windows 10 выводится отдельно: там первый блок зашифрован, поэтому ключ
// ищется по Index и проверяется на всей сетке (deriveWin10LfhKeyFromBlock).
//
// Возвращает {low, high} или null. Ничего не печатает и кэшем не пользуется:
// это делает cachedLfhKey.
function deriveLfhKey(heap, offsets, encoding, is64) {
    var granularity = is64 ? 0x10 : 0x08;
    var ranges;
    var segments;

    try {
        ranges = readUncommittedRanges(heap, offsets);
        segments = collectList(heap.add(offsets.segmentList),
                               offsets.segmentLink, 0x1000);
    } catch (error) {
        return null;
    }

    for (var s = 0; s < segments.length; s++) {
        var first;
        var last;

        try {
            first = readPointerAt(segments[s].add(offsets.segmentFirst));
            last = readPointerAt(segments[s].add(offsets.segmentLast));
        } catch (error) {
            continue;
        }

        var current = first;
        var seen = new Set();

        while (compareAddress(current, last) < 0) {
            var key = addressKey(current);

            if (seen.has(key)) {
                break;
            }

            seen.add(key);

            var gap = findUncommittedRange(ranges, current);

            if (gap !== null) {
                current = gap.end;
                continue;
            }

            var decoded;

            try {
                decoded = decodeHeapEntry(current, encoding, is64);
            } catch (error) {
                break;
            }

            if (decoded.size === 0) {
                break;
            }

            if (isLfhInternalBlock(decoded)) {
                var derived = deriveKeyFromBlock(
                    current, decoded.size, heap, offsets, is64, granularity);

                if (derived !== null) {
                    return derived;
                }
            }

            current = current.add(decoded.size);
        }
    }

    return null;
}

// Пробует вывести ключ из одного internal-блока. Возвращает {low, high} или
// null, если это не подсегмент LFH либо ключ не подтвердился на сетке.
function deriveKeyFromBlock(block, blockSize, heap, offsets, is64, granularity) {
    return getHeapFormat(getPointerSize())
        .deriveBlockKey(block, blockSize, heap, offsets, is64, granularity);
}

// Windows 7 и 8: адрес первого блока известен, ключ выводится из кодового
// слова первого блока и проверяется на всей сетке.
function deriveSubsegmentKey(block, blockSize, heap, offsets, is64, granularity) {
    var udh = block.add(granularity);
    var sub;
    var count;
    var step;
    var first;
    var signature;

    try {
        signature = readUint32(udh.add(offsets.udhSignature));

        if (signature !== LFH_SIGNATURE) {
            return null;
        }

        sub = readPointerAt(udh.add(offsets.udhSubSegment));

        if (isNullAddress(sub)) {
            return null;
        }

        count = readUint32(sub.add(offsets.subBlockCount)) & 0xffff;
        step = lfhBlockSize(sub, offsets, granularity);
        first = lfhFirstOffset(udh, offsets);
    } catch (error) {
        return null;
    }

    if (first === null || count === 0 || count > 0x1000) {
        return null;
    }

    if (step < granularity) {
        return null;
    }

    // Сетка обязана помещаться в саму запись, иначе это не тот блок.
    if (first + granularity + step * count > blockSize) {
        return null;
    }

    var entry = udh.add(first);
    var codeword;
    var key;

    try {
        codeword = readUint32(is64 ? entry.add(8) : entry);

        if (is64) {
            // Ключ живёт в том же «сдвинутом» домене, что и в lfhChecksumOk:
            // key = ((block ^ heap) >> 4) ^ codeword ^ (sub >> 4).
            var word = {
                lo: codeword,
                hi: readUint32(entry.add(12)) & 0xff
            };

            var derived = xorParts(shiftRight4(xorParts(addressParts(entry),
                                                        addressParts(heap))), word);
            derived = xorParts(derived, shiftRight4(addressParts(sub)));

            key = { low: derived.lo >>> 0, high: derived.hi >>> 0 };
        } else {
            var plain = xor32((entry.getLowPart() >>> 3) >>> 0, codeword);
            plain = xor32(plain, heap.getLowPart() >>> 0);
            plain = xor32(plain, sub.getLowPart() >>> 0);

            key = { low: plain >>> 0, high: 0 };
        }
    } catch (error) {
        return null;
    }

    // Сверка на всех блоках: у настоящего ключа декодированный адрес совпадает
    // с дескриптором, у случайного — нет.
    for (var i = 0; i < count; i++) {
        var at = entry.add(step * i);

        try {
            if (!lfhChecksumOk(at, heap, key, is64, sub, udh)) {
                return null;
            }
        } catch (error) {
            return null;
        }
    }

    return key;
}

// BusyBitmap читается один раз на подсегмент, а не по слову на каждый блок.
//
// В Windows 10 слова всегда 64-битные на обеих разрядностях:
// RtlpLowFragHeapAllocFromContext считает слово как index >> 6 и ставит бит
// командой bts над qword. В Windows 7 и 8 слово равно разрядности: на x86
// там `and ecx,1Fh` и `shl edi,5`, то есть 32-битные слова по 5 бит сдвига.
// Биты читаются dword'ами и разбираются по половинам, чтобы не зависеть от
// того, как провайдер отдаёт 8 байт.
function readLfhBitmap(buffer, count) {
    var wide = getHeapFormat(getPointerSize()).wideBitmapWords;
    var width = wide ? 64 : 32;
    var words = Math.ceil(count / width);
    var dwords = words * (wide ? 2 : 1);
    var values = host.memory.readMemoryValues(buffer, dwords, 4);

    if (!values || values.length < dwords) {
        return null;
    }

    return { wide: wide, width: width, values: values };
}

function lfhBitmapBit(bitmap, index) {
    var word = Math.floor(index / bitmap.width);

    if (!bitmap.wide) {
        var only = heapValue(bitmap.values[word]) >>> 0;
        return (only >>> (index % 32)) & 1;
    }

    var low = heapValue(bitmap.values[word * 2]) >>> 0;
    var high = heapValue(bitmap.values[word * 2 + 1]) >>> 0;
    var bit = index % 64;

    return bit < 32
        ? (low >>> bit) & 1
        : (high >>> (bit - 32)) & 1;
}

function walkLfhSubsegment(block, blockSize, ctx) {
    var result = { blocks: 0, busy: 0, free: 0, broken: 0,
                   busySize: 0, freeSize: 0, busyHist: {}, freeHist: {} };
    var granularity = ctx.is64 ? 0x10 : 0x08;
    var udh = block.add(granularity);

    // Признак подсегмента — сигнатура в _HEAP_USERDATA_HEADER.
    var signature;

    try {
        signature = readUint32(udh.add(ctx.offsets.udhSignature));
    } catch (error) {
        return result;
    }

    if (signature !== LFH_SIGNATURE) {
        return result;
    }

    var sub;

    try {
        sub = readPointerAt(udh.add(ctx.offsets.udhSubSegment));
    } catch (error) {
        ctx.out.error("   lfhSubsegment " + toHexAddress(block, ctx.digits) +
                        ": cannot read subsegment pointer");
        result.broken++;
        return result;
    }

    if (isNullAddress(sub)) {
        ctx.out.error("   lfhSubsegment " + toHexAddress(block, ctx.digits) +
                        ": subsegment pointer is NULL");
        result.broken++;
        return result;
    }

    var count;
    var step;
    var first;

    try {
        count = readUint32(sub.add(ctx.offsets.subBlockCount)) & 0xffff;
        step = lfhBlockSize(sub, ctx.offsets, granularity);
        first = lfhFirstOffset(udh, ctx.offsets);
    } catch (error) {
        ctx.out.error("   lfhSubsegment " + toHexAddress(block, ctx.digits) +
                        ": cannot read subsegment");
        result.broken++;
        return result;
    }

    if (count === 0) {
        return result;
    }

    if (count > 0x1000) {
        ctx.out.error("   lfhSubsegment " + toHexAddress(block, ctx.digits) +
                        ": invalid block count " + count);
        result.broken++;
        return result;
    }

    if (first === null) {
        // Ключ один на процесс: не повторяем ошибку ни на каждый подсегмент,
        // ни на каждый хип. Остальные сообщения — только в -v.
        if (!ctx.out.lfhKeyError) {
            ctx.out.lfhKeyError = true;
            ctx.out.error(heapLine(0, "heap", toHexAddress(ctx.heap, ctx.digits),
                "lfhKey unreadable and cannot be derived, " +
                "LFH subsegments skipped"));
            result.broken++;
        }

        ctx.out.info(3, heapLine(3, "lfhSubsegment",
            toHexAddress(block, ctx.digits),
            "LFH key is unreadable, block offset unknown"));
        return result;
    }

    if (step < granularity) {
        return result;
    }

    var headerOffset = first + granularity;
    var used = headerOffset + step * count;

    // Сетка блоков должна помещаться в саму запись (в ntdll это отдельная
    // проверка индекса против BlockCount).
    if (used > blockSize) {
        ctx.out.error("   lfhSubsegment " + toHexAddress(block, ctx.digits) +
                        ": blockSize " + step.toString(16) +
                        " x blockCount " + count.toString(16) +
                        " overruns entry by 0x" + (used - blockSize).toString(16));
        result.broken++;
        return result;
    }

    if (ctx.verbose) {
        // Подсегмент — строка контекста уровня 3: печатается перед первым
        // lfhEntry.
        ctx.out.context(3, heapLine(3, "lfhSubsegment",
            toHexAddress(block, ctx.digits),
            "blockSize " + step.toString(16) +
            " blockCount " + count.toString(16) +
            " blockOffset " + headerOffset.toString(16) +
            (ctx.entryRecovered ? " recovered" : "")));
    }

    // Сверка связанных полей UDH и дескриптора: ntdll ведёт их согласованно.
    // В Windows 7 BusyBitmap в UDH нет, поэтому число блоков сверяется только
    // с BlockCount дескриптора.
    var hasBitmap = ctx.format.busyBitmap;
    var bitmapBuffer = null;
    var bitmap = null;
    var bitmapOk = true;

    if (hasBitmap) {
        var bitmapSize = readUint32(udh.add(ctx.offsets.udhBitmapSize));
        bitmapBuffer = readPointerAt(udh.add(ctx.offsets.udhBitmapBuffer));

        if (bitmapSize !== count) {
            ctx.out.error("   lfhSubsegment " + toHexAddress(block, ctx.digits) +
                            ": BusyBitmap.SizeOfBitMap " + bitmapSize +
                            " differs from BlockCount " + count);
            result.broken++;
        }

        bitmapOk = !isNullAddress(bitmapBuffer) || count === 0;

        if (isNullAddress(bitmapBuffer) && count > 0) {
            ctx.out.error("   lfhSubsegment " + toHexAddress(block, ctx.digits) +
                            ": BusyBitmap.Buffer is NULL");
            result.broken++;
        } else if (count > 0) {
            try {
                bitmap = readLfhBitmap(bitmapBuffer, count);
            } catch (error) {
                bitmap = null;
            }

            if (bitmap === null) {
                ctx.out.error("   lfhSubsegment " + toHexAddress(block, ctx.digits) +
                                ": cannot read BusyBitmap");
                result.broken++;
                bitmapOk = false;
            }
        }
    }

    var userBlocks = readPointerAt(sub.add(ctx.offsets.subUserBlocks));

    if (compareAddress(userBlocks, udh) !== 0) {
        ctx.out.error("   lfhSubsegment " + toHexAddress(block, ctx.digits) +
                        ": SubSegment.UserBlocks points to " +
                        toHexAddress(userBlocks, ctx.digits) +
                        ", expected " + toHexAddress(udh, ctx.digits));
        result.broken++;
    }

    var entry = block.add(headerOffset);
    var gridStart = entry;
    var index = 0;
    var failed = false;

    while (index < count) {
        // Кодовое слово, индекс и состояние лежат в одном заголовке:
        // одно чтение вместо трёх отдельных.
        var words;

        try {
            words = host.memory.readMemoryValues(
                entry, ctx.is64 ? 4 : 2, 4);

            if (!words || words.length < (ctx.is64 ? 4 : 2)) {
                throw new Error("short read");
            }
        } catch (error) {
            ctx.out.error("    lfhEntry " + toHexAddress(entry, ctx.digits) +
                        ": cannot read");
            result.broken++;
            failed = true;
            break;
        }

        var code = {
            lo: heapValue(ctx.is64 ? words[2] : words[0]),
            hi: ctx.is64 ? (heapValue(words[3]) & 0xff) : 0
        };
        var tail = heapValue(ctx.is64 ? words[3] : words[1]);
        var state = (tail >>> 24) & 0xff;
        var stored = (tail >>> 8) & 0xffff;

        if ((state & 0x80) === 0) {
            ctx.out.error("    lfhEntry " + toHexAddress(entry, ctx.digits) +
                        ": state " + state.toString(16) +
                        ": block does not exist");
            result.broken++;
            failed = true;
            break;
        }

        var lfhNotes = [];

        // Индекс блока в слове состояния: младшие 16 бит по +0x0D (x64) и
        // +0x05 (x86), начиная с Windows 8. В Windows 7 такого поля нет —
        // ntdll его там не заполняет и не проверяет.
        if (ctx.format.hasBlockIndex && stored !== index) {
            lfhNotes.push("    lfhEntry " + toHexAddress(entry, ctx.digits) +
                          ": index " + index.toString(16) +
                          ", stored " + stored.toString(16));
            result.broken++;
        }

        var check = lfhChecksum(
            entry, ctx.heap, ctx.lfhKey, ctx.is64, sub, udh, code, ctx.format);

        if (!check.ok) {
            ctx.out.error("    lfhEntry " + toHexAddress(entry, ctx.digits) +
                        ": checksum mismatch, expected " + check.expected +
                        ", actual " + check.actual +
                        ", diff " + check.diff);
            result.broken++;
            failed = true;
            break;
        }

        var unused = state & 0x3f;
        var busy = unused !== 0;

        // Сверка с BusyBitmap: бит занятости должен совпадать с состоянием.
        // Бит = 1 означает занятый блок.
        if (hasBitmap && bitmapOk && bitmap !== null) {
            var bitmapBusy = lfhBitmapBit(bitmap, index) !== 0;

            if (bitmapBusy !== busy) {
                lfhNotes.push("    lfhEntry " + toHexAddress(entry, ctx.digits) +
                              ": BusyBitmap says " +
                              (bitmapBusy ? "busy" : "free") +
                              ", state says " + (busy ? "busy" : "free"));
                result.broken++;
            }
        }

        if (busy) {
            result.busy++;
            var usedSize = step - unused;
            result.busySize += usedSize;

            if (ctx.out.statistics) {
                bumpSize(result.busyHist, usedSize);
            }
        } else {
            result.free++;
            result.freeSize += step;

            if (ctx.out.statistics) {
                bumpSize(result.freeHist, step);
            }
        }

        result.blocks++;
        var recordUsed = busy ? step - unused : step;

        if (ctx.verbose) {
            var lfhUsed = recordUsed;

            if (!ctx.out.exhausted() && ctx.out.matches(lfhUsed) &&
                ctx.out.hits(entry, step)) {
                ctx.out.final(4, heapLine(4, "lfhEntry",
                    toHexAddress(entry, ctx.digits),
                    "index " + padField(3, index) +
                    " used " + padField(5, lfhUsed) +
                    " (" + hexField(2, unused) + ")" +
                    (busy ? " busy" : " free")));
            }
        }

        // Замечания к блоку печатаются после него самого.
        for (var ni = 0; ni < lfhNotes.length; ni++) {
            ctx.out.error(lfhNotes[ni]);
        }

        entry = entry.add(step);
        index++;
    }

    // Сбор карты аллокаций: вместо записи на каждый LFH-слот храним одну
    // запись-сетку (lfhGrid); состояние слота дочитывается при обращении.
    if (ctx.collectorGrid && index > 0) {
        ctx.collectorGrid({
            kind: "lfhGrid",
            style: "lfh",
            heap: ctx.heap,
            parent: block,
            address: gridStart,
            step: step,
            count: index,
            size: step * index,
            is64: ctx.is64
        });
    }

    // За последним блоком сетки могут остаться байты — обычный паддинг
    // подсегмента. После ошибки остаток не описывается: сетка недостоверна.
    // Это информационная строка, а не аллокация: печатается сразу под
    // шапками, лимит не расходует.
    if (!failed && index === count && ctx.out.filter === null) {
        var tail = blockSize - (headerOffset + step * count);

        if (tail > 0) {
            ctx.out.info(4, heapLine(4, "tail", toHexAddress(entry, ctx.digits),
                "0x" + tail.toString(16) + " bytes"));
        }
    }

    return result;
}

// Блоки ранней LFH-зоны XP/2003. Заголовок блока — обычный _HEAP_ENTRY:
// Size/PreviousSize перекрыты SubSegmentCode, а SmallTagIndex/Flags/
// UnusedBytes/SegmentIndex лежат в слове +4. Признак блока зоны —
// SegmentIndex == 0xFF (RtlpWalkLFHBlock).
//
// Занятость — младший бит Flags. UnusedBytes == 0xFF означает маркер:
// точное значение лежит в последнем указателе слота, но ntdll берёт из него
// только младший байт. Размер сетки не зависит от ключа, поэтому блоки можно
// перечислять даже без ключа; ключ нужен только для проверки SubSegmentCode.
function walkXpLfhZone(entry, blockSize, zone, ctx) {
    var result = { blocks: 0, busy: 0, free: 0, broken: 0,
                   busySize: 0, freeSize: 0, busyHist: {}, freeHist: {} };
    var granularity = ctx.is64 ? 0x10 : 0x08;

    if (zone.count === 0) {
        return result;
    }

    if (zone.count > 0x1000) {
        ctx.out.error("   lfhSubsegment " + toHexAddress(entry, ctx.digits) +
                  ": invalid block count " + zone.count);
        result.broken++;
        return result;
    }

    if (zone.step < granularity) {
        return result;
    }

    var headerOffset = zone.headerOffset;
    var used = headerOffset + zone.step * zone.count;

    if (used > blockSize) {
        ctx.out.error("   lfhSubsegment " + toHexAddress(entry, ctx.digits) +
                  ": blockSize " + zone.step.toString(16) +
                  " x blockCount " + zone.count.toString(16) +
                  " overruns entry by 0x" + (used - blockSize).toString(16));
        result.broken++;
        return result;
    }

    if (ctx.verbose) {
        ctx.out.context(3, heapLine(3, "lfhSubsegment",
            toHexAddress(entry, ctx.digits),
            "blockSize " + zone.step.toString(16) +
            " blockCount " + zone.count.toString(16) +
            " blockOffset " + headerOffset.toString(16) +
            (ctx.entryRecovered ? " recovered" : "")));
    }

    function partsText(parts) {
        return ctx.is64
            ? hexField(8, parts.hi) + hexField(8, parts.lo)
            : hexField(8, parts.lo);
    }

    var subParts = addressParts(zone.sub);
    var gridStart = entry.add(headerOffset);
    var index = 0;
    var failed = false;

    while (index < zone.count) {
        var header = entry.add(headerOffset + zone.step * index);
        var words;

        try {
            words = host.memory.readMemoryValues(
                header, ctx.is64 ? 4 : 2, 4);

            if (!words || words.length < (ctx.is64 ? 4 : 2)) {
                throw new Error("short read");
            }
        } catch (error) {
            ctx.out.error("    lfhEntry " + toHexAddress(header, ctx.digits) +
                      ": cannot read");
            result.broken++;
            failed = true;
            break;
        }

        var tail = heapValue(ctx.is64 ? words[3] : words[1]);
        var flags = (tail >>> 8) & 0xff;
        var unusedField = (tail >>> 16) & 0xff;
        var segment = (tail >>> 24) & 0xff;
        var busy = (flags & 1) !== 0;
        var notes = [];

        if (segment !== 0xff) {
            notes.push("    lfhEntry " + toHexAddress(header, ctx.digits) +
                       ": invalid LFH marker 0x" + hexField(2, segment));
            result.broken++;
        }

        if (ctx.lfhKey !== null && ctx.lfhKey !== undefined) {
            try {
                var decoded = xpBlockSubParts(
                    header, ctx.heap, ctx.lfhKey, ctx.is64);

                if (decoded.lo !== subParts.lo || decoded.hi !== subParts.hi) {
                    notes.push("    lfhEntry " + toHexAddress(header, ctx.digits) +
                               ": invalid block code, expected " +
                               partsText(subParts) + ", actual " +
                               partsText(decoded));
                    result.broken++;
                }
            } catch (error) {
                notes.push("    lfhEntry " + toHexAddress(header, ctx.digits) +
                           ": cannot decode block code");
                result.broken++;
            }
        }

        var unused = 0;
        var usedSize;

        if (busy) {
            unused = unusedField;

            if (unused >= 0xff) {
                try {
                    // ntdll читает последний указатель слота, но использует
                    // только младший байт (RtlpWalkLFHBlock).
                    var raw = readPointerAt(
                        header.add(zone.step - ctx.pointerSize));
                    unused = heapValue(raw) & 0xff;
                } catch (error) {
                    // поле недоступно — оставляем маркер
                }
            }

            usedSize = zone.step - unused;

            if (usedSize < 0) {
                usedSize = 0;
            }

            result.busy++;
            result.busySize += usedSize;

            if (ctx.out.statistics) {
                bumpSize(result.busyHist, usedSize);
            }
        } else {
            // У свободного блока UnusedBytes не участвует: как и для обычных
            // записей, used равен полному размеру слота.
            usedSize = zone.step;
            result.free++;
            result.freeSize += usedSize;

            if (ctx.out.statistics) {
                bumpSize(result.freeHist, usedSize);
            }
        }

        result.blocks++;

        if (ctx.verbose && !ctx.out.exhausted() && ctx.out.matches(usedSize) &&
            ctx.out.hits(header, zone.step)) {
            ctx.out.final(4, heapLine(4, "lfhEntry",
                toHexAddress(header, ctx.digits),
                "index " + padField(3, index) +
                " used " + padField(5, usedSize) +
                " (" + hexField(2, unused) + ")" +
                (busy ? " busy" : " free")));
        }

        for (var ni = 0; ni < notes.length; ni++) {
            ctx.out.error(notes[ni]);
        }

        index++;
    }

    if (ctx.collectorGrid && index > 0) {
        ctx.collectorGrid({
            kind: "lfhGrid",
            style: "xp",
            heap: ctx.heap,
            parent: entry,
            address: gridStart,
            step: zone.step,
            count: index,
            size: zone.step * index,
            is64: ctx.is64
        });
    }

    if (!failed && index === zone.count && ctx.out.filter === null) {
        var tail = blockSize - used;

        if (tail > 0) {
            ctx.out.info(4, heapLine(4, "tail",
                toHexAddress(entry.add(used), ctx.digits),
                "0x" + tail.toString(16) + " bytes"));
        }
    }

    return result;
}

// Проверки виртуального блока по RtlpWalkHeap.
//
// Запись списка _HEAP.VirtualAllocdBlocks обходится как обычная запись:
// ntdll берёт BusyBlock (node + 0x30 / + 0x18) и обрабатывает его общим
// путём — раскодирует XOR-ом с _HEAP.Encoding, проверяет бит занятости
// и контрольную сумму SmallTagIndex.
//
// CommitSize — размер закоммиченной части в байтах, он всегда кратен
// странице: ntdll округляет его вверх по 4 КБ при выделении.
//
// Возвращает число найденных проблем.
function checkVirtualBlock(node, commitSize, ctx) {
    var problems = 0;
    var granule = ctx.is64 ? 16 : 8;
    var headerOffset = ctx.offsets.vaBusyBlock;
    var header = node.add(headerOffset);

    function fail(text) {
        ctx.out.error(heapLine(1, "virtualBlock",
            toHexAddress(node, ctx.digits), text));
        problems++;
    }

    // CommitSize приходит Int64; для проверок достаточно младших 32 бит:
    // размер закоммиченной части в этих дампах много меньше 4 ГБ.
    var low = commitSize.getLowPart() >>> 0;
    var high = commitSize.getHighPart();

    var decoded;

    try {
        decoded = decodeHeapEntry(header, ctx.encoding, ctx.is64);
    } catch (error) {
        fail("cannot read BusyBlock");
        return problems;
    }

    // CommitSize обязан быть кратен странице и вмещать заголовок с данными.
    if ((low & 0xfff) !== 0) {
        fail("commitSize 0x" + commitSize.toString(16) +
             " is not page aligned");
    }

    if (high === 0 && low < headerOffset + granule) {
        fail("commitSize 0x" + commitSize.toString(16) +
             " does not fit the header");
        return problems;
    }

    // Общий путь проверки записи: занятость и контрольная сумма.
    if (!decoded.busy) {
        fail("BusyBlock is not busy: flags " + decoded.flags.toString(16));
    }

    if (!decoded.checksumOk) {
        fail("BusyBlock checksum mismatch, expected " +
             hexField(2, decoded.checksum) +
             ", actual " + hexField(2, decoded.tag) +
             ", diff " + hexField(2, decoded.checksum ^ decoded.tag) +
             ", size " + decoded.size.toString(16) +
             " flags " + decoded.flags.toString(16));
    }

    return problems;
}

// Подробный разбор одного хипа.
// Всё печатается через out: context копит строки, final выталкивает их и
// печатает аллокацию, info печатает вспомогательную строку, error — ошибку.
// write пишет сводку напрямую. Ошибки видны в любом режиме. Вложенные
// элементы обходятся и проверяются всегда, независимо от того, что попадёт
// в вывод.
function reportHeapContents(heap, kind, ctx) {
    ctx.heap = heap;
    ctx.entryRecovered = false;
    ctx.recovery = ctx.recover
        ? { entries: 0, segments: 0, gaps: 0 }
        : null;

    // xorKey и lfhKey печатаются в строке кучи: отдельные строки на каждое
    // значение раздували вывод, а оба поля относятся к куче целиком.
    ctx.encoding = readHeapEncoding(ctx);
    ctx.lfhKey = readLfhKey();

    // Символа ntdll!RtlpLFHKey может не быть. Ключ выводится из самих блоков:
    // в XP/2003 и Windows 7/8 — по известному смещению, в Windows 10 — по
    // Index блока с проверкой на всей сетке. Успех кэшируется на процесс.
    if (ctx.lfhKey === null && kind === "heap") {
        ctx.lfhKey = cachedLfhKey(ctx);
    }

    if (ctx.verbose) {
        var heapDetail = ctx.encoding
            ? "xorKey " + ctx.encoding.keyHex
            : "xorKey unreadable";

        heapDetail += " lfhKey " +
            (ctx.lfhKey === null ? "unreadable" : lfhKeyText(ctx.lfhKey));

        if (isProtectedHeap(heap, kind, getHeapOffsets(getPointerSize()))) {
            heapDetail += " protected";
        }

        // Тип печатается только для нетипичных куч: для обычной _HEAP слово
        // "heap" в начале строки избыточно.
        if (kind !== "heap") {
            heapDetail += " " + kind;
        }

        var heapLineText = heapLine(0, "heap", toHexAddress(heap, ctx.digits),
            heapDetail);

        // Шапка уровня 0: печатается только при появлении первой аллокации.
        // Новая куча отменяет всё накопленное от прошлой.
        ctx.out.reset(0);
        ctx.out.context(0, heapLineText);
    }
    if (kind !== "heap") {
        ctx.out.info(1, heapLine(1, "walk", "",
            kind === "segment_heap"
                ? "segment heap: walking is not implemented"
                : "not a heap: walking is not possible"));

        return { problems: 0 };
    }

    // XP/2003 хранят UCR в сегментах; для остальных версий — одно кольцо кучи.
    var ranges = ctx.format.rangesInSegment
        ? []
        : readUncommittedRanges(heap, ctx.offsets);
    var segments;

    try {
        segments = collectHeapSegments(heap, ctx.offsets, function (text) {
            ctx.out.error(heapLine(1, "segments", "", text));
        });
    } catch (error) {
        ctx.out.error(heapLine(1, "segments", "",
            "cannot read segment list: " + error.message));
        return { problems: 1 };
    }

    if (ctx.recover) {
        var recoveredSegments = recoverHeapSegments(heap, segments, ctx);

        for (var rs = 0; rs < recoveredSegments.length; rs++) {
            segments.push(recoveredSegments[rs]);
        }
    }

    var total = { blocks: 0, busy: 0, free: 0, broken: 0,
                  busySize: 0, freeSize: 0,
                  lfhBlocks: 0, lfhBusy: 0, lfhFree: 0,
                  lfhBusySize: 0, lfhFreeSize: 0,
                  busyHist: {}, freeHist: {} };

    for (var i = 0; i < segments.length; i++) {
        var stats = walkSegmentEntries(segments[i], ranges, ctx);

        total.blocks += stats.blocks;
        total.busy += stats.busy;
        total.free += stats.free;
        total.broken += stats.broken;
        total.busySize += stats.busySize;
        total.freeSize += stats.freeSize;
        total.lfhBlocks += stats.lfhBlocks;
        total.lfhBusy += stats.lfhBusy;
        total.lfhFree += stats.lfhFree;
        total.lfhBusySize += stats.lfhBusySize;
        total.lfhFreeSize += stats.lfhFreeSize;
        mergeHist(total.busyHist, stats.busyHist);
        mergeHist(total.freeHist, stats.freeHist);
    }

    // Виртуальные блоки.
    try {
        var blocks = collectList(
            heap.add(ctx.offsets.virtualAllocdBlocks), 0, 0x1000);

        for (var v = 0; v < blocks.length; v++) {
            var reserve = readPointerAt(blocks[v].add(ctx.offsets.vaReserve));
            var commit = readPointerAt(blocks[v].add(ctx.offsets.vaCommit));

            // Сбор карты аллокаций (heapMapCache): виртуальный блок кучи.
            if (ctx.collector) {
                var commitSize = addressDelta(
                    commit, host.parseInt64("0", 16));

                ctx.collector({
                    kind: "virtual",
                    heap: heap,
                    address: blocks[v],
                    size: commitSize,
                    used: commitSize,
                    busy: true,
                    reserve: reserve,
                    commit: commit
                });
            }

            // virtualBlock — конечный элемент, но у него нет used, поэтому
            // фильтру по размеру он не соответствует и при -flt не печатается
            // (иначе он ещё и съедал бы квоту -n).
            if (ctx.verbose && ctx.out.filter === null && !ctx.out.exhausted() &&
                ctx.out.hits(blocks[v], commit)) {
                // Виртуальный блок лежит вне сегментов: в пути к нему нет
                // segment, накопленный от предыдущего обхода.
                if (ctx.out.target !== null) {
                    ctx.out.reset(1);
                }

                ctx.out.final(1, heapLine(1, "virtualBlock",
                    toHexAddress(blocks[v], ctx.digits),
                    "reserve 0x" + reserve.toString(16) +
                    " commit 0x" + commit.toString(16)));
            }

            total.broken += checkVirtualBlock(blocks[v], commit, ctx);
        }
    } catch (error) {
        ctx.out.error(heapLine(1, "virtualBlocks", "", error.message));
        total.broken++;
    }

    // Незакоммиченные диапазоны печатаются в тех сегментах, где встретились;
    // здесь — только сводка, если сегментов не было.
    if (ctx.verbose && segments.length === 0) {
        for (var r = 0; r < ranges.length; r++) {
            ctx.out.info(1, heapLine(1, "uncommitted",
                toHexAddress(ranges[r].start, ctx.digits),
                "0x" + ranges[r].size.toString(16) + " bytes"));
        }
    }

    // LFH-бакеты: подсегменты, которые не нашлись внутри internal-блоков.
    // _HEAP_LFH_CONTEXT есть только с Windows 10: в Windows 7 и 8 FrontEndHeap
    // указывает на другую структуру, и читать её этим кодом нельзя.
    // Строки lfhBucket печатаются только при -v, поэтому без него обход
    // бакетов не нужен: это заметная часть времени на больших кучах.
    if (ctx.verbose && ctx.format.lfhContext) {
        try {
            var typeValue = heapValue(host.memory.readMemoryValues(
                heap.add(ctx.offsets.frontEndHeapType), 1, 1)[0]);

            if (typeValue === 2) {
                walkLfhBuckets(ctx);
            }
        } catch (error) {
            ctx.out.info(1, heapLine(1, "lfhBuckets", "", error.message));
        }
    }

    if (ctx.verbose) {
        // Сводка пишется напрямую: она не шапка и не аллокация, ждать
        // конечного элемента незачем. При -x она лишняя: выводится только
        // путь к найденному блоку. При -flt тоже: вывод — только совпадения.
        if (ctx.out.target === null && ctx.out.filter === null) {
            ctx.out.write(heapLine(1, "stats", "",
                "entries " + total.blocks +
                " (busy " + total.busy + " [" + total.busySize + "]" +
                ", free " + total.free + " [" + total.freeSize + "])" +
                ", lfh " + total.lfhBlocks +
                " (busy " + total.lfhBusy + " [" + total.lfhBusySize + "]" +
                ", free " + total.lfhFree + " [" + total.lfhFreeSize + "])"));
        }
    }

    // -stat: гистограмма по размерам, печатается после полного обхода хипа
    // и не зависит от -v. Если -stat задан, статистика выводится всегда,
    // в том числе вместе с -x и -flt.
    if (ctx.out.statistics) {
        printSizeStats(" total busy: ", total.busyHist, ctx.out, ctx.out.limit);
        printSizeStats(" total free: ", total.freeHist, ctx.out, ctx.out.limit);
    }

    if (ctx.recover && ctx.recovery &&
        ctx.out.target === null && ctx.out.filter === null &&
        (ctx.recovery.entries > 0 || ctx.recovery.segments > 0 ||
         ctx.recovery.gaps > 0)) {
        ctx.out.recovery(
            "recovered: entries " + formatCount(ctx.recovery.entries) +
            ", segments " + formatCount(ctx.recovery.segments) +
            ", gaps " + formatCount(ctx.recovery.gaps));
    }

    return { problems: total.broken };
}

// LFH-подсегменты из бакетов _HEAP_LFH_CONTEXT.
function walkLfhBuckets(ctx) {
    var context;

    try {
        context = readPointerAt(ctx.heap.add(ctx.offsets.frontEndHeap));
    } catch (error) {
        return;
    }

    if (isNullAddress(context)) {
        return;
    }

    for (var index = 0; index < LFH_BUCKET_COUNT; index++) {
        var bucket;

        try {
            bucket = readPointerAt(context.add(
                ctx.offsets.lfhBuckets + index * ctx.pointerSize));
        } catch (error) {
            continue;
        }

        if (isNullAddress(bucket)) {
            continue;
        }

        var subsegments;

        try {
            subsegments = collectList(
                bucket.add(ctx.offsets.lfhAvailable),
                ctx.offsets.lfhAvailable, 0x1000).concat(collectList(
                    bucket.add(ctx.offsets.lfhFull),
                    ctx.offsets.lfhFull, 0x1000));
        } catch (error) {
            continue;
        }

        for (var i = 0; i < subsegments.length; i++) {
            if (!ctx.verbose) {
                break;
            }

            var subsegment = subsegments[i];
            var blockSize;
            var blockCount;
            var freeCount;

            try {
                blockSize = readUint32(
                    subsegment.add(ctx.offsets.lfhBlockSize)) & 0xffff;
                blockCount = readUint32(
                    subsegment.add(ctx.offsets.lfhBlockCount)) & 0xffff;
                freeCount = readUint32(
                    subsegment.add(ctx.offsets.lfhFreeCount)) & 0xffff;
            } catch (error) {
                ctx.out.info(2, heapLine(2, "lfhBucket",
                    toHexAddress(subsegment, ctx.digits), "cannot read"));
                continue;
            }

            ctx.out.info(2, heapLine(2, "lfhBucket",
                toHexAddress(subsegment, ctx.digits),
                "bucket " + index.toString(16) +
                " blockSize " + (blockSize * 16).toString(16) +
                " blocks " + blockCount.toString(16) +
                " free " + freeCount.toString(16)));
        }
    }
}

// Попадает ли адрес target в LFH-сетку внутренней записи. Нужно, чтобы при
// -x не печатать обёртку и сам блок одновременно: если адрес внутри блока,
// ответ даёт lfhEntry.
function lfhCoversTarget(block, target, is64) {
    var offsets = getHeapWalkOffsets(is64 ? 8 : 4);
    var granule = is64 ? 0x10 : 0x08;
    var udh = block.add(granule);
    var sub;
    var count;
    var step;
    var first;

    try {
        sub = readPointerAt(udh.add(offsets.udhSubSegment));

        if (isNullAddress(sub)) {
            return false;
        }

        count = readUint32(sub.add(offsets.subBlockCount)) & 0xffff;
        step = lfhBlockSize(sub, offsets, granule);
        first = lfhFirstOffset(udh, offsets);
    } catch (error) {
        return false;
    }

    if (count === 0 || first === null || step === 0) {
        return false;
    }

    var entry = block.add(first + granule);
    var end = entry.add(step * count);

    return compareAddress(target, entry) >= 0 &&
           compareAddress(target, end) < 0;
}

function findFoundKind(heap) {
    try {
        return classifyHeap(heap, getHeapOffsets(getPointerSize())).kind;
    } catch (error) {
        return "unknown";
    }
}

// Перечисление хипов процесса.
// Основной источник — связный список ntdll!RtlpProcessHeaps (Windows 10 2004+,
// проверено на 26100). Если символа нет (например, 17763), берётся массив
// PEB.ProcessHeaps[0..NumberOfHeaps-1]. Результаты объединяются без дублей.
// Без адреса обходятся все хипы на полную глубину; -v включает подробный
// вывод элементов, ошибки печатаются всегда.
function runHeap(attrs, flags) {
    // Разрешение RtlpLFHKey кэшируется на команду: если символа нет, не
    // повторяем дорогой ExecuteCommand на каждой зоне, но даём следующей
    // команде шанс после догрузки символов.
    lfhKeySymbolAddress = undefined;

    var pointerSize = getPointerSize();
    var digits = pointerSize * 2;
    var verbose = !!(flags && flags.verbose);
    var limit = flags && flags.limit !== undefined ? flags.limit : null;
    var target = flags && flags.target !== undefined ? flags.target : null;
    var filter = flags && flags.filter !== undefined ? flags.filter : null;
    var recover = !!(flags && flags.recover);

    // Фильтр по размеру подразумевает подробный обход: иначе печатать нечего.
    if (filter !== null) {
        verbose = true;
    }

    // -x: не отдельный проход, а фильтр по адресу внутри обычного обхода.
    // Без -n подразумевается лимит 1: напечатать найденный блок и остановиться.
    var searchTarget = target;

    if (searchTarget !== null) {
        verbose = true;

        if (limit === null) {
            limit = 1;
        }
    }

    var out = {
        // Целевой адрес -x (null — обычный обход). Через out, потому что
        // функции обхода живут вне runHeap.
        target: searchTarget,
        // Активный фильтр по размеру: null — печатать всё.
        filter: filter,
        // Собирать ли гистограмму размеров для -stat. Без -stat она не нужна:
        // это заметная доля работы на больших кучах.
        statistics: !!(flags && flags.statistics),
        // Ошибка о недоступном LFH-ключе выводится один раз на команду:
        // ключ один на процесс, поэтому повторять её для каждого хипа незачем.
        lfhKeyError: false,
        // Сколько конечных элементов (entry, lfhEntry, virtualBlock) уже
        // напечатано в текущем хипе и предел на хип.
        printed: 0,
        limit: limit,
        // Накопленные строки-контекста: { level, text }. Это список, а не
        // слот на уровень: несколько строк одного уровня сохраняются
        // (например, два незакоммиченных диапазона подряд).
        pending: [],
        // Прямая печать вне очереди шапок: сводка, строки статистики.
        // Выводится только в подробном режиме — вызывается уже под его
        // условием, но проверка защищает от случайного вызова.
        write: function (line) {
            if (!verbose) {
                return;
            }

            host.diagnostics.debugLog(line, "\n");
        },
        // Статистика -stat: печатается всегда, когда запрошена, но не через
        // канал ошибок и не расходует лимит -n.
        stat: function (line) {
            out.flush();
            host.diagnostics.debugLog(line, "\n");
        },
        // Исчерпан ли лимит конечных элементов в этом хипе.
        exhausted: function () {
            return out.limit !== null && out.printed >= out.limit;
        },
        // Совпадает ли полезный размер с фильтром.
        matches: function (used) {
            if (filter === null) {
                return true;
            }

            return used >= filter.low && used <= filter.high;
        },
        // Попадает ли адрес в блок [-x]. Для обычного обхода всегда true:
        // цель не задана, печатается всё.
        contains: function (start, size) {
            if (out.target === null) {
                return false;
            }

            return compareAddress(out.target, start) >= 0 &&
                   compareAddress(out.target, start.add(size)) < 0;
        },
        // Попадает ли адрес в блок [-x]. Для обычного обхода всегда true:
        // цель не задана, печатается всё.
        hits: function (start, size) {
            if (out.target === null) {
                return true;
            }

            // После попадания в цель печать продолжается подряд: -n при -x
            // означает «показать найденный блок и следующие X-1 элементов».
            if (out.found) {
                return true;
            }

            if (out.contains(start, size)) {
                out.found = true;
                return true;
            }

            return false;
        },
        // Сброс на новый хип.
        startHeap: function () {
            out.printed = 0;
            out.pending = [];
            out.found = false;
        },
        // Сброс накопленного до указанного уровня включительно: всё, что
        // относилось к прежнему контексту того же или более глубокого уровня,
        // больше не нужно. Вызывается явно для heap и segment — так модель
        // не зависит от значений level внутри line.
        reset: function (level) {
            while (out.pending.length > 0 &&
                   out.pending[out.pending.length - 1].level >= level) {
                out.pending.pop();
            }
        },
        // Канал вывода. Четыре метода вместо одного с текстовым видом:
        // опечатка в имени даёт TypeError сразу, а не тихое изменение
        // поведения.
        //
        // context — строка контекста: копится в pending и ждёт конечного
        // элемента. Однотипные строки одного уровня накапливаются.
        //
        // final — конечный элемент (аллокация): печатает накопленное, затем
        // сама строка; счётчик -n растёт.
        //
        // info — информационная строка (tail, uncommitted, lfhBucket):
        // печатается вместе с накопленным, конечным элементом не считается.
        //
        // error — ошибка элемента: накопленное выталкивается, чтобы было
        // видно, к чему она относится. Печатается в любом режиме.
        //
        // Если конечных элементов не было, накопленное просто пропадает.
        context: function (level, text) {
            if (!verbose) {
                return;
            }

            // -x: pending — это стек пути, а не набор шапок. Строки того же
            // или более глубокого уровня — соседи, а не предки: они не
            // попадут в путь к найденному блоку.
            if (out.target !== null) {
                while (out.pending.length > 0 &&
                       out.pending[out.pending.length - 1].level >= level) {
                    out.pending.pop();
                }
            }

            out.pending.push({ level: level, text: text });
        },
        final: function (level, text) {
            if (!verbose) {
                return;
            }

            if (out.exhausted()) {
                return;
            }

            out.flush();
            host.diagnostics.debugLog(text, "\n");
            out.printed++;
        },
        info: function (level, text) {
            if (!verbose) {
                return;
            }

            // При -x нужен только путь к блоку, при -flt — только совпадения:
            // информационные строки лишние.
            if (out.target !== null || out.filter !== null) {
                return;
            }

            if (out.exhausted()) {
                return;
            }

            out.flush();
            host.diagnostics.debugLog(text, "\n");
        },
        // Ошибки печатаются в любом режиме, лимит не расходуют.
        error: function (text) {
            out.flush();
            host.diagnostics.debugLog(text, "\n");
        },
        // Сообщения режима -r о восстановлении/дырах: печатаются в любом
        // режиме, как и ошибки.
        recovery: function (text) {
            out.flush();
            host.diagnostics.debugLog(text, "\n");
        },
        // Печать всего накопленного и очистка списка.
        flush: function () {
            for (var i = 0; i < out.pending.length; i++) {
                host.diagnostics.debugLog(out.pending[i].text, "\n");
            }

            out.pending = [];
        }
    };

    // Контекст обхода: всё, что разделяют функции разбора хипа. Собирается
    // один раз на команду; heap/encoding/lfhKey обновляются на каждый хип
    // в reportHeapContents. offsets — смещения содержимого (getHeapWalkOffsets),
    // а не список куч.
    var ctx = {
        pointerSize: pointerSize,
        is64: pointerSize === 8,
        digits: digits,
        offsets: getHeapWalkOffsets(pointerSize),
        format: getHeapFormat(pointerSize),
        out: out,
        verbose: verbose,
        heap: null,
        encoding: null,
        lfhKey: null,
        recover: recover
    };

    var pebOffsets = getHeapOffsets(pointerSize);
    var listLayout = getHeapListLayout(pointerSize);
    var totalProblems = 0;

    function reportSize(count, truncated) {
        if (truncated) {
            host.diagnostics.debugLog(
                "heaps: > ", formatCount(limit), "\n");
        } else {
            host.diagnostics.debugLog(
                "heaps: ", formatCount(count), "\n");
        }
    }

    // -x: не отдельный проход, а фильтр по адресу внутри обычного обхода.
    // Единственное отличие — какие хипы обходить: с адресом хипа только он,
    // без адреса все. Печать делает обычный reportHeapContents, а какие
    // аллокации попали в цель, решает out.hits.
    function runSearch(only) {
        var heaps = only;

        if (heaps === null) {
            heaps = collectProcessHeaps(pebOffsets, listLayout, null).heaps;

            if (heaps.length === 0) {
                return;
            }
        }

        for (var i = 0; i < heaps.length; i++) {
            out.startHeap();

            var kind = findFoundKind(heaps[i]);

            if (kind !== "heap") {
                continue;
            }

            reportHeapContents(heaps[i], kind, ctx);

            // Нашли и напечатали нужное количество конечных элементов —
            // остальные хипы не нужны.
            if (out.limit !== null && out.printed >= out.limit) {
                return;
            }
        }
    }

    // Указан адрес: разбираем только этот хип, список не запрашиваем.
    if (attrs.address !== undefined) {
        var single = attrs.address;

        // -x вместе с адресом хипа: ищем только в нём.
        if (target !== null) {
            runSearch([single]);
            return;
        }

        out.startHeap();
        var singleKind = classifyHeap(single, pebOffsets).kind;
        var result = reportHeapContents(single, singleKind, ctx);

        totalProblems += result.problems;

        if (!verbose) {
            reportSize(1, false);
        }

        if (totalProblems > 0) {
            host.diagnostics.debugLog(
                "problems: " + totalProblems + "\n");
        }

        return;
    }

    // -x без адреса хипа: ищем по всем хипам процесса.
    if (target !== null) {
        runSearch(null);
        return;
    }

    function report(message) {
        host.diagnostics.debugLog(message, "\n");
    }

    var collected = collectProcessHeaps(pebOffsets, listLayout, report);

    // Ни списка, ни PEB: куч собрать не удалось, ошибка уже напечатана.
    if (collected.pebFailed && !collected.usedList) {
        reportSize(0, false);
        return;
    }

    var walked = 0;

    // Полный обход собирает карту аллокаций, если кэша ещё нет. С -r
    // перестраиваем кэш, только если прошлая сборка была без -r и с
    // ошибками; если кэш уже собирался с -r, повторно его не трогаем.
    var recoverCache = recover && heapMapCache !== null &&
                       !heapMapCache.recovered &&
                       (heapMapCache.problems || 0) > 0;
    var collectHeapMap = heapMapCache === null || recoverCache;
    var collectedAllocations = collectHeapMap ? [] : null;

    if (collectHeapMap) {
        ctx.collector = function (record) {
            collectedAllocations.push(record);
        };
        ctx.collectorGrid = function (record) {
            collectedAllocations.push(record);
        };
    }

    for (var index2 = 0; index2 < collected.heaps.length; index2++) {
        var heapAddress = collected.heaps[index2];
        out.startHeap();

        var kind = "unknown";
        var notes = [];

        try {
            var info = classifyHeap(heapAddress, pebOffsets);
            kind = info.kind;

            if (info.kind === "unknown") {
                notes.push("unknown type" +
                           (info.marker === null
                                ? ""
                                : ": marker 0x" + info.marker.toString(16)));
            }

            if (info.kind === "heap") {
                var signature = readUint32(
                    heapAddress.add(pebOffsets.heapSignature));

                if (signature !== HEAP_SIGNATURE) {
                    notes.push("broken signature 0x" +
                               signature.toString(16) + ", expected 0x" +
                               HEAP_SIGNATURE.toString(16));
                }
            }

        } catch (error) {
            notes.push("cannot read");
        }

        // Ошибки уровня хипа печатаются всегда.
        for (var n = 0; n < notes.length; n++) {
            host.diagnostics.debugLog(
                "heap: " + toHexAddress(heapAddress, digits) +
                ": " + notes[n] + "\n");
            totalProblems++;
        }

        var result = reportHeapContents(heapAddress, kind, ctx);

        totalProblems += result.problems;

        walked++;
    }

    if (collectHeapMap) {
        heapMapCache = {
            heaps: collected.heaps,
            allocations: collectedAllocations,
            problems: totalProblems,
            sorted: false,
            recovered: !!recover
        };
        applyHeapMapToMemoryMap();
    }

    reportSize(walked, false);

    if (totalProblems > 0) {
        host.diagnostics.debugLog(
            "problems: " + totalProblems + "\n");
    }
}

// ---------------------------------------------------------------------------
// Карта аллокаций по всем хипам: глобальный кэш на скрипт.
//
// Отдельной команды нет. Кэш собирается лениво:
//   - полный обход heap (без адреса хипа и без -x) собирает его, только
//     если кэша ещё нет; при существующем кэше обход идёт без сохранения;
//   - mem -v <address> и s -v строят его при отсутствии (getHeapMap(false));
//   - mem -f перестраивает принудительно (getHeapMap(true));
//   - если кэш есть, applyHeapMapToRegions помечает unknown-регионы
//     карты памяти, пересекающиеся с аллокациями, как heap.
//
// В allocations лежат записи видов:
//   - "entry": обычный блок (heap, segment, segmentBase, address, prev,
//     size, used, unused, flags, busy, internal, lfhZone);
//   - "lfhGrid": дескриптор сетки LFH-слотов подсегмента/зоны (heap,
//     parent, address, step, count, size, style "lfh"|"xp", is64) — вместо
//     записи на каждый LFH-слот; конкретный слот материализуется
//     materializeLfhSlot() при обращении по адресу;
//   - "virtual": виртуальный блок (heap, address, size/used, busy, reserve,
//     commit).
// Для entry sortKey — Number-ключ адреса; адреса — Int64. Сортировка
// ленивая (map.sorted), выполняется ensureHeapMapSorted() при первом
// поиске/применении. Другие команды могут брать кэш через
// getHeapMap(force).
// ---------------------------------------------------------------------------

var heapMapCache = null;

function addressToNumber(value) {
    return value.getHighPart() * 0x100000000 +
           (value.getLowPart() >>> 0);
}

// Сортировка по заранее посчитанному числовому ключу адреса (для
// пользовательских адресов < 2^53 ключ точен).
function sortHeapAllocations(allocations) {
    for (var i = 0; i < allocations.length; i++) {
        if (allocations[i].sortKey === undefined) {
            allocations[i].sortKey = addressToNumber(allocations[i].address);
        }
    }

    allocations.sort(function (left, right) {
        if (left.sortKey !== right.sortKey) {
            return left.sortKey - right.sortKey;
        }

        if (left.kind !== right.kind) {
            return left.kind < right.kind ? -1 : 1;
        }

        return left.size - right.size;
    });

    return allocations;
}

// Ленивая сортировка: выполняется один раз перед первым поиском по кэшу.
function ensureHeapMapSorted(map) {
    if (map && !map.sorted) {
        sortHeapAllocations(map.allocations);
        map.sorted = true;
    }

    return map;
}

// Пустой out для reportHeapContents: обход идёт без печати, ошибки не
// выводятся, лимитов и фильтров нет.
function createSilentHeapOut() {
    return {
        target: null,
        filter: null,
        statistics: false,
        lfhKeyError: false,
        printed: 0,
        limit: null,
        pending: [],
        found: false,
        write: function () {},
        stat: function () {},
        exhausted: function () { return false; },
        matches: function () { return true; },
        contains: function () { return false; },
        hits: function () { return true; },
        startHeap: function () {},
        reset: function () {},
        context: function () {},
        final: function () {},
        info: function () {},
        error: function () {},
        recovery: function () {},
        flush: function () {}
    };
}

// Строит заново карту аллокаций по всем кучам процесса.
function buildHeapMap() {
    // Как в runHeap: даём следующей команде шанс заново разрешить
    // ntdll!RtlpLFHKey после возможной догрузки символов.
    lfhKeySymbolAddress = undefined;

    var pointerSize = getPointerSize();
    var allocations = [];
    var out = createSilentHeapOut();
    var ctx = {
        pointerSize: pointerSize,
        is64: pointerSize === 8,
        digits: pointerSize * 2,
        offsets: getHeapWalkOffsets(pointerSize),
        format: getHeapFormat(pointerSize),
        out: out,
        verbose: false,
        recover: false,
        heap: null,
        encoding: null,
        lfhKey: null,
        collector: function (record) {
            allocations.push(record);
        },
        collectorGrid: function (record) {
            allocations.push(record);
        }
    };
    var pebOffsets = getHeapOffsets(pointerSize);
    var listLayout = getHeapListLayout(pointerSize);
    var collected = collectProcessHeaps(pebOffsets, listLayout, null);
    var heaps = collected.heaps;
    var totalProblems = 0;

    for (var i = 0; i < heaps.length; i++) {
        var heapAddress = heaps[i];
        out.startHeap();

        var kind = "unknown";

        try {
            kind = classifyHeap(heapAddress, pebOffsets).kind;
        } catch (error) {
            kind = "unknown";
        }

        if (kind !== "heap") {
            continue;
        }

        var result = reportHeapContents(heapAddress, kind, ctx);
        totalProblems += result.problems;
    }

    return {
        heaps: heaps,
        allocations: allocations,
        problems: totalProblems,
        sorted: false,
        recovered: false
    };
}

// Доступ к кэшу карты аллокаций; force === true перестраивает его.
// При ошибке построения старый кэш не затирается.
function getHeapMap(force) {
    if (!force && heapMapCache !== null) {
        return heapMapCache;
    }

    var map = buildHeapMap();
    heapMapCache = map;
    applyHeapMapToMemoryMap();
    return map;
}

// Пересекается ли регион памяти [base, end) с какой-либо аллокацией из
// отсортированного heapMapCache.allocations.
function heapMapOverlapsRegion(heapMap, base, end) {
    ensureHeapMapSorted(heapMap);
    var allocations = heapMap.allocations;

    if (allocations.length === 0) {
        return false;
    }

    var low = 0;
    var high = allocations.length;

    while (low < high) {
        var mid = (low + high) >> 1;

        if (compareAddress(allocations[mid].address, base) < 0) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }

    // Первая аллокация, начинающаяся внутри региона.
    if (low < allocations.length &&
        compareAddress(allocations[low].address, end) < 0) {
        return true;
    }

    // Аллокация, начавшаяся до региона и заходящая в него.
    if (low > 0) {
        var previous = allocations[low - 1];
        var previousEnd = previous.address.add(previous.size);

        if (compareAddress(previousEnd, base) > 0) {
            return true;
        }
    }

    return false;
}

// Если кэш аллокаций уже есть, уточняет kind у unknown-регионов: они
// могут быть частью хипов, которые !address не распознал.
function applyHeapMapToRegions(regions) {
    if (heapMapCache === null) {
        return;
    }

    ensureHeapMapSorted(heapMapCache);

    for (var i = 0; i < regions.length; i++) {
        var region = regions[i];

        if (normalizeMemoryKind(region.kind) !== "unknown") {
            continue;
        }

        if (heapMapOverlapsRegion(heapMapCache, region.base, region.end)) {
            region.kind = "heap";
        }
    }
}

// Применяем к закэшированной карте памяти только к ещё не
// классифицированным unknown-регионам, не сканируя все регионы каждый раз.
function applyHeapMapToMemoryMap() {
    if (memoryMapCache === null || heapMapCache === null) {
        return;
    }

    var unknown = memoryMapCache.unknownRegions;

    if (unknown === undefined) {
        unknown = [];

        for (var i = 0; i < memoryMapCache.regions.length; i++) {
            if (normalizeMemoryKind(memoryMapCache.regions[i].kind) ===
                "unknown") {
                unknown.push(memoryMapCache.regions[i]);
            }
        }

        memoryMapCache.unknownRegions = unknown;
    }

    if (unknown.length === 0) {
        return;
    }

    ensureHeapMapSorted(heapMapCache);

    var remaining = [];

    for (var j = 0; j < unknown.length; j++) {
        var region = unknown[j];

        if (heapMapOverlapsRegion(heapMapCache, region.base, region.end)) {
            region.kind = "heap";
        } else {
            remaining.push(region);
        }
    }

    memoryMapCache.unknownRegions = remaining;
}

// Материализует конкретный слот LFH-сетки (lfhGrid) в обычную запись lfh:
// состояние слота дочитывается из памяти только при обращении по адресу.
function materializeLfhSlot(grid, index) {
    var address = grid.address.add(index * grid.step);
    var used;
    var unused;
    var busy;

    if (grid.style === "xp") {
        var words = null;

        try {
            words = host.memory.readMemoryValues(
                address, grid.is64 ? 4 : 2, 4);
        } catch (error) {
            return null;
        }

        if (!words || words.length < (grid.is64 ? 4 : 2)) {
            return null;
        }

        var tail = heapValue(grid.is64 ? words[3] : words[1]);
        var flags = (tail >>> 8) & 0xff;
        var unusedField = (tail >>> 16) & 0xff;
        busy = (flags & 1) !== 0;
        unused = 0;

        if (busy) {
            unused = unusedField;

            if (unused >= 0xff) {
                try {
                    var raw = host.memory.readMemoryValues(
                        address.add(grid.step - (grid.is64 ? 8 : 4)),
                        1, grid.is64 ? 8 : 4);

                    if (raw && raw.length) {
                        unused = heapValue(toInt64(raw[0])) & 0xff;
                    }
                } catch (error) {
                    // оставляем маркер
                }
            }

            used = grid.step - unused;
            if (used < 0) used = 0;
        } else {
            used = grid.step;
        }
    } else {
        var state = null;

        try {
            var values = host.memory.readMemoryValues(
                address.add(grid.is64 ? 15 : 7), 1, 1);

            if (values && values.length) {
                state = heapValue(values[0]) & 0xff;
            }
        } catch (error) {
            return null;
        }

        if (state === null) {
            return null;
        }

        unused = state & 0x3f;
        busy = unused !== 0;
        used = busy ? grid.step - unused : grid.step;
    }

    return {
        kind: "lfh",
        heap: grid.heap,
        parent: grid.parent,
        address: address,
        size: grid.step,
        used: used,
        unused: unused,
        busy: busy,
        index: index
    };
}

// Самый специфичный аллокационный блок, содержащий адрес: для lfhGrid
// материализуется слот, при вложенности internal-записи и lfh-слота
// выбирается блок меньшего размера.
function findHeapAllocation(map, address) {
    ensureHeapMapSorted(map);
    var allocations = map.allocations;
    var bestRecord = null;
    var bestGrid = null;
    var bestGridIndex = 0;
    var bestSize = Infinity;
    var bestPriority = -1;

    for (var i = 0; i < allocations.length; i++) {
        var item = allocations[i];

        if (compareAddress(item.address, address) > 0) {
            break;
        }

        if (item.size <= 0 ||
            compareAddress(address, item.address.add(item.size)) >= 0) {
            continue;
        }

        var candidateSize;
        var priority;
        var grid = null;
        var gridIndex = 0;

        if (item.kind === "lfhGrid") {
            var diff = addressDelta(address, item.address);
            if (diff < 0) continue;
            gridIndex = Math.floor(diff / item.step);
            if (gridIndex < 0 || gridIndex >= item.count) continue;
            candidateSize = item.step;
            priority = 2;
            grid = item;
        } else {
            candidateSize = item.size;
            priority = item.kind === "virtual" ? 1 : 0;
        }

        if (candidateSize < bestSize ||
            (candidateSize === bestSize && priority > bestPriority)) {
            bestSize = candidateSize;
            bestPriority = priority;
            bestGrid = grid;
            bestGridIndex = gridIndex;
            bestRecord = grid === null ? item : null;
        }
    }

    if (bestGrid !== null) {
        return materializeLfhSlot(bestGrid, bestGridIndex);
    }

    return bestRecord;
}

// Аллокация по адресу из кэша; если кэша нет — строит его лениво.
function heapAllocationAt(address) {
    return findHeapAllocation(getHeapMap(false), address);
}

// Детали записи entry в стиле heap.
function formatHeapEntryFields(record) {
    return "prev " + padField(5, record.prev) +
           " size " + padField(5, record.size) +
           " flags " + hexField(2, record.flags) +
           " used " + padField(5, record.used) +
           " (" + hexField(2, record.unused) + ")" +
           (record.busy ? " busy" : " free") +
           (record.lfhZone
               ? " lfhZone"
               : (record.internal ? " internal" : ""));
}

// Строка одной записи аллокации (без уровня heap).
function formatHeapRecord(record, digits) {
    if (record.kind === "lfh") {
        return "lfhEntry " + toHexAddress(record.address, digits) +
               ": index " + padField(3, record.index) +
               " size " + padField(5, record.size) +
               " used " + padField(5, record.used) +
               " (" + hexField(2, record.unused) + ")" +
               (record.busy ? " busy" : " free");
    }

    if (record.kind === "virtual") {
        return "virtualBlock " +
               toHexAddress(record.address, digits) +
               ": reserve 0x" + record.reserve.toString(16) +
               " commit 0x" + record.commit.toString(16);
    }

    return "entry " + toHexAddress(record.address, digits) +
           ": " + formatHeapEntryFields(record);
}

// Цепочка аллокации от частного к общему (без региона памяти):
// lfhEntry -> parent (для LFH) -> сама запись. Регион/куча печатаются
// вызывающим последней строкой.
function formatHeapAllocationLines(record, map, digits) {
    var lines = [formatHeapRecord(record, digits)];

    if (record.kind === "lfh" && record.parent !== undefined) {
        var parent = findHeapAllocation(map, record.parent);

        if (parent !== null && parent !== record && parent.kind === "entry") {
            lines.push("parent " + toHexAddress(parent.address, digits) +
                       ": " + formatHeapEntryFields(parent));
        } else {
            lines.push("parent " + toHexAddress(record.parent, digits) +
                       ": -");
        }
    }

    return lines;
}

// ---------------------------------------------------------------------------
// Поиск по памяти: команда s.
//
// -r принимает диапазон в родной семантике WinDbg s: "A B" (B включительно)
// или "A L?N". Для -w/-d/-q N в L?N считается в элементах ширины поиска, а
// не в байтах — так же, как у native s (проверено на 00007ff6`ce070000:
// s -w base L?2 находит слово по base+2). Без -r ищем по всей пользовательской
// памяти: регионы берутся один раз из !address, чтобы не перебирать
// гигабайты MEM_FREE/MEM_RESERVE. Для небольших явных диапазонов !address не
// вызывается: чтение идёт напрямую, а нечитаемые куски молча пропускаются.
//
// Адреса кандидатов выровнены относительно начала диапазона с шагом ширины
// поиска (native s ищет так же: при старте с нечётного адреса слово ищется от
// него, а не от абсолютной границы). В режиме A B последний кандидат может
// начинаться до B, даже если его элемент выходит за B — это тоже поведение
// native s.
// ---------------------------------------------------------------------------

var SEARCH_DIRECT_LIMIT = 0x10000;  // явный диапазон до 64 КБ читаем напрямую
var SEARCH_CHUNK_BYTES = 0x10000;   // размер одного чтения при поиске
var SEARCH_LEAF_BYTES = 0x100;      // минимальный блок при дроблении ошибки чтения

// Разбирает -r: "A B" (B включительно) или "A L?N".
// Ширина поиска нужна только для L?N, поэтому длина разрешается в runS.
function parseRange(first, second) {
    if (second === undefined) {
        throw new Error("missing range end");
    }

    var start = parseRangeAddress(first);
    var token = String(second).trim();
    var countText = null;

    if (/^[lL]\?/.test(token)) {
        countText = token.substring(2);
    } else if (/^[lL][0-9a-fA-F]+$/.test(token)) {
        countText = token.substring(1);
    }

    if (countText !== null) {
        var count;

        try {
            count = parseInteger(countText, "range length");
        } catch (error) {
            throw new Error("invalid range length: " + token);
        }

        if (count < 0) {
            throw new Error("invalid range length: " + token);
        }
        return { start: start, count: count };
    }

    var end = parseRangeAddress(token);
    if (compareAddress(end, start) < 0) {
        throw new Error("invalid range: end is before start");
    }

    return { start: start, end: end };
}

// Адрес границы диапазона: hex/0n как в остальных командах, а если не
// разобралось — выражение WinDbg (символ, @$peb, ntdll+1000 и т.п.).
function parseRangeAddress(text) {
    var raw = String(text).trim();
    var plain = raw.replace(/`/g, "");

    try {
        return parseAddress(plain);
    } catch (error) {
        try {
            return evaluateAddress(raw);
        } catch (error2) {
            throw new Error("invalid address: " + text);
        }
    }
}

// Разбирает одно значение поиска в hex-байты little-endian.
// Возвращает { low, high } — беззнаковые 32-битные половины; для -w/-d
// старшая половина нулевая. Поддерживаются 0x, 0n (десятичное), обратные
// кавычки-разделители и один знак +.
function parseSearchValue(text, width) {
    var raw = String(text).trim().replace(/`/g, "");
    var original = text;

    if (raw.charAt(0) === "+") {
        raw = raw.substring(1);
    }

    if (raw === "" || raw.charAt(0) === "-") {
        throw new Error("invalid value: " + original);
    }

    var radix = 16;
    var prefix = raw.substring(0, 2).toLowerCase();

    if (prefix === "0x") {
        raw = raw.substring(2);
    } else if (prefix === "0n") {
        radix = 10;
        raw = raw.substring(2);
    }

    if (radix === 10 && !/^[0-9]+$/.test(raw)) {
        throw new Error("invalid value: " + original);
    }

    if (radix === 16 && !/^[0-9a-f]+$/i.test(raw)) {
        throw new Error("invalid value: " + original);
    }

    var bytes = [0, 0, 0, 0, 0, 0, 0, 0];

    if (radix === 10) {
        // Десятичное число в байты: умножение на 10 с переносом. Так
        // обходимся без BigInt (в Chakra его нет) и без потери точности.
        for (var d = 0; d < raw.length; d++) {
            var carry = raw.charCodeAt(d) - 48;

            for (var bi = 0; bi < width; bi++) {
                var cur = bytes[bi] * 10 + carry;
                bytes[bi] = cur & 0xff;
                carry = Math.floor(cur / 256);
            }

            if (carry > 0) {
                throw new Error("value does not fit: " + original);
            }
        }
    } else {
        var trimmed = raw.replace(/^0+/, "");

        if (trimmed.length > width * 2) {
            throw new Error("value does not fit: " + original);
        }

        var index = 0;
        for (var pos = trimmed.length - 1; pos >= 0; pos -= 2, index++) {
            var pair = pos - 1 >= 0
                ? trimmed.substring(pos - 1, pos + 1)
                : trimmed.substring(pos, pos + 1);
            bytes[index] = parseInt(pair, 16);
        }
    }

    var low = bytes[0] + bytes[1] * 0x100 +
              bytes[2] * 0x10000 + bytes[3] * 0x1000000;
    var high = bytes[4] + bytes[5] * 0x100 +
               bytes[6] * 0x10000 + bytes[7] * 0x1000000;

    return { low: low >>> 0, high: high >>> 0 };
}

// Разница адресов later - earlier как Number. Для пользовательских адресов
// (до 2^47) разница точна; нужна только для длин диапазонов и смещений.
function addressDelta(later, earlier) {
    var high = later.getHighPart() - earlier.getHighPart();
    var low = (later.getLowPart() >>> 0) - (earlier.getLowPart() >>> 0);

    return high * 0x100000000 + low;
}

// ---------------------------------------------------------------------------
// Интеграция с расширением dumpinfo.dll.
//
// Расширение — основной источник карты памяти, модулей, PEB/TEB/потоков.
// Если команда !dumpinfo недоступна, скрипт пытается загрузить dumpinfo.dll
// относительно самого скрипта (..\ext\<arch>\dumpinfo.dll). Архитектура
// дебагера определяется перебором кандидатов: сначала архитектура цели из
// host.currentSession.Attributes.Machine, затем остальные (x64-отладчик может
// открывать x86-дамп, поэтому одной архитектуры цели недостаточно). Если
// загрузить/вызвать расширение не удалось, все потребители откатываются на
// прежние механизмы (!address, lm, чтение памяти).
// ---------------------------------------------------------------------------

var dumpInfoCache = {
    availability: null,     // null — ещё не проверяли, true/false — результат
    loadAttempted: false,
    loadedPath: null,
    env: null,
    cap: null,
    proc: null,
    peb: null,
    heaps: null,
    param: null,
    threads: null,
    ctxs: null,
    modules: null
};

function dumpInfoDecodeString(hex) {
    if (hex === undefined || hex === null || hex === "-") {
        return null;
    }

    var out = "";

    for (var i = 0; i + 3 < hex.length; i += 4) {
        out += String.fromCharCode(parseInt(hex.substr(i, 4), 16));
    }

    return out;
}

function dumpInfoHexNumber(text) {
    if (text === undefined || text === null || text === "-" ||
        !/^[0-9a-f]+$/i.test(text)) {
        return null;
    }

    return parseInt(text, 16);
}

function dumpInfoHexAddress(text) {
    if (text === undefined || text === null || text === "-" ||
        !/^[0-9a-f]+$/i.test(text)) {
        return null;
    }

    try {
        return host.parseInt64(text, 16);
    } catch (error) {
        return null;
    }
}

function dumpInfoTargetArchName() {
    try {
        var m = host.currentSession &&
                host.currentSession.Attributes &&
                host.currentSession.Attributes.Machine;

        if (m) {
            var name = String(m.FullName || m.AbbrevName || "").toLowerCase();

            if (name.indexOf("arm64") >= 0 || name.indexOf("aarch64") >= 0) {
                return "arm64";
            }

            if (name === "x64" || name.indexOf("amd64") >= 0 ||
                name.indexOf("x86_64") >= 0) {
                return "x64";
            }

            if (name === "x86" || name.indexOf("i386") >= 0 ||
                name.indexOf("i686") >= 0) {
                return "x86";
            }

            if (m.PointerSize === 8) {
                return "x64";
            }

            if (m.PointerSize === 4) {
                return "x86";
            }
        }
    } catch (error) {
        // ниже — значение по умолчанию
    }

    return "x64";
}

function dumpInfoParentDir(path) {
    var text = String(path || "");
    var pos = Math.max(text.lastIndexOf("\\"), text.lastIndexOf("/"));
    return pos > 0 ? text.substring(0, pos) : "";
}

function findCurrentScriptPath() {
    try {
        var output = host.namespace.Debugger.Utility.Control
            .ExecuteCommand(".scriptlist");
        var fallback = null;

        for (var line of output) {
            var match = /JavaScript script from ['"]([^'"]+)['"]/i
                .exec(String(line));

            if (!match) {
                continue;
            }

            if (/[\\\/]walk\.js$/i.test(match[1])) {
                return match[1];
            }

            if (fallback === null) {
                fallback = match[1];
            }
        }

        return fallback;
    } catch (error) {
        return null;
    }
}

function parseDumpInfoCommand(sections) {
    var output;

    try {
        output = host.namespace.Debugger.Utility.Control
            .ExecuteCommand("!dumpinfo " + sections);
    } catch (error) {
        return null;
    }

    var bundle = {
        env: null,
        cap: null,
        proc: null,
        peb: null,
        heaps: null,
        param: null,
        threads: null,
        ctxs: null,
        modules: null,
        mapMeta: null,
        regions: null,
        saved: null
    };
    var headerSeen = false;
    var endSeen = false;
    var errorSeen = false;

    for (var line of output) {
        var text = String(line).replace(/\r$/, "");

        if (!text || text.charAt(0) !== "#") {
            continue;
        }

        var p = text.split("\t");
        var tag = p[0];
        var f = function (i) {
            return i < p.length ? p[i] : "";
        };

        if (tag === "#DUMPINFO") {
            if (f(1) === "1") {
                headerSeen = true;
            }
        } else if (tag === "#ERROR") {
            errorSeen = true;
        } else if (tag === "#END") {
            endSeen = true;
        } else if (tag === "#CAP") {
            bundle.cap = {
                streamMask: f(1),
                meminfo: f(2) === "1",
                mem64: f(3) === "1",
                memlist: f(4) === "1",
                threads: f(5) === "1",
                modules: f(8) === "1",
                fileRva: f(17) === "1",
                pebOk: f(18) === "1",
                system: f(19) === "1"
            };
        } else if (tag === "#ENV") {
            bundle.env = {
                debuggeeClass: dumpInfoHexNumber(f(1)),
                processorMachine: dumpInfoHexNumber(f(3)),
                ptrSize: dumpInfoHexNumber(f(4)),
                pageSize: dumpInfoHexNumber(f(5)),
                isUserMode: f(6) === "1",
                is64: f(7) === "1",
                osMajor: dumpInfoHexNumber(f(8)),
                osMinor: dumpInfoHexNumber(f(9)),
                osBuild: dumpInfoHexNumber(f(10))
            };
        } else if (tag === "#PROC") {
            bundle.proc = {
                pid: f(1) === "-" ? null : f(1).toLowerCase(),
                peb: dumpInfoHexAddress(f(2)),
                handle: dumpInfoHexAddress(f(3)),
                exeName: dumpInfoDecodeString(f(4))
            };
        } else if (tag === "#PEB") {
            bundle.peb = {
                peb: dumpInfoHexAddress(f(1)),
                imageBase: dumpInfoHexAddress(f(2)),
                ldr: dumpInfoHexAddress(f(3)),
                processParameters: dumpInfoHexAddress(f(4)),
                processHeap: dumpInfoHexAddress(f(5)),
                apiSetMap: dumpInfoHexAddress(f(6)),
                beingDebugged: f(7) === "-" ? null : (f(7) === "1"),
                ntGlobalFlag: dumpInfoHexNumber(f(8)),
                osMajor: dumpInfoHexNumber(f(9)),
                osMinor: dumpInfoHexNumber(f(10)),
                osBuild: dumpInfoHexNumber(f(11)),
                numberOfHeaps: dumpInfoHexNumber(f(12)),
                processHeaps: dumpInfoHexAddress(f(13))
            };
        } else if (tag === "#HEAP") {
            if (bundle.heaps === null) {
                bundle.heaps = [];
            }

            bundle.heaps.push({
                index: dumpInfoHexNumber(f(1)),
                handle: dumpInfoHexAddress(f(2)),
                isDefault: f(3) === "1"
            });
        } else if (tag === "#PARAM") {
            bundle.param = {
                imagePath: dumpInfoDecodeString(f(7)),
                commandLine: dumpInfoDecodeString(f(8)),
                currentDir: dumpInfoDecodeString(f(9)),
                envCount: dumpInfoHexNumber(f(14))
            };
        } else if (tag === "#THREAD") {
            if (bundle.threads === null) {
                bundle.threads = [];
            }

            bundle.threads.push({
                tid: f(1) === "-" ? null : f(1).toLowerCase(),
                dbgId: f(2) === "-" ? null : f(2).toLowerCase(),
                teb: dumpInfoHexAddress(f(6)),
                peb: dumpInfoHexAddress(f(7)),
                clientPid: f(8) === "-" ? null : f(8).toLowerCase(),
                clientTid: f(9) === "-" ? null : f(9).toLowerCase(),
                stackStart: dumpInfoHexAddress(f(10)),
                stackSize: dumpInfoHexNumber(f(11)),
                stackBase: dumpInfoHexAddress(f(12)),
                stackLimit: dumpInfoHexAddress(f(13)),
                deallocStack: dumpInfoHexAddress(f(14)),
                lastError: dumpInfoHexNumber(f(15)),
                tls: dumpInfoHexAddress(f(16))
            });
        } else if (tag === "#CTX") {
            if (bundle.ctxs === null) {
                bundle.ctxs = [];
            }

            bundle.ctxs.push({
                tid: f(1) === "-" ? null : f(1).toLowerCase(),
                arch: f(2),
                size: f(3),
                ip: f(4),
                sp: f(5),
                bp: f(6),
                flags: f(7)
            });
        } else if (tag === "#MOD") {
            if (bundle.modules === null) {
                bundle.modules = [];
            }

            bundle.modules.push({
                base: dumpInfoHexAddress(f(1)),
                end: dumpInfoHexAddress(f(2)),
                size: dumpInfoHexNumber(f(3)),
                timestamp: dumpInfoHexNumber(f(4)),
                checksum: dumpInfoHexNumber(f(5)),
                imagePath: dumpInfoDecodeString(f(6)),
                moduleName: dumpInfoDecodeString(f(7)),
                source: f(8),
                symbolFile: dumpInfoDecodeString(f(9)),
                fileVersion: dumpInfoDecodeString(f(10)),
                productVersion: dumpInfoDecodeString(f(11)),
                fileFlags: dumpInfoHexNumber(f(12)),
                fileOs: dumpInfoHexNumber(f(13)),
                fileType: dumpInfoHexNumber(f(14)),
                fileSubtype: dumpInfoHexNumber(f(15)),
                entry: dumpInfoHexAddress(f(16)),
                peMachine: dumpInfoHexNumber(f(17)),
                peSubsystem: dumpInfoHexNumber(f(18)),
                pdbSig: f(19) === "-" ? null : f(19),
                pdbGuid: f(20) === "-" ? null : f(20),
                pdbAge: dumpInfoHexNumber(f(21)),
                pdbTimestamp: dumpInfoHexNumber(f(22)),
                pdbPath: dumpInfoDecodeString(f(23)),
                sections: []
            });
        } else if (tag === "#MODSEC") {
            if (bundle.modules !== null) {
                var secBase = dumpInfoHexAddress(f(1));
                var secModule = null;

                for (var sm = bundle.modules.length - 1; sm >= 0; sm--) {
                    if (bundle.modules[sm].base !== null &&
                        secBase !== null &&
                        compareAddress(bundle.modules[sm].base, secBase) === 0) {
                        secModule = bundle.modules[sm];
                        break;
                    }
                }

                if (secModule !== null) {
                    secModule.sections.push({
                        index: dumpInfoHexNumber(f(2)),
                        name: dumpInfoDecodeString(f(3)),
                        start: dumpInfoHexAddress(f(4)),
                        end: dumpInfoHexAddress(f(5)),
                        vsize: dumpInfoHexNumber(f(6)),
                        vaddr: dumpInfoHexNumber(f(7)),
                        rawSize: dumpInfoHexNumber(f(8)),
                        rawPtr: dumpInfoHexNumber(f(9)),
                        characteristics: dumpInfoHexNumber(f(10))
                    });
                }
            }
        } else if (tag === "#MAPMETA") {
            bundle.mapMeta = {
                mode: f(1),
                regionsSource: f(2),
                savedSource: f(3),
                regionCount: dumpInfoHexNumber(f(4)),
                savedCount: dumpInfoHexNumber(f(5)),
                metaFlags: dumpInfoHexNumber(f(9))
            };
        } else if (tag === "#REGION") {
            if (bundle.regions === null) {
                bundle.regions = [];
            }

            bundle.regions.push({
                base: dumpInfoHexAddress(f(1)),
                end: dumpInfoHexAddress(f(2)),
                size: dumpInfoHexNumber(f(3)),
                state: dumpInfoHexNumber(f(4)),
                protect: dumpInfoHexNumber(f(5)),
                type: dumpInfoHexNumber(f(6)),
                allocBase: dumpInfoHexAddress(f(7)),
                allocProtect: dumpInfoHexNumber(f(8)),
                flags: dumpInfoHexNumber(f(9))
            });
        } else if (tag === "#SAVED") {
            if (bundle.saved === null) {
                bundle.saved = [];
            }

            bundle.saved.push({
                start: dumpInfoHexAddress(f(1)),
                end: dumpInfoHexAddress(f(2)),
                size: dumpInfoHexNumber(f(3))
            });
        }
    }

    return (headerSeen && endSeen && !errorSeen) ? bundle : null;
}

function mergeDumpInfoCache(bundle) {
    if (bundle.env !== null) {
        dumpInfoCache.env = bundle.env;
    }

    if (bundle.cap !== null) {
        dumpInfoCache.cap = bundle.cap;
    }

    if (bundle.proc !== null) {
        dumpInfoCache.proc = bundle.proc;
    }

    if (bundle.peb !== null) {
        dumpInfoCache.peb = bundle.peb;
    }

    if (bundle.heaps !== null) {
        dumpInfoCache.heaps = bundle.heaps;
    }

    if (bundle.param !== null) {
        dumpInfoCache.param = bundle.param;
    }

    if (bundle.threads !== null) {
        dumpInfoCache.threads = bundle.threads;
    }

    if (bundle.ctxs !== null) {
        dumpInfoCache.ctxs = bundle.ctxs;
    }

    if (bundle.modules !== null) {
        dumpInfoCache.modules = bundle.modules;
    }
}

function tryLoadDumpInfo() {
    if (dumpInfoCache.loadAttempted) {
        return false;
    }

    dumpInfoCache.loadAttempted = true;

    var scriptPath = findCurrentScriptPath();

    if (!scriptPath) {
        return false;
    }

    var scriptDir = dumpInfoParentDir(scriptPath);
    var rootDir = dumpInfoParentDir(scriptDir);

    if (!rootDir) {
        return false;
    }

    var hint = dumpInfoTargetArchName();
    var arches = [];

    function addArch(name) {
        for (var i = 0; i < arches.length; i++) {
            if (arches[i] === name) {
                return;
            }
        }

        arches.push(name);
    }

    addArch(hint);
    addArch("x64");
    addArch("x86");
    addArch("arm64");

    for (var a = 0; a < arches.length; a++) {
        // В кавычках WinDbg трактует '\' как escape-символ, поэтому в
        // команду .load путь передаётся с прямыми слешами.
        var dll = (rootDir + "\\ext\\" + arches[a] + "\\dumpinfo.dll")
            .replace(/\\/g, "/");

        try {
            var output = host.namespace.Debugger.Utility.Control
                .ExecuteCommand('.load "' + dll + '"');

            for (var line of output) {
                // .load может вернуть сообщение об ошибке загрузки — его
                // проверяет следующий вызов !dumpinfo info.
            }
        } catch (error) {
            // пробуем следующую архитектуру
        }

        if (parseDumpInfoCommand("info") !== null) {
            dumpInfoCache.loadedPath = dll;
            return true;
        }
    }

    return false;
}

function queryDumpInfo(sections) {
    if (dumpInfoCache.availability === false &&
        dumpInfoCache.loadAttempted) {
        return null;
    }

    var bundle = parseDumpInfoCommand(sections);

    if (bundle === null && !dumpInfoCache.loadAttempted) {
        if (tryLoadDumpInfo()) {
            bundle = parseDumpInfoCommand(sections);
        } else {
            dumpInfoCache.availability = false;
        }
    }

    if (bundle === null) {
        dumpInfoCache.availability = false;
        return null;
    }

    dumpInfoCache.availability = true;
    mergeDumpInfoCache(bundle);
    return bundle;
}

function dumpInfoStateName(value) {
    if (value === null || value === undefined) {
        return "-";
    }

    if (value === 0x1000) {
        return "MEM_COMMIT";
    }

    if (value === 0x2000) {
        return "MEM_RESERVE";
    }

    if (value === 0x10000) {
        return "MEM_FREE";
    }

    return "-";
}

function dumpInfoTypeName(value) {
    if (value === null || value === undefined) {
        return "";
    }

    if (value === 0x20000) {
        return "MEM_PRIVATE";
    }

    if (value === 0x40000) {
        return "MEM_MAPPED";
    }

    if (value === 0x1000000) {
        return "MEM_IMAGE";
    }

    return "";
}

function dumpInfoProtectName(value) {
    if (value === null || value === undefined) {
        return "";
    }

    var base = value & 0xff;
    var names = [];

    if (base === 0x01) {
        names.push("PAGE_NOACCESS");
    } else if (base === 0x02) {
        names.push("PAGE_READONLY");
    } else if (base === 0x04) {
        names.push("PAGE_READWRITE");
    } else if (base === 0x08) {
        names.push("PAGE_WRITECOPY");
    } else if (base === 0x10) {
        names.push("PAGE_EXECUTE");
    } else if (base === 0x20) {
        names.push("PAGE_EXECUTE_READ");
    } else if (base === 0x40) {
        names.push("PAGE_EXECUTE_READWRITE");
    } else if (base === 0x80) {
        names.push("PAGE_EXECUTE_WRITECOPY");
    }

    if (value & 0x100) {
        names.push("PAGE_GUARD");
    }

    if (value & 0x200) {
        names.push("PAGE_NOCACHE");
    }

    if (value & 0x400) {
        names.push("PAGE_WRITECOMBINE");
    }

    return names.join(" | ");
}

function dumpInfoDefaultRegionKind(region) {
    if (region.state === "MEM_FREE") {
        return "free";
    }

    return "unknown";
}

function dumpInfoSplitRegions(regions, anchors) {
    var out = [];

    for (var r = 0; r < regions.length; r++) {
        var region = regions[r];
        var overlapping = [];

        for (var a = 0; a < anchors.length; a++) {
            var anchor = anchors[a];

            if (compareAddress(anchor.end, region.base) <= 0 ||
                compareAddress(anchor.start, region.end) >= 0) {
                continue;
            }

            overlapping.push(anchor);
        }

        if (overlapping.length === 0) {
            region.kind = dumpInfoDefaultRegionKind(region);
            region.detail = "";
            out.push(region);
            continue;
        }

        var points = [region.base, region.end];

        for (var o = 0; o < overlapping.length; o++) {
            var an = overlapping[o];

            if (compareAddress(an.start, region.base) > 0 &&
                compareAddress(an.start, region.end) < 0) {
                points.push(an.start);
            }

            if (compareAddress(an.end, region.base) > 0 &&
                compareAddress(an.end, region.end) < 0) {
                points.push(an.end);
            }
        }

        points.sort(function (left, right) {
            return compareAddress(left, right);
        });

        var unique = [];

        for (var pi = 0; pi < points.length; pi++) {
            if (unique.length === 0 ||
                compareAddress(unique[unique.length - 1], points[pi]) !== 0) {
                unique.push(points[pi]);
            }
        }

        for (var ui = 0; ui + 1 < unique.length; ui++) {
            var begin = unique[ui];
            var finish = unique[ui + 1];

            if (compareAddress(finish, begin) <= 0) {
                continue;
            }

            var best = null;

            for (var ai = 0; ai < overlapping.length; ai++) {
                var candidate = overlapping[ai];

                if (compareAddress(candidate.start, begin) <= 0 &&
                    compareAddress(candidate.end, finish) >= 0) {
                    if (best === null ||
                        candidate.priority > best.priority) {
                        best = candidate;
                    }
                }
            }

            var piece = {
                base: begin,
                end: finish,
                size: addressDelta(finish, begin),
                type: region.type,
                state: region.state,
                protect: region.protect,
                kind: best !== null
                    ? best.kind
                    : dumpInfoDefaultRegionKind(region),
                detail: best !== null ? best.detail : "",
                readable: region.readable,
                allocBase: region.allocBase,
                allocProtect: region.allocProtect,
                flags: region.flags
            };

            out.push(piece);
        }
    }

    return out;
}

// Строит карту памяти по !dumpinfo map (+ якоря modules/threads/process для
// kind/detail). Возвращает null, если dumpinfo недоступен или не дал
// регионов — тогда вызывающий использует старый путь через !address.
function buildMemoryMapFromDumpInfo() {
    var bundle = queryDumpInfo("map,modules,threads,process,info");

    if (bundle === null || bundle.regions === null ||
        bundle.regions.length === 0) {
        return null;
    }

    var env = bundle.env || dumpInfoCache.env || {};
    var pageSize = env.pageSize || 0x1000;
    var pointerSize = env.ptrSize || getPointerSize();
    var proc = bundle.proc || dumpInfoCache.proc || {};
    var pebRec = bundle.peb || dumpInfoCache.peb || null;
    var threads = bundle.threads || dumpInfoCache.threads || [];
    var modules = bundle.modules || dumpInfoCache.modules || [];
    var heaps = bundle.heaps || dumpInfoCache.heaps || [];

    var regions = [];

    for (var i = 0; i < bundle.regions.length; i++) {
        var rr = bundle.regions[i];

        if (rr.base === null || rr.end === null ||
            compareAddress(rr.end, rr.base) <= 0) {
            continue;
        }

        var state = dumpInfoStateName(rr.state);
        var type = dumpInfoTypeName(rr.type);
        var protect = dumpInfoProtectName(rr.protect);
        var flags = rr.flags === null ? 0 : rr.flags;

        regions.push({
            base: rr.base,
            end: rr.end,
            size: addressDelta(rr.end, rr.base),
            type: type,
            state: state,
            protect: protect,
            kind: "",
            detail: "",
            readable: (flags & 4) !== 0,
            allocBase: rr.allocBase,
            allocProtect: rr.allocProtect,
            flags: flags
        });
    }

    if (regions.length === 0) {
        return null;
    }

    regions.sort(function (left, right) {
        return compareAddress(left.base, right.base);
    });

    var anchors = [];

    function addAnchor(start, end, priority, kind, detail) {
        if (start === null || end === null ||
            compareAddress(end, start) <= 0) {
            return;
        }

        anchors.push({
            start: start,
            end: end,
            priority: priority,
            kind: kind,
            detail: detail
        });
    }

    // Модули -> image.
    for (var mi = 0; mi < modules.length; mi++) {
        var mod = modules[mi];

        if (mod.base === null || mod.end === null) {
            continue;
        }

        var modName = mod.moduleName;

        if (!modName && mod.imagePath) {
            modName = mod.imagePath.split(/[\\\/]/).pop();
        }

        var modPath = mod.imagePath || "";
        addAnchor(mod.base, mod.end, 60, "image",
                  "[" + (modName || "?") + "; \"" + modPath + "\"]");
    }

    // PEB.
    if (pebRec !== null && pebRec.peb !== null) {
        var pidText = proc.pid ||
            (threads.length > 0 && threads[0].clientPid) || "0";
        addAnchor(pebRec.peb, pebRec.peb.add(pageSize), 100, "peb",
                  "[" + pidText + "]");
    }

    // TEB и стеки потоков.
    var tebSize = pointerSize === 8 ? 0x2000 : 0x1000;

    for (var ti = 0; ti < threads.length; ti++) {
        var th = threads[ti];

        if (th.teb === null && th.stackBase === null) {
            continue;
        }

        var tidText = th.clientTid || th.tid || "0";
        var tpidText = th.clientPid || proc.pid || "0";
        var indexText = th.dbgId !== null
            ? String(parseInt(th.dbgId, 16))
            : String(ti);
        var thDetail = "[~" + indexText + "; " +
                       tpidText.toLowerCase() + "." +
                       tidText.toLowerCase() + "]";

        if (th.teb !== null) {
            addAnchor(th.teb, th.teb.add(tebSize), 90, "teb", thDetail);
        }

        var stackLow = th.deallocStack || th.stackLimit;

        if (stackLow !== null && th.stackBase !== null &&
            compareAddress(th.stackBase, stackLow) > 0) {
            addAnchor(stackLow, th.stackBase, 80, "stack", thDetail);
        }
    }

    // User Shared Data.
    var usdAddr = host.parseInt64("7ffe0000", 16);
    addAnchor(usdAddr, usdAddr.add(0x1000), 70, "other",
              "[User Shared Data]");

    // API Set Map: помечаем от apiSetMap до конца региона, как !address.
    if (pebRec !== null && pebRec.apiSetMap !== null) {
        for (var ri = 0; ri < regions.length; ri++) {
            var apiRegion = regions[ri];

            if (compareAddress(pebRec.apiSetMap, apiRegion.base) >= 0 &&
                compareAddress(pebRec.apiSetMap, apiRegion.end) < 0) {
                addAnchor(pebRec.apiSetMap, apiRegion.end, 70, "other",
                          "[API Set Map]");
                break;
            }
        }
    }

    // Кучи из PEB.ProcessHeaps: регион с handle кучи считаем heap.
    var heapList = heaps;

    if ((!heapList || heapList.length === 0) &&
        pebRec !== null && pebRec.processHeap !== null) {
        heapList = [{ index: 0, handle: pebRec.processHeap }];
    }

    if (heapList) {
        for (var hi = 0; hi < heapList.length; hi++) {
            var heap = heapList[hi];

            if (!heap || heap.handle === null) {
                continue;
            }

            for (var hr = 0; hr < regions.length; hr++) {
                var hRegion = regions[hr];

                if (compareAddress(heap.handle, hRegion.base) < 0 ||
                    compareAddress(heap.handle, hRegion.end) >= 0) {
                    continue;
                }

                var heapIndex = heap.index !== null ? heap.index : hi;
                var handleText = toHexAddress(heap.handle,
                                              pointerSize * 2);
                addAnchor(hRegion.base, hRegion.end, 50, "heap",
                          "[ID: " + heapIndex + "; Handle: " + handleText +
                          "; Type: Segment]");
                break;
            }
        }
    }

    var classified = dumpInfoSplitRegions(regions, anchors);
    classified.sort(function (left, right) {
        return compareAddress(left.base, right.base);
    });

    var addressWidth = 1;
    var sizeWidth = 1;
    var readable = [];

    for (var c = 0; c < classified.length; c++) {
        var item = classified[c];
        var baseLen = item.base.toString(16).length;
        var endLen = item.end.toString(16).length;
        var sizeLen = item.size.toString(16).length;

        if (baseLen > addressWidth) {
            addressWidth = baseLen;
        }

        if (endLen > addressWidth) {
            addressWidth = endLen;
        }

        if (sizeLen > sizeWidth) {
            sizeWidth = sizeLen;
        }

        if (!item.readable) {
            continue;
        }

        if (readable.length > 0 &&
            compareAddress(readable[readable.length - 1].end,
                           item.base) === 0) {
            readable[readable.length - 1].end = item.end;
        } else {
            readable.push({ start: item.base, end: item.end });
        }
    }

    applyHeapMapToRegions(classified);

    var savedRanges = [];

    if (bundle.saved !== null) {
        for (var sr = 0; sr < bundle.saved.length; sr++) {
            if (bundle.saved[sr].start !== null &&
                bundle.saved[sr].end !== null) {
                savedRanges.push({
                    start: bundle.saved[sr].start,
                    end: bundle.saved[sr].end
                });
            }
        }
    }

    return {
        regions: classified,
        readable: readable,
        addressWidth: addressWidth,
        sizeWidth: sizeWidth,
        savedRanges: savedRanges,
        mapMode: bundle.mapMeta !== null ? bundle.mapMeta.mode : null,
        metaFlags: bundle.mapMeta !== null
            ? bundle.mapMeta.metaFlags : null
    };
}

// Модули из dumpinfo в формате listDebuggerModules; null — если dumpinfo
// недоступен или список пуст (тогда используется lm).
function listDumpInfoModules() {
    var modules = dumpInfoCache.modules;

    if (modules === null) {
        var bundle = queryDumpInfo("modules");
        modules = bundle !== null ? bundle.modules : null;
    }

    if (!modules || modules.length === 0) {
        return null;
    }

    var result = [];

    for (var i = 0; i < modules.length; i++) {
        var mod = modules[i];

        if (mod.base === null || mod.end === null) {
            continue;
        }

        var name = mod.moduleName;

        if (!name && mod.imagePath) {
            name = mod.imagePath.split(/[\\\/]/).pop();
        }

        result.push({
            base: mod.base,
            end: mod.end,
            name: name || "?"
        });
    }

    return result.length > 0 ? result : null;
}

function findDumpInfoThreadByTeb(address) {
    var threads = dumpInfoCache.threads;

    if (!threads) {
        return null;
    }

    for (var i = 0; i < threads.length; i++) {
        if (threads[i].teb !== null &&
            compareAddress(threads[i].teb, address) === 0) {
            return threads[i];
        }
    }

    return null;
}

function findDumpInfoThreadByTid(tid) {
    var threads = dumpInfoCache.threads;

    if (!threads || !tid) {
        return null;
    }

    var wanted = String(tid).toLowerCase();

    for (var i = 0; i < threads.length; i++) {
        var t = threads[i];

        if ((t.clientTid && t.clientTid.toLowerCase() === wanted) ||
            (t.tid && t.tid.toLowerCase() === wanted)) {
            return t;
        }
    }

    return null;
}

function findDumpInfoCtxByTid(tid) {
    var ctxs = dumpInfoCache.ctxs;

    if (!ctxs || !tid) {
        return null;
    }

    var wanted = String(tid).toLowerCase();

    for (var i = 0; i < ctxs.length; i++) {
        if (ctxs[i].tid && ctxs[i].tid.toLowerCase() === wanted) {
            return ctxs[i];
        }
    }

    return null;
}

// ---------------------------------------------------------------------------
// Команда dumpinfo: человекочитаемый вывод данных расширения dumpinfo.dll.
// Секции и флаги те же, что у !dumpinfo; -v включает подробный многострочный
// вывод. Без -v каждая запись печатается одной строкой, повторяющиеся записи
// выравниваются по колонкам.
// ---------------------------------------------------------------------------

function executeDumpInfoRaw(sections) {
    var output;

    try {
        output = host.namespace.Debugger.Utility.Control
            .ExecuteCommand("!dumpinfo " + sections);
    } catch (error) {
        return null;
    }

    var records = [];
    var headerSeen = false;
    var endSeen = false;
    var errorSeen = false;

    for (var line of output) {
        var text = String(line).replace(/\r$/, "");

        if (!text || text.charAt(0) !== "#") {
            continue;
        }

        var parts = text.split("\t");
        var tag = parts[0].substring(1);

        if (tag === "DUMPINFO") {
            if (parts[1] === "1") {
                headerSeen = true;
            }
        } else if (tag === "END") {
            endSeen = true;
        } else if (tag === "ERROR") {
            errorSeen = true;
        } else {
            records.push({ tag: tag, fields: parts.slice(1) });
        }
    }

    return (headerSeen && endSeen && !errorSeen) ? records : null;
}

function queryDumpInfoRaw(sections) {
    if (dumpInfoCache.availability === false &&
        dumpInfoCache.loadAttempted) {
        return null;
    }

    var records = executeDumpInfoRaw(sections);

    if (records === null && !dumpInfoCache.loadAttempted) {
        if (tryLoadDumpInfo()) {
            records = executeDumpInfoRaw(sections);
        } else {
            dumpInfoCache.availability = false;
        }
    }

    if (records === null) {
        dumpInfoCache.availability = false;
        return null;
    }

    dumpInfoCache.availability = true;
    return records;
}

function diSchema(spec) {
    var tokens = String(spec).trim().split(/\s+/);
    var out = [];

    for (var i = 0; i < tokens.length; i++) {
        var parts = tokens[i].split(":");
        out.push({
            name: parts[0],
            type: parts.length > 1 ? parts[1] : "H"
        });
    }

    return out;
}

var diPageSize = 0x1000;

var DI_SCHEMA = {
    CAP: diSchema(
        "stream_mask:H meminfo:B mem64:B memlist:B threads:B " +
        "thread_info:B thread_names:B modules:B unloaded:B misc:B " +
        "sysmem:B vm_counters:B exception:B handles:B comment:B " +
        "func_tables:B file_rva:B peb_ok:B system:B"),
    ENV: diSchema(
        "debuggee_class:H debuggee_qual:H processor_machine:H " +
        "ptr_size:C page_size:H is_user_mode:B is_64:B " +
        "os_major:C os_minor:C os_build:C"),
    SYS: diSchema(
        "arch:H level:H revision:H cpu_count:C product_type:C " +
        "major:C minor:C build:C platform_id:C csd_hex:S " +
        "suite_mask:H cpu_info_hex:HX"),
    MISC: diSchema(
        "size:C flags:H pid:H create_time:H user_time:H kernel_time:H " +
        "max_mhz:C current_mhz:C mhz_limit:C max_idle_state:C " +
        "current_idle_state:C integrity_level:H execute_flags:H " +
        "protected_process:H timezone_id:H tz_bias:H tz_std_name_hex:S " +
        "tz_day_name_hex:S build_string_hex:S dbg_build_string_hex:S " +
        "process_cookie:H"),
    SYSMEM: diSchema("revision:C flags:H size:C"),
    SYSMEM_BASIC: diSchema(
        "timer_resolution:H page_size:H physical_pages:C " +
        "lowest_phys_page:C highest_phys_page:C allocation_granularity:H " +
        "min_user_addr:A max_user_addr:A active_affinity:H " +
        "processor_count:C"),
    SYSMEM_FILECACHE: diSchema(
        "current_size:SZ peak_size:SZ page_fault_count:C min_working_set:SZ " +
        "max_working_set:SZ current_size_transition_pages:C " +
        "peak_size_transition_pages:C transition_repurpose_count:C flags:H"),
    SYSMEM_BASICPERF: diSchema(
        "available_pages:PG committed_pages:PG commit_limit:PG " +
        "peak_commitment:PG"),
    SYSMEM_PERF: diSchema(
        "idle_process_time io_read_transfer_count io_write_transfer_count " +
        "io_other_transfer_count io_read_operation_count " +
        "io_write_operation_count io_other_operation_count available_pages " +
        "committed_pages commit_limit peak_commitment page_fault_count " +
        "copy_on_write_count transition_count cache_transition_count " +
        "demand_zero_count page_read_count page_read_io_count " +
        "cache_read_count cache_io_count dirty_pages_write_count " +
        "dirty_write_io_count mapped_pages_write_count " +
        "mapped_write_io_count paged_pool_pages nonpaged_pool_pages " +
        "paged_pool_allocs paged_pool_frees nonpaged_pool_allocs " +
        "nonpaged_pool_frees free_system_ptes resident_system_code_page " +
        "total_system_driver_pages total_system_code_pages " +
        "nonpaged_pool_lookaside_hits paged_pool_lookaside_hits " +
        "available_paged_pool_pages resident_system_cache_page " +
        "resident_paged_pool_page resident_system_driver_page " +
        "cc_fast_read_no_wait cc_fast_read_wait cc_fast_read_resource_miss " +
        "cc_fast_read_not_possible cc_fast_mdl_read_no_wait " +
        "cc_fast_mdl_read_wait cc_fast_mdl_read_resource_miss " +
        "cc_fast_mdl_read_not_possible cc_map_data_no_wait cc_map_data_wait " +
        "cc_map_data_no_wait_miss cc_map_data_wait_miss " +
        "cc_pin_mapped_data_count cc_pin_read_no_wait cc_pin_read_wait " +
        "cc_pin_read_no_wait_miss cc_pin_read_wait_miss cc_copy_read_no_wait " +
        "cc_copy_read_wait cc_copy_read_no_wait_miss cc_copy_read_wait_miss " +
        "cc_mdl_read_no_wait cc_mdl_read_wait cc_mdl_read_no_wait_miss " +
        "cc_mdl_read_wait_miss cc_read_ahead_ios cc_lazy_write_ios " +
        "cc_lazy_write_pages cc_data_flushes cc_data_pages context_switches " +
        "first_level_tb_fills second_level_tb_fills system_calls " +
        "cc_total_dirty_pages cc_dirty_page_threshold " +
        "resident_available_pages shared_committed_pages mdl_pages_allocated " +
        "pfn_database_committed_pages system_page_table_committed_pages " +
        "contiguous_pages_allocated"),
    VMCNT: diSchema(
        "revision:C flags:H page_fault_count:C peak_working_set:SZ " +
        "working_set:SZ quota_peak_paged_pool:SZ quota_paged_pool:SZ " +
        "quota_peak_nonpaged_pool:SZ quota_nonpaged_pool:SZ " +
        "pagefile_usage:SZ peak_pagefile_usage:SZ peak_virtual_size:SZ " +
        "virtual_size:SZ private_usage:SZ private_working_set:SZ " +
        "shared_commit_usage:SZ job_shared_commit_usage:SZ " +
        "job_private_commit_usage:SZ job_peak_private_commit_usage:SZ " +
        "job_private_commit_limit:SZ job_total_commit_limit:SZ"),
    PROC: diSchema("pid:H peb:A handle:A exe_name_hex:S"),
    PEB: diSchema(
        "peb:A image_base:A ldr:A process_parameters:A process_heap:A " +
        "api_set_map:A being_debugged:B nt_global_flag:H os_major:C " +
        "os_minor:C os_build:C number_of_heaps:C process_heaps:A"),
    HEAP: diSchema("index:C handle:A is_default:B"),
    PARAM: diSchema(
        "flags:H debug_flags:H console_handle:A stdin:A stdout:A stderr:A " +
        "image_path_hex:S command_line_hex:S current_dir_hex:S " +
        "dll_path_hex:S window_title_hex:S desktop_info_hex:S " +
        "shell_info_hex:S env_count:C"),
    ENVSTR: diSchema("index:C value_hex:S"),
    THREAD: diSchema(
        "tid:H dbg_id:H suspend_count:C priority_class:H priority:H " +
        "teb:A peb:A client_pid:H client_tid:H stack_start:A " +
        "stack_size:H stack_base:A stack_limit:A dealloc_stack:A " +
        "last_error:H tls_pointer:A context_rva:H context_size:H " +
        "backing_start:A backing_size:H"),
    CTX: diSchema(
        "tid:H arch:H size:H ip:A sp:A bp:A flags:H ax:A bx:A cx:A dx:A " +
        "si:A di:A r8:A r9:A r10:A r11:A r12:A r13:A r14:A r15:A " +
        "fs_base:A gs_base:A dr0:A dr1:A dr2:A dr3:A dr6:A dr7:A"),
    MOD: diSchema(
        "base:A end:A size:H timestamp:H checksum:H image_path_hex:S " +
        "module_name_hex:S source:E symbol_file_hex:S file_version_hex:S " +
        "product_version_hex:S file_flags_hex:H file_os_hex:H " +
        "file_type_hex:H file_subtype_hex:H entry:A pe_machine:H " +
        "pe_subsystem:C pdb_sig:E pdb_guid:G pdb_age:C pdb_timestamp:H " +
        "pdb_path_hex:S"),
    MODSEC: diSchema(
        "base:A index:C name_hex:S start:A end:A vsize:H vaddr:H " +
        "raw_size:H raw_ptr:H characteristics:H"),
    MAPMETA: diSchema(
        "mode:E regions_source:E saved_source:E region_count:C " +
        "saved_count:C saved_bytes:SZ readable_count:C readable_bytes:SZ " +
        "meta_flags:MF"),
    REGION: diSchema(
        "base:A end:A size:H state:ST protect:P type:TY alloc_base:A " +
        "alloc_protect:P flags:RF"),
    SAVED: diSchema("start:A end:A size:H"),
    EXC: diSchema(
        "tid:H code:H flags:H record:A address:A num_params:C arg0:A " +
        "arg1:A arg2:A arg3:A arg4:A arg5:A arg6:A arg7:A arg8:A " +
        "arg9:A arg10:A arg11:A arg12:A arg13:A arg14:A context_size:H " +
        "context_rva:H"),
    UNLOADED: diSchema(
        "base:A end:A size:H timestamp:H checksum:H name_hex:S"),
    TNAME: diSchema("tid:H name_hex:S"),
    TINFO: diSchema(
        "tid:H dump_flags:H dump_error:H exit_status:H create_time:H " +
        "exit_time:H kernel_time:H user_time:H start_address:A affinity:H"),
    COMMENT: diSchema("kind:E bytes_hex:HX"),
    FUNCHDR: diSchema(
        "size_header:H size_descriptor:H size_native_descriptor:H " +
        "size_function_entry:H num_descriptors:C size_align_pad:H"),
    FUNCDESC: diSchema(
        "index:C min_addr:A max_addr:A base_addr:A entry_count:C " +
        "align_pad:H"),
    HANDLEHDR: diSchema(
        "size_header:H size_descriptor:H count:C reserved:H"),
    HANDLE: diSchema(
        "index:C handle:A type_name_hex:S object_name_hex:S " +
        "attributes:H granted_access:H handle_count:C pointer_count:C " +
        "object_info_rva:H reserved0:H"),
    WARN: diSchema("code:E detail_hex:S"),
    ERROR: diSchema("code:E detail_hex:S")
};

// В PerfInfo много счётчиков/страничных величин: для них dec вместо hex.
(function () {
    var schema = DI_SCHEMA.SYSMEM_PERF;
    var pageFields = {
        available_pages: true,
        committed_pages: true,
        commit_limit: true,
        peak_commitment: true,
        resident_available_pages: true,
        shared_committed_pages: true
    };
    var countPattern =
        /(_count|_allocs|_frees|_hits|_calls|_fills|_switches|_ios|_flushes)$/;

    for (var i = 0; i < schema.length; i++) {
        if (pageFields[schema[i].name]) {
            schema[i].type = "PG";
        } else if (countPattern.test(schema[i].name)) {
            schema[i].type = "C";
        }
    }
})();

var DI_SCHEMA_INDEX = {};

for (var diTag in DI_SCHEMA) {
    if (Object.prototype.hasOwnProperty.call(DI_SCHEMA, diTag)) {
        var diMap = {};

        for (var diIdx = 0; diIdx < DI_SCHEMA[diTag].length; diIdx++) {
            diMap[DI_SCHEMA[diTag][diIdx].name] = diIdx;
        }

        DI_SCHEMA_INDEX[diTag] = diMap;
    }
}

var DI_PREFIX = {
    CAP: "cap", ENV: "env", SYS: "sys", MISC: "misc",
    SYSMEM: "sysmem", SYSMEM_BASIC: "sysmem.basic",
    SYSMEM_FILECACHE: "sysmem.filecache",
    SYSMEM_BASICPERF: "sysmem.basicperf", SYSMEM_PERF: "sysmem.perf",
    VMCNT: "vmcnt", PROC: "proc", PEB: "peb", HEAP: "heap",
    PARAM: "param", ENVSTR: "envstr", THREAD: "thread", CTX: "ctx",
    MOD: "module", MODSEC: "modsec", MAPMETA: "mapmeta",
    REGION: "region", SAVED: "saved", EXC: "exception",
    UNLOADED: "unloaded", TNAME: "threadname", TINFO: "threadinfo",
    COMMENT: "comment", FUNCHDR: "funchdr", FUNCDESC: "funcdesc",
    HANDLEHDR: "handlehdr", HANDLE: "handle", WARN: "warn",
    ERROR: "error"
};

// Колонки для компактного (без -v) табличного вывода повторяющихся записей.
var DI_NORMAL_TABLES = {
    HEAP: ["index", "handle", "is_default"],
    THREAD: ["tid", "dbg_id", "teb", "peb", "stack_base", "stack_limit",
             "dealloc_stack", "last_error", "tls_pointer", "context_size"],
    CTX: ["tid", "ip", "sp", "bp", "flags", "ax", "bx", "cx", "dx", "si",
          "di"],
    MOD: ["base", "end", "size", "module_name_hex", "file_version_hex",
          "image_path_hex"],
    MODSEC: ["base", "index", "name_hex", "start", "end", "vsize", "vaddr",
             "raw_size", "raw_ptr", "characteristics"],
    REGION: ["base", "end", "size", "state", "protect", "type", "alloc_base",
             "alloc_protect", "flags"],
    SAVED: ["start", "end", "size"],
    UNLOADED: ["base", "end", "size", "timestamp", "checksum", "name_hex"],
    TNAME: ["tid", "name_hex"],
    TINFO: ["tid", "exit_status", "create_time", "exit_time", "kernel_time",
            "user_time", "start_address", "affinity"],
    FUNCDESC: ["index", "min_addr", "max_addr", "base_addr", "entry_count",
               "align_pad"],
    HANDLE: ["index", "handle", "type_name_hex", "object_name_hex",
             "granted_access"],
    ENVSTR: ["index", "value_hex"]
};

function diSchemaEntry(tag, name) {
    var schema = DI_SCHEMA[tag];

    if (!schema) {
        return null;
    }

    var idx = DI_SCHEMA_INDEX[tag][name];

    if (idx === undefined) {
        return null;
    }

    return schema[idx];
}

function diRawValue(rec, tag, name) {
    var entry = diSchemaEntry(tag, name);

    if (entry === null) {
        return "-";
    }

    var idx = DI_SCHEMA_INDEX[tag][name];
    return idx < rec.fields.length ? rec.fields[idx] : "-";
}

function diTrimHex(raw) {
    var text = String(raw).toLowerCase();
    var trimmed = text.replace(/^0+/, "");
    return trimmed.length > 0 ? trimmed : "0";
}

function diFlagNames(value, kind) {
    if (value === null || value === undefined) {
        return [];
    }

    var names = [];

    if (kind === "region") {
        if (value & 1) names.push("saved_any");
        if (value & 2) names.push("saved_all");
        if (value & 4) names.push("readable");
    } else if (kind === "meta") {
        if (value & 1) names.push("state");
        if (value & 2) names.push("protect");
        if (value & 4) names.push("type");
        if (value & 8) names.push("alloc_base");
        if (value & 16) names.push("alloc_protect");
        if (value & 32) names.push("saved");
        if (value & 64) names.push("readable");
    }

    return names;
}

function diFormatValue(type, raw, name, verbose) {
    if (raw === undefined || raw === null || raw === "-") {
        return "-";
    }

    if (type === "A") {
        return "0x" + diTrimHex(raw);
    }

    if (type === "H") {
        var text = "0x" + diTrimHex(raw);

        if (verbose && /(^|_)(size|bytes)$/.test(name || "")) {
            var num = Number("0x" + raw);

            if (isFinite(num) && num >= 0) {
                text += " (" + formatHumanSize(num) + ")";
            }
        }

        return text;
    }

    if (type === "C") {
        var count = dumpInfoHexNumber(raw);
        return count === null ? raw : String(count);
    }

    if (type === "SZ") {
        var bytes = dumpInfoHexNumber(raw);

        if (bytes === null) {
            return raw;
        }

        var human = formatHumanSize(bytes);
        return verbose
            ? "0x" + diTrimHex(raw) + " (" + human + ")"
            : human;
    }

    if (type === "PG") {
        var pages = dumpInfoHexNumber(raw);

        if (pages === null) {
            return raw;
        }

        return String(pages) + " (" +
               formatHumanSize(pages * diPageSize) + ")";
    }

    if (type === "HX") {
        return raw === "" ? "-" : "0x" + raw;
    }

    if (type === "B") {
        return raw === "1" ? "yes" : (raw === "0" ? "no" : raw);
    }

    if (type === "S") {
        var decoded = dumpInfoDecodeString(raw);
        return decoded === null ? "-" : decoded;
    }

    if (type === "P") {
        var prot = dumpInfoProtectName(dumpInfoHexNumber(raw));
        var protHex = "0x" + diTrimHex(raw);

        if (verbose && prot !== "") {
            return protHex + " (" + prot + ")";
        }

        return protHex;
    }

    if (type === "ST") {
        return dumpInfoStateName(dumpInfoHexNumber(raw));
    }

    if (type === "TY") {
        var ty = dumpInfoTypeName(dumpInfoHexNumber(raw));
        return ty !== "" ? ty : "-";
    }

    if (type === "RF" || type === "MF") {
        var value = dumpInfoHexNumber(raw);
        var flags = diFlagNames(value, type === "RF" ? "region" : "meta");
        var flagsHex = "0x" + diTrimHex(raw);

        if (verbose) {
            return flags.length > 0
                ? flagsHex + " (" + flags.join(", ") + ")"
                : flagsHex + " (none)";
        }

        return flagsHex;
    }

    return raw === "" ? "-" : raw;
}

function diVal(rec, tag, name, verbose, quoteString) {
    var entry = diSchemaEntry(tag, name);

    if (entry === null) {
        return "-";
    }

    var raw = diRawValue(rec, tag, name);

    if (quoteString && entry.type === "S") {
        var decoded = dumpInfoDecodeString(raw);

        if (decoded === null) {
            return "-";
        }

        return formatQuotedString(decoded);
    }

    return diFormatValue(entry.type, raw, entry.name, verbose);
}

function diDisplayName(name) {
    return String(name).replace(/_hex$/, "");
}

function diKVLine(prefix, rec, tag, names) {
    var parts = [];

    for (var i = 0; i < names.length; i++) {
        parts.push(diDisplayName(names[i]) + "=" +
                   diVal(rec, tag, names[i], false, true));
    }

    return prefix + ": " + parts.join(" ");
}

function diDecNumber(raw) {
    var value = dumpInfoHexNumber(raw);
    return value === null ? "-" : String(value);
}

function diCommentText(rec) {
    var kind = diRawValue(rec, "COMMENT", "kind");
    var hex = diRawValue(rec, "COMMENT", "bytes_hex");

    if (!hex || hex === "-") {
        return "-";
    }

    var out = "";

    if (kind === "W") {
        for (var i = 0; i + 3 < hex.length; i += 4) {
            var code = parseInt(hex.substr(i, 4), 16);

            if (code === 0) {
                continue;
            }

            if (code === 0x0a || code === 0x0d || code === 0x09 ||
                code >= 0x20) {
                out += String.fromCharCode(code);
            } else {
                out += ".";
            }
        }
    } else {
        for (var j = 0; j + 1 < hex.length; j += 2) {
            var b = parseInt(hex.substr(j, 2), 16);

            if (b === 0) {
                continue;
            }

            out += (b === 0x0a || b === 0x0d || b === 0x09 ||
                    (b >= 0x20 && b < 0x7f))
                ? String.fromCharCode(b)
                : ".";
        }
    }

    return out;
}

function diFormatNormalLine(tag, rec) {
    var prefix = DI_PREFIX[tag] || tag.toLowerCase();

    if (tag === "CAP") {
        return diKVLine(prefix, rec, tag, DI_SCHEMA.CAP.map(function (e) {
            return e.name;
        }));
    }

    if (tag === "ENV") {
        return diKVLine(prefix, rec, tag, DI_SCHEMA.ENV.map(function (e) {
            return e.name;
        }));
    }

    if (tag === "SYS") {
        var csd = diVal(rec, tag, "csd_hex", false, true);
        return "sys: arch=" + diVal(rec, tag, "arch", false, false) +
               " cpu_count=" + diVal(rec, tag, "cpu_count", false, false) +
               " os=" + diDecNumber(diRawValue(rec, tag, "major")) + "." +
               diDecNumber(diRawValue(rec, tag, "minor")) + "." +
               diDecNumber(diRawValue(rec, tag, "build")) +
               " platform=" +
               diVal(rec, tag, "platform_id", false, false) +
               " product=" +
               diVal(rec, tag, "product_type", false, false) +
               " level=" + diVal(rec, tag, "level", false, false) +
               " revision=" + diVal(rec, tag, "revision", false, false) +
               " suite=" + diVal(rec, tag, "suite_mask", false, false) +
               " csd=" + csd;
    }

    if (tag === "MISC") {
        return diKVLine(prefix, rec, tag, [
            "pid", "create_time", "user_time", "kernel_time",
            "integrity_level", "protected_process", "max_mhz",
            "current_mhz", "build_string_hex", "dbg_build_string_hex",
            "process_cookie"
        ]);
    }

    if (tag === "SYSMEM") {
        return diKVLine(prefix, rec, tag, [
            "revision", "flags", "size"
        ]);
    }

    if (tag === "SYSMEM_BASIC") {
        return diKVLine(prefix, rec, tag, [
            "page_size", "physical_pages", "lowest_phys_page",
            "highest_phys_page", "allocation_granularity", "min_user_addr",
            "max_user_addr", "active_affinity", "processor_count"
        ]);
    }

    if (tag === "SYSMEM_FILECACHE") {
        return diKVLine(prefix, rec, tag, [
            "current_size", "peak_size", "page_fault_count", "flags"
        ]);
    }

    if (tag === "SYSMEM_BASICPERF") {
        return diKVLine(prefix, rec, tag, [
            "available_pages", "committed_pages", "commit_limit",
            "peak_commitment"
        ]);
    }

    if (tag === "SYSMEM_PERF") {
        return diKVLine(prefix, rec, tag, [
            "available_pages", "committed_pages", "commit_limit",
            "peak_commitment", "page_fault_count",
            "resident_available_pages", "shared_committed_pages"
        ]);
    }

    if (tag === "VMCNT") {
        return diKVLine(prefix, rec, tag, [
            "page_fault_count", "working_set", "peak_working_set",
            "private_usage", "private_working_set", "pagefile_usage",
            "virtual_size"
        ]);
    }

    if (tag === "PROC") {
        return diKVLine(prefix, rec, tag, [
            "pid", "peb", "handle", "exe_name_hex"
        ]);
    }

    if (tag === "PEB") {
        return "peb: " + diVal(rec, tag, "peb", false, false) +
               " image_base=" +
               diVal(rec, tag, "image_base", false, false) +
               " ldr=" + diVal(rec, tag, "ldr", false, false) +
               " params=" +
               diVal(rec, tag, "process_parameters", false, false) +
               " heap=" +
               diVal(rec, tag, "process_heap", false, false) +
               " api_set=" +
               diVal(rec, tag, "api_set_map", false, false) +
               " debugged=" +
               diVal(rec, tag, "being_debugged", false, false) +
               " nt_global=" +
               diVal(rec, tag, "nt_global_flag", false, false) +
               " os=" + diDecNumber(diRawValue(rec, tag, "os_major")) + "." +
               diDecNumber(diRawValue(rec, tag, "os_minor")) + "." +
               diDecNumber(diRawValue(rec, tag, "os_build")) +
               " heaps=" +
               diVal(rec, tag, "number_of_heaps", false, false) +
               " heaps_ptr=" +
               diVal(rec, tag, "process_heaps", false, false);
    }

    if (tag === "PARAM") {
        return diKVLine(prefix, rec, tag, [
            "image_path_hex", "command_line_hex", "current_dir_hex",
            "env_count"
        ]);
    }

    if (tag === "MAPMETA") {
        return diKVLine(prefix, rec, tag, [
            "mode", "regions_source", "saved_source", "region_count",
            "saved_count", "saved_bytes", "readable_count",
            "readable_bytes", "meta_flags"
        ]);
    }

    if (tag === "EXC") {
        var args = [];
        var count = dumpInfoHexNumber(diRawValue(rec, tag, "num_params"));

        if (count !== null) {
            count = Math.min(count, 15);

            for (var ai = 0; ai < count; ai++) {
                args.push(diVal(rec, tag, "arg" + ai, false, false));
            }
        }

        return "exception: tid=" + diVal(rec, tag, "tid", false, false) +
               " code=" + diVal(rec, tag, "code", false, false) +
               " flags=" + diVal(rec, tag, "flags", false, false) +
               " address=" + diVal(rec, tag, "address", false, false) +
               " args=[" + args.join(", ") + "]" +
               " context=" +
               diVal(rec, tag, "context_size", false, false) + "@" +
               diVal(rec, tag, "context_rva", false, false);
    }

    if (tag === "COMMENT") {
        return "comment [" + diRawValue(rec, tag, "kind") + "]: " +
               formatQuotedString(diCommentText(rec));
    }

    if (tag === "FUNCHDR" || tag === "HANDLEHDR") {
        return diKVLine(prefix, rec, tag, DI_SCHEMA[tag].map(function (e) {
            return e.name;
        }));
    }

    if (tag === "WARN" || tag === "ERROR") {
        return prefix + " [" + diRawValue(rec, tag, "code") + "]: " +
               formatQuotedString(
                   diVal(rec, tag, "detail_hex", false, false));
    }

    if (DI_SCHEMA[tag]) {
        return diKVLine(prefix, rec, tag, DI_SCHEMA[tag].map(function (e) {
            return e.name;
        }));
    }

    return prefix + ": " + rec.fields.join(" ");
}

function diPadRight(text, width) {
    var value = String(text);
    return value + spaces(Math.max(0, width - value.length));
}

function diPadLeftText(text, width) {
    var value = String(text);
    return spaces(Math.max(0, width - value.length)) + value;
}

function printDumpInfoNormal(records) {
    var entries = [];
    var widths = {};

    for (var r = 0; r < records.length; r++) {
        var rec = records[r];
        var tag = rec.tag;
        var cols = DI_NORMAL_TABLES[tag];

        if (!cols) {
            entries.push({
                prefix: null,
                text: diFormatNormalLine(tag, rec)
            });
            continue;
        }

        var cells = [];
        var schema = DI_SCHEMA[tag];
        var colWidths = widths[tag];

        if (!colWidths) {
            colWidths = [];
            widths[tag] = colWidths;
        }

        for (var c = 0; c < cols.length; c++) {
            var entry = diSchemaEntry(tag, cols[c]);
            var value = diVal(rec, tag, cols[c], false, false);

            if (tag === "REGION" && cols[c] === "flags") {
                value = diFormatValue("RF", diRawValue(rec, tag, "flags"),
                                      "flags", false);
            }

            cells.push(value);

            if (colWidths[c] === undefined || value.length > colWidths[c]) {
                colWidths[c] = value.length;
            }

            if (!entry) {
                cells[c] = value;
            }
        }

        entries.push({
            prefix: DI_PREFIX[tag] || tag.toLowerCase(),
            tag: tag,
            cells: cells
        });
    }

    for (var e = 0; e < entries.length; e++) {
        var item = entries[e];

        if (item.prefix === null) {
            host.diagnostics.debugLog(item.text, "\n");
            continue;
        }

        var line = item.prefix;
        var cols2 = DI_NORMAL_TABLES[item.tag];
        var colWidths2 = widths[item.tag];

        for (var k = 0; k < item.cells.length; k++) {
            var schemaEntry = diSchemaEntry(item.tag, cols2[k]);
            var type = schemaEntry ? schemaEntry.type : "H";
            var cell = item.cells[k];
            var padded = (type === "A" || type === "H" || type === "HX")
                ? diPadLeftText(cell, colWidths2[k])
                : diPadRight(cell, colWidths2[k]);

            line += "  " + padded;
        }

        host.diagnostics.debugLog(line.replace(/\s+$/, ""), "\n");
    }
}

function printDumpInfoVerbose(records) {
    var first = true;

    for (var r = 0; r < records.length; r++) {
        var rec = records[r];
        var tag = rec.tag;
        var prefix = DI_PREFIX[tag] || tag.toLowerCase();
        var schema = DI_SCHEMA[tag];

        if (!first) {
            host.diagnostics.debugLog("\n");
        }

        first = false;
        host.diagnostics.debugLog("[", prefix, "]\n");

        if (tag === "COMMENT") {
            host.diagnostics.debugLog("  kind : ",
                diVal(rec, tag, "kind", true, false), "\n");
            host.diagnostics.debugLog("  bytes: ",
                diVal(rec, tag, "bytes_hex", true, false), "\n");
            host.diagnostics.debugLog("  text : ",
                formatQuotedString(diCommentText(rec)), "\n");
            continue;
        }

        if (!schema) {
            for (var fi = 0; fi < rec.fields.length; fi++) {
                host.diagnostics.debugLog("  field", fi + 1, " : ",
                    rec.fields[fi], "\n");
            }
            continue;
        }

        var width = 0;

        for (var wi = 0; wi < schema.length; wi++) {
            var displayName = diDisplayName(schema[wi].name);

            if (displayName.length > width) {
                width = displayName.length;
            }
        }

        for (var i = 0; i < schema.length; i++) {
            var entry = schema[i];
            var raw = i < rec.fields.length ? rec.fields[i] : "-";
            var value = diFormatValue(entry.type, raw, entry.name, true);

            if (entry.type === "S" && raw !== "-") {
                var decoded = dumpInfoDecodeString(raw);

                if (decoded !== null) {
                    value = formatQuotedString(decoded);
                }
            }

            host.diagnostics.debugLog("  ",
                diPadRight(diDisplayName(entry.name), width),
                " : ", value, "\n");
        }

        for (var extra = schema.length; extra < rec.fields.length; extra++) {
            host.diagnostics.debugLog("  field", extra + 1, " : ",
                rec.fields[extra], "\n");
        }
    }
}

function parseDumpInfoSectionsArg(raw) {
    var text = raw === undefined ? "" : String(raw).trim();

    if (!text) {
        return { normalized: "info", error: null };
    }

    var tokens = text.split(/[,\s]+/);
    var known = {
        info: true, process: true, threads: true, modules: true,
        map: true, extras: true, handles: true
    };
    var selected = {};
    var hasAll = false;
    var count = 0;

    for (var i = 0; i < tokens.length; i++) {
        var token = tokens[i].trim().toLowerCase();

        if (!token) {
            continue;
        }

        if (token === "all") {
            hasAll = true;
            continue;
        }

        if (!Object.prototype.hasOwnProperty.call(known, token)) {
            return { normalized: null, error: "invalid section: " + token };
        }

        if (!selected[token]) {
            selected[token] = true;
            count++;
        }
    }

    if (hasAll && count > 0) {
        return {
            normalized: null,
            error: "all cannot be combined with other sections"
        };
    }

    if (hasAll) {
        return { normalized: "all", error: null };
    }

    if (count === 0) {
        return { normalized: "info", error: null };
    }

    var order = ["info", "process", "threads", "modules", "map", "extras",
                 "handles"];
    var normalized = [];

    for (var j = 0; j < order.length; j++) {
        if (selected[order[j]]) {
            normalized.push(order[j]);
        }
    }

    return { normalized: normalized.join(","), error: null };
}

function runScriptDumpInfo(attrs, flags) {
    var verbose = !!(flags && flags.verbose);
    var parsed = parseDumpInfoSectionsArg(attrs.sections);

    if (parsed.error !== null) {
        host.diagnostics.debugLog("error: ", parsed.error, "\n");
        return;
    }

    var records = queryDumpInfoRaw(parsed.normalized);

    if (records === null) {
        host.diagnostics.debugLog(
            "error: dumpinfo unavailable (extension not loaded)\n");
        return;
    }

    diPageSize = 0x1000;

    for (var ri = 0; ri < records.length; ri++) {
        if (records[ri].tag === "ENV" && records[ri].fields.length > 4) {
            var ps = dumpInfoHexNumber(records[ri].fields[4]);

            if (ps !== null && ps > 0) {
                diPageSize = ps;
            }
        }
    }

    if (verbose) {
        printDumpInfoVerbose(records);
    } else {
        printDumpInfoNormal(records);
    }
}

// ---------------------------------------------------------------------------
// Карта памяти: глобальный кэш на скрипт, команда mem.
//
// Один раз выполняется !address; все регионы (MEM_FREE, MEM_RESERVE,
// MEM_COMMIT) сохраняются в memoryMapCache. Команда mem без параметров
// перестраивает кэш, mem <address> и mem -v используют готовую карту (или
// строят её при первом обращении). Другие команды могут брать регион по
// адресу через memoryRegionAt(address) — это двоичный поиск по кэшу.
//
// Поля региона:
//   base, end   — Int64, end исключающий (EndAddress+1 из !address);
//   size        — Number, end - base;
//   type        — MEM_PRIVATE/MEM_MAPPED/MEM_IMAGE или "" у MEM_FREE;
//   state       — MEM_FREE/MEM_RESERVE/MEM_COMMIT;
//   protect     — строка PAGE_* (может быть пустой);
//   kind        — признак принадлежности из Usage маленькими буквами:
//                 heap, stack, image, other, free, unknown и т.п.;
//   detail      — хвост Usage в скобках (ID кучи, номер потока, путь модуля);
//   readable    — state == MEM_COMMIT без PAGE_NOACCESS/PAGE_GUARD.
// ---------------------------------------------------------------------------

var memoryMapCache = null;

// Ширина колонки kind (выравнивание пробелами слева). Возможные значения
// Usage, которые выдаёт !address (таблица строк в ext.dll):
// image, peb32, peb64, teb32, teb64, stack32, stack64, heap, heap32, heap64,
// pageheap, pageheap32, pageheap64, clr, other, other32, other64, free,
// unknown. Самая широкая строка — pageheap32/pageheap64 (10 символов).
var MEMORY_MAP_KIND_WIDTH = 10;

// Правое выравнивание строки пробелами слева.
function padLeftText(text, width) {
    var value = String(text);

    while (value.length < width) {
        value = " " + value;
    }

    return value;
}

// Строит карту по выводу !address. Ошибки чтения/формата строк просто
// пропускаются: заголовки, разделители и "Building memory map" не похожи
// на строку региона. Возвращает { regions, readable }:
// regions — все регионы по возрастанию base;
// readable — склеенные соседние читаемые диапазоны { start, end } для s.
function buildMemoryMapFromAddress() {
    var regions = [];
    var addressWidth = 1;
    var sizeWidth = 1;
    var output = host.namespace.Debugger.Utility.Control
        .ExecuteCommand("!address");

    for (var line of output) {
        var text = String(line).trim();

        if (!text) {
            continue;
        }

        if (text.charAt(0) === "+") {
            text = text.substring(1).trim();
        }

        var tokens = text.split(/\s+/);

        if (tokens.length < 5) {
            continue;
        }

        var baseText = tokens[0].replace(/`/g, "");
        var endText = tokens[1].replace(/`/g, "");
        var sizeText = tokens[2].replace(/`/g, "");

        if (!/^[0-9a-f]+$/i.test(baseText) ||
            !/^[0-9a-f]+$/i.test(endText) ||
            !/^[0-9a-f]+$/i.test(sizeText)) {
            continue;
        }

        var stateIndex = -1;
        var state = "";

        for (var i = 3; i < tokens.length && i < 8; i++) {
            if (/^MEM_(COMMIT|RESERVE|FREE)$/.test(tokens[i])) {
                state = tokens[i];
                stateIndex = i;
                break;
            }
        }

        if (stateIndex < 0) {
            continue;
        }

        var type = tokens.slice(3, stateIndex).join(" ");
        var protectTokens = [];
        var j = stateIndex + 1;

        for (; j < tokens.length; j++) {
            if (/^PAGE_/i.test(tokens[j]) || tokens[j] === "|") {
                protectTokens.push(tokens[j]);
            } else {
                break;
            }
        }

        var protect = protectTokens.join(" ");
        var usage = tokens.slice(j).join(" ");
        var kind = "";
        var detail = "";

        if (usage) {
            var bracket = usage.indexOf("[");

            if (bracket >= 0) {
                kind = normalizeMemoryKind(usage.substring(0, bracket));
                detail = usage.substring(bracket).trim();
            } else {
                kind = normalizeMemoryKind(usage);
            }
        }

        var base = host.parseInt64(baseText, 16);
        var end = host.parseInt64(endText, 16);

        if (compareAddress(end, base) <= 0) {
            continue;
        }

        // Ширина колонки адресов: максимум значащих hex-цифр base/end.
        // Считаем сразу при разборе, чтобы не проходить по regions на выводе.
        var baseLength = base.toString(16).length;
        var endLength = end.toString(16).length;

        if (baseLength > addressWidth) {
            addressWidth = baseLength;
        }

        if (endLength > addressWidth) {
            addressWidth = endLength;
        }

        // Ширина колонки size: самое широкое hex-значение размера в карте.
        var regionSize = addressDelta(end, base);
        var sizeLength = regionSize.toString(16).length;

        if (sizeLength > sizeWidth) {
            sizeWidth = sizeLength;
        }

        regions.push({
            base: base,
            end: end,
            size: regionSize,
            type: type,
            state: state,
            protect: protect,
            kind: kind,
            detail: detail,
            readable: state === "MEM_COMMIT" &&
                      !/PAGE_NOACCESS/i.test(protect) &&
                      !/PAGE_GUARD/i.test(protect)
        });
    }

    regions.sort(function (left, right) {
        return compareAddress(left.base, right.base);
    });

    var readable = [];

    for (var r = 0; r < regions.length; r++) {
        if (!regions[r].readable) {
            continue;
        }

        // Соседние читаемые регионы склеиваем: иначе элемент на границе
        // двух PROTECT-регионов (оба читаемые) выпал бы из поиска.
        if (readable.length > 0 &&
            compareAddress(readable[readable.length - 1].end,
                           regions[r].base) === 0) {
            readable[readable.length - 1].end = regions[r].end;
        } else {
            readable.push({ start: regions[r].base, end: regions[r].end });
        }
    }

    // Если кэш хиповых аллокаций уже есть, уточняем kind у unknown-регионов.
    applyHeapMapToRegions(regions);

    return {
        regions: regions,
        readable: readable,
        addressWidth: addressWidth,
        sizeWidth: sizeWidth
    };
}

// Основной путь — dumpinfo.dll; при его отсутствии/ошибке — старый !address.
function buildMemoryMap() {
    var viaDumpInfo = buildMemoryMapFromDumpInfo();

    if (viaDumpInfo !== null) {
        return viaDumpInfo;
    }

    return buildMemoryMapFromAddress();
}

// Возвращает кэш карты памяти; force === true перестраивает его.
// При ошибке построения старый кэш не затирается.
function getMemoryMap(force) {
    if (!force && memoryMapCache !== null) {
        return memoryMapCache;
    }

    var map = buildMemoryMap();
    memoryMapCache = map;
    return map;
}

// Регион, содержащий адрес, по готовой карте (двоичный поиск).
function findMemoryRegion(map, address) {
    var regions = map.regions;
    var low = 0;
    var high = regions.length - 1;

    while (low <= high) {
        var mid = (low + high) >> 1;
        var region = regions[mid];

        if (compareAddress(address, region.base) < 0) {
            high = mid - 1;
        } else if (compareAddress(address, region.end) >= 0) {
            low = mid + 1;
        } else {
            return region;
        }
    }

    return null;
}

// Готовый API для других команд: регион по адресу из кэша; если кэша ещё
// нет — карта строится один раз. Возвращает объект региона или null.
function memoryRegionAt(address) {
    return findMemoryRegion(getMemoryMap(false), address);
}

// Одна строка региона для mem -v и mem <address>:
// base end size kind type state protect detail readable.
// В списке (aligned !== false) base/end, size и kind выровнены пробелами
// слева; для одиночного адреса (aligned === false) ширины колонок не
// выравниваются. size — hex без 0x, kind — маленькими буквами,
// readable — yes/no.
function formatMemoryRegion(region, addressWidth, sizeWidth, aligned) {
    var kind = (region.kind || "-").toLowerCase();
    var useAlign = aligned !== false;
    var baseWidth = useAlign ? addressWidth : 0;
    var sizeColumnWidth = useAlign ? sizeWidth : 0;
    var kindWidth = useAlign ? MEMORY_MAP_KIND_WIDTH : 0;

    return padLeftText(region.base.toString(16).toLowerCase(), baseWidth) + " " +
           padLeftText(region.end.toString(16).toLowerCase(), baseWidth) + " " +
           padLeftText(region.size.toString(16), sizeColumnWidth) + " " +
           padLeftText(kind, kindWidth) + " " +
           (region.type || "-") + " " +
           region.state + " " +
           (region.protect || "-") + " " +
           (region.detail || "-") + " " +
           (region.readable ? "yes" : "no");
}

// Читаемые диапазоны для команды s — из того же глобального кэша.
function readReadableRegions() {
    return getMemoryMap(false).readable;
}

// Размер в человекочитаемом виде для mem -stat: одно число с единицей
// (B/KB/MB/GB/TB/PB), степени 1024, до двух знаков после запятой.
function formatHumanSize(bytes) {
    var units = ["B", "KB", "MB", "GB", "TB", "PB"];
    var value = bytes;
    var unit = 0;

    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }

    if (unit > 0) {
        value = Math.round(value * 100) / 100;
    }

    return value.toString() + " " + units[unit];
}

// Накопитель статистики mem -stat: ключ -> { count, size }.
function addMemoryStat(stats, key, size) {
    var entry = stats[key];

    if (!entry) {
        entry = { count: 0, size: 0 };
        stats[key] = entry;
    }

    entry.count++;
    entry.size += size;
}

// Строки одной группы статистики: ключи по убыванию суммарного размера,
// имя выровнено пробелами справа до самой длинной строки группы.
function memoryStatLines(stats) {
    var rows = [];

    for (var key in stats) {
        if (Object.prototype.hasOwnProperty.call(stats, key)) {
            rows.push({
                key: key,
                count: stats[key].count,
                size: stats[key].size
            });
        }
    }

    rows.sort(function (left, right) {
        if (right.size !== left.size) {
            return right.size - left.size;
        }

        if (right.count !== left.count) {
            return right.count - left.count;
        }

        return left.key < right.key ? -1 : (left.key > right.key ? 1 : 0);
    });

    var width = 0;

    for (var i = 0; i < rows.length; i++) {
        if (rows[i].key.length > width) {
            width = rows[i].key.length;
        }
    }

    var lines = [];

    for (var j = 0; j < rows.length; j++) {
        lines.push("  " + rows[j].key +
                   spaces(width - rows[j].key.length) +
                   "  regions " + formatCount(rows[j].count) +
                   "  size " + formatCount(rows[j].size) +
                   " " + formatHumanSize(rows[j].size));
    }

    return lines;
}

// Общая статистика по памяти из кэша карты: итог, разбивка по state,
// type, kind, protect (только MEM_COMMIT) и readable. Если передан
// фильтр kindFilter, учитываются только подходящие по kind регионы.
function printMemoryStats(map, kindFilter) {
    var stateStats = {};
    var typeStats = {};
    var kindStats = {};
    var protectStats = {};
    var totalSize = 0;
    var totalCount = 0;
    var readableCount = 0;
    var readableSize = 0;

    for (var i = 0; i < map.regions.length; i++) {
        var region = map.regions[i];

        if (!kindMatchesFilter(kindFilter, region.kind)) {
            continue;
        }

        totalCount++;
        totalSize += region.size;
        addMemoryStat(stateStats, region.state, region.size);
        addMemoryStat(typeStats, region.type || "-", region.size);
        addMemoryStat(kindStats, region.kind || "-", region.size);

        if (region.state === "MEM_COMMIT") {
            addMemoryStat(protectStats, region.protect || "-", region.size);
        }

        if (region.readable) {
            readableCount++;
            readableSize += region.size;
        }
    }

    host.diagnostics.debugLog(
        "memory: regions ", formatCount(totalCount),
        "  size ", formatCount(totalSize),
        " ", formatHumanSize(totalSize), "\n");

    var groups = [
        ["state:", stateStats],
        ["type:", typeStats],
        ["kind:", kindStats],
        ["protect (commit):", protectStats]
    ];

    for (var g = 0; g < groups.length; g++) {
        host.diagnostics.debugLog(groups[g][0], "\n");

        var lines = memoryStatLines(groups[g][1]);

        for (var l = 0; l < lines.length; l++) {
            host.diagnostics.debugLog(lines[l], "\n");
        }
    }

    host.diagnostics.debugLog(
        "readable: regions ", formatCount(readableCount),
        "  size ", formatCount(readableSize),
        " ", formatHumanSize(readableSize), "\n");
}

// ---------------------------------------------------------------------------
// Дополнительная информация для mem -v <address> по видам памяти.
// Каждый вид разбирается отдельной функцией; вывод — строки в стиле heap -v,
// от частного к общему, строка региона печатается вызывающим последней.
// ---------------------------------------------------------------------------

function normalizeMemoryKind(kind) {
    var lower = String(kind || "").trim().toLowerCase();

    return lower === "<unknown>" ? "unknown" : lower;
}

// Разбирает -flt kind[,kind]: список типов сегментов памяти для s и mem.
function parseKindFilter(text) {
    var raw = String(text);
    var tokens = raw.split(",");
    var kinds = {};
    var count = 0;

    for (var i = 0; i < tokens.length; i++) {
        var token = tokens[i].trim();

        if (!token) {
            throw new Error("invalid kind filter: " + raw);
        }

        var kind = normalizeMemoryKind(token);
        kinds[kind] = true;
        count++;
    }

    if (count === 0) {
        throw new Error("invalid kind filter: " + raw);
    }

    return { kinds: kinds };
}

function kindMatchesFilter(kindFilter, kind) {
    if (kindFilter === null || kindFilter === undefined) {
        return true;
    }

    var normalized = normalizeMemoryKind(kind);
    return Object.prototype.hasOwnProperty.call(
        kindFilter.kinds, normalized);
}

function parseMemoryKindInfo(kind) {
    var lower = normalizeMemoryKind(kind);
    var match = /^(pageheap|heap|stack|teb|peb|other)(32|64)$/.exec(lower);

    if (match) {
        return {
            base: match[1],
            pointerSize: match[2] === "32" ? 4 : 8
        };
    }

    return { base: lower, pointerSize: getPointerSize() };
}

function readUint16Safe(address) {
    try {
        var values = host.memory.readMemoryValues(address, 1, 2);
        return values && values.length ? heapValue(values[0]) & 0xffff : null;
    } catch (error) {
        return null;
    }
}

function tryReadUint32(address) {
    try {
        return readUint32(address);
    } catch (error) {
        return null;
    }
}

function tryReadUint8(address) {
    try {
        return readUint8(address);
    } catch (error) {
        return null;
    }
}

function tryReadPointerWidth(address, pointerSize) {
    try {
        var values = host.memory.readMemoryValues(address, 1, pointerSize);

        if (!values || !values.length) {
            return null;
        }

        return toInt64(values[0]);
    } catch (error) {
        return null;
    }
}

function formatPointerOrDash(value, digits) {
    return value === null ? "-" : toHexAddress(value, digits);
}

function formatHexNumber(value) {
    return value === null || value === undefined
        ? "-"
        : "0x" + (value >>> 0).toString(16);
}

function formatUint64At(address) {
    try {
        var words = host.memory.readMemoryValues(address, 2, 4);

        if (!words || words.length < 2) {
            return null;
        }

        var low = heapValue(words[0]) >>> 0;
        var high = heapValue(words[1]) >>> 0;

        return high === 0
            ? "0x" + low.toString(16)
            : "0x" + high.toString(16) + hex8(low);
    } catch (error) {
        return null;
    }
}

function parseThreadDetail(detail) {
    var match = /\[\s*~(\d+)\s*;\s*([0-9a-f]+)\.([0-9a-f]+)\s*\]/i
        .exec(detail || "");

    if (!match) {
        return null;
    }

    return {
        index: Number(match[1]),
        pid: match[2].toLowerCase(),
        tid: match[3].toLowerCase()
    };
}

function formatThreadFromDetail(info) {
    if (info === null) {
        return "thread -";
    }

    return "thread ~" + info.index + " pid 0x" + info.pid +
           " tid 0x" + info.tid;
}

function tryReadWideString(address, maxChars) {
    try {
        var values = host.memory.readMemoryValues(address, maxChars, 2);

        if (!values) {
            return null;
        }

        var text = "";

        for (var i = 0; i < values.length && i < maxChars; i++) {
            var code = heapValue(values[i]) & 0xffff;

            if (code === 0) {
                break;
            }

            text += code >= 0x20 ? String.fromCharCode(code) : " ";
        }

        return text;
    } catch (error) {
        return null;
    }
}

function tryReadUnicodeString(address, pointerSize, maxChars) {
    var length = readUint16Safe(address);

    if (length === null) {
        return null;
    }

    if (length === 0) {
        return "";
    }

    var buffer = tryReadPointerWidth(
        address.add(pointerSize === 8 ? 8 : 4), pointerSize);

    if (buffer === null) {
        return null;
    }

    var chars = Math.min(Math.floor(length / 2), maxChars);
    return chars > 0 ? tryReadWideString(buffer, chars) : "";
}

function readBytesAt(address, count) {
    try {
        var values = host.memory.readMemoryValues(address, count, 1);

        if (!values || values.length < count) {
            return null;
        }

        var bytes = [];

        for (var i = 0; i < count; i++) {
            bytes.push(heapValue(values[i]) & 0xff);
        }

        return bytes;
    } catch (error) {
        return null;
    }
}

function formatQuotedString(text) {
    var value = text === null || text === undefined ? "" : String(text);

    return value.indexOf("\"") >= 0
        ? "'" + value + "'"
        : "\"" + value + "\"";
}

function peMachineName(machine) {
    if (machine === 0x8664) {
        return "x64";
    }

    if (machine === 0x14c) {
        return "x86";
    }

    if (machine === 0xaa64) {
        return "arm64";
    }

    return machine === null ? "-" : formatHexNumber(machine);
}

function formatBytesHexAscii(bytes) {
    var hex = "";
    var ascii = "";

    for (var i = 0; i < bytes.length; i++) {
        if (i > 0) {
            hex += " ";
        }

        hex += hexField(2, bytes[i]);
        ascii += bytes[i] >= 0x20 && bytes[i] < 0x7f
            ? String.fromCharCode(bytes[i])
            : ".";
    }

    return hex + "  " + ascii;
}

function getTebOffsets(pointerSize) {
    if (pointerSize === 4) {
        return {
            stackBase: 0x4,
            stackLimit: 0x8,
            self: 0x18,
            clientId: 0x20,
            tls: 0x2c,
            peb: 0x30,
            lastError: 0x34,
            deallocationStack: 0xe0c
        };
    }

    return {
        stackBase: 0x8,
        stackLimit: 0x10,
        self: 0x30,
        clientId: 0x40,
        tls: 0x58,
        peb: 0x60,
        lastError: 0x68,
        deallocationStack: 0x1478
    };
}

function getPebOffsets(pointerSize) {
    if (pointerSize === 4) {
        return {
            beingDebugged: 0x2,
            imageBase: 0x8,
            ldr: 0xc,
            processParameters: 0x10,
            processHeap: 0x18,
            apiSetMap: 0x38,
            numberOfHeaps: 0x88,
            processHeaps: 0x90,
            osMajor: 0xa4,
            osMinor: 0xa8,
            osBuild: 0xac,
            imagePathName: 0x38,
            commandLine: 0x40
        };
    }

    return {
        beingDebugged: 0x2,
        imageBase: 0x10,
        ldr: 0x18,
        processParameters: 0x20,
        processHeap: 0x30,
        apiSetMap: 0x68,
        numberOfHeaps: 0xe8,
        processHeaps: 0xf0,
        osMajor: 0x118,
        osMinor: 0x11c,
        osBuild: 0x120,
        imagePathName: 0x60,
        commandLine: 0x70
    };
}

function reportTebExtra(address, region, pointerSize, digits) {
    var off = getTebOffsets(pointerSize);
    var thread = parseThreadDetail(region.detail);
    var rec = findDumpInfoThreadByTeb(address);
    var self = tryReadPointerWidth(address.add(off.self), pointerSize);
    var peb = rec !== null && rec.peb !== null
        ? rec.peb
        : tryReadPointerWidth(address.add(off.peb), pointerSize);
    var tls = rec !== null && rec.tls !== null
        ? rec.tls
        : tryReadPointerWidth(address.add(off.tls), pointerSize);
    var pid = tryReadPointerWidth(address.add(off.clientId), pointerSize);
    var tid = tryReadPointerWidth(
        address.add(off.clientId + pointerSize), pointerSize);
    var lastError = rec !== null && rec.lastError !== null
        ? rec.lastError
        : tryReadUint32(address.add(off.lastError));
    var stackBase = rec !== null && rec.stackBase !== null
        ? rec.stackBase
        : tryReadPointerWidth(address.add(off.stackBase), pointerSize);
    var stackLimit = rec !== null && rec.stackLimit !== null
        ? rec.stackLimit
        : tryReadPointerWidth(address.add(off.stackLimit), pointerSize);
    var deallocation = rec !== null && rec.deallocStack !== null
        ? rec.deallocStack
        : tryReadPointerWidth(address.add(off.deallocationStack),
                              pointerSize);

    var threadText = formatThreadFromDetail(thread);

    if (thread === null && pid !== null && tid !== null) {
        threadText = "pid 0x" + ((pid.getLowPart() >>> 0).toString(16)) +
                     " tid 0x" + ((tid.getLowPart() >>> 0).toString(16));
    } else if (thread === null && rec !== null &&
               rec.clientPid && rec.clientTid) {
        threadText = "pid 0x" + rec.clientPid + " tid 0x" + rec.clientTid;
    }

    host.diagnostics.debugLog(
        "teb " + toHexAddress(address, digits) + ": " + threadText, "\n");
    host.diagnostics.debugLog(
        " teb: self " + formatPointerOrDash(self, digits) +
        " peb " + formatPointerOrDash(peb, digits) +
        " tls " + formatPointerOrDash(tls, digits) +
        " lastError " + formatHexNumber(lastError), "\n");

    if (rec !== null && rec.clientPid && rec.clientTid) {
        host.diagnostics.debugLog(
            " client: pid 0x", rec.clientPid, " tid 0x",
            rec.clientTid, "\n");
    } else if (pid !== null && tid !== null) {
        host.diagnostics.debugLog(
            " client: pid 0x",
            (pid.getLowPart() >>> 0).toString(16), " tid 0x",
            (tid.getLowPart() >>> 0).toString(16), "\n");
    }

    host.diagnostics.debugLog(
        " stack: base " + formatPointerOrDash(stackBase, digits) +
        " limit " + formatPointerOrDash(stackLimit, digits) +
        " deallocation " + formatPointerOrDash(deallocation, digits), "\n");

    if (rec !== null && rec.stackStart !== null &&
        rec.stackSize !== null) {
        host.diagnostics.debugLog(
            " saved: ", toHexAddress(rec.stackStart, digits),
            "..", toHexAddress(rec.stackStart.add(rec.stackSize), digits),
            " (0x", rec.stackSize.toString(16), " bytes)\n");
    }

    var tidText = thread !== null
        ? thread.tid
        : (rec !== null ? (rec.clientTid || rec.tid) : null);
    var ctx = tidText !== null ? findDumpInfoCtxByTid(tidText) : null;
    var ctxLine = formatCtxLine(ctx, digits);

    if (ctxLine !== null) {
        host.diagnostics.debugLog(" ", ctxLine, "\n");
    }
}

function findTebRegion(map, thread) {
    if (thread === null) {
        return null;
    }

    for (var i = 0; i < map.regions.length; i++) {
        var candidate = map.regions[i];
        var kindInfo = parseMemoryKindInfo(candidate.kind);

        if (kindInfo.base !== "teb") {
            continue;
        }

        var info = parseThreadDetail(candidate.detail);

        if (info !== null && info.tid === thread.tid) {
            return candidate;
        }
    }

    return null;
}

function reportStackExtra(address, region, map, pointerSize, digits) {
    var thread = parseThreadDetail(region.detail);
    var rec = thread !== null ? findDumpInfoThreadByTid(thread.tid) : null;
    var tebAddress = rec !== null && rec.teb !== null ? rec.teb : null;
    var stackBase = rec !== null && rec.stackBase !== null
        ? rec.stackBase
        : null;
    var stackLimit = rec !== null && rec.stackLimit !== null
        ? rec.stackLimit
        : null;
    var deallocation = rec !== null && rec.deallocStack !== null
        ? rec.deallocStack
        : null;

    host.diagnostics.debugLog(
        "stack " + toHexAddress(address, digits) + ": " +
        formatThreadFromDetail(thread), "\n");

    var tebInfo = { pointerSize: pointerSize };

    if (tebAddress === null) {
        var tebRegion = findTebRegion(map, thread);

        if (tebRegion === null) {
            return;
        }

        tebInfo = parseMemoryKindInfo(tebRegion.kind);
        tebAddress = tebRegion.base;
    }

    var off = getTebOffsets(tebInfo.pointerSize);

    if (stackBase === null) {
        stackBase = tryReadPointerWidth(
            tebAddress.add(off.stackBase), tebInfo.pointerSize);
    }

    if (stackLimit === null) {
        stackLimit = tryReadPointerWidth(
            tebAddress.add(off.stackLimit), tebInfo.pointerSize);
    }

    if (deallocation === null) {
        deallocation = tryReadPointerWidth(
            tebAddress.add(off.deallocationStack), tebInfo.pointerSize);
    }

    host.diagnostics.debugLog(
        " stack: teb " + toHexAddress(tebAddress, digits) +
        " base " + formatPointerOrDash(stackBase, digits) +
        " limit " + formatPointerOrDash(stackLimit, digits) +
        " deallocation " + formatPointerOrDash(deallocation, digits), "\n");

    if (rec !== null && rec.stackStart !== null &&
        rec.stackSize !== null) {
        host.diagnostics.debugLog(
            " saved: ", toHexAddress(rec.stackStart, digits),
            "..", toHexAddress(rec.stackStart.add(rec.stackSize), digits),
            " (0x", rec.stackSize.toString(16), " bytes)\n");
    }

    if (stackBase !== null) {
        if (compareAddress(address, stackBase) <= 0) {
            host.diagnostics.debugLog(
                " offset: 0x",
                addressDelta(stackBase, address).toString(16),
                " below stack base\n");
        } else {
            host.diagnostics.debugLog(
                " offset: 0x",
                addressDelta(address, stackBase).toString(16),
                " above stack base\n");
        }
    }

    var ctx = thread !== null ? findDumpInfoCtxByTid(thread.tid) : null;
    var ctxLine = formatCtxLine(ctx, digits);

    if (ctxLine !== null) {
        host.diagnostics.debugLog(" ", ctxLine, "\n");
    }
}

function reportPebExtra(address, region, pointerSize, digits) {
    var off = getPebOffsets(pointerSize);
    var detailMatch = /\[\s*([0-9a-f]+)\s*\]/i.exec(region.detail || "");
    var piText = detailMatch ? "0x" + detailMatch[1].toLowerCase() : "-";
    var pebRec = dumpInfoCache.peb;
    var useDumpInfo = pebRec !== null && pebRec.peb !== null &&
        compareAddress(pebRec.peb, address) === 0;

    if (useDumpInfo) {
        if (piText === "-" && dumpInfoCache.proc &&
            dumpInfoCache.proc.pid) {
            piText = "0x" + dumpInfoCache.proc.pid.toLowerCase();
        }

        var dB = pebRec.beingDebugged;
        var iB = pebRec.imageBase;
        var ldrD = pebRec.ldr;
        var paramsD = pebRec.processParameters;
        var heapD = pebRec.processHeap;
        var apiD = pebRec.apiSetMap;
        var heapsD = pebRec.numberOfHeaps;
        var majorD = pebRec.osMajor;
        var minorD = pebRec.osMinor;
        var buildD = pebRec.osBuild;

        host.diagnostics.debugLog(
            "peb " + toHexAddress(address, digits) + ": pid " + piText +
            " beingDebugged " +
            (dB === null ? "-" : (dB ? 1 : 0)), "\n");
        host.diagnostics.debugLog(
            " peb: imageBase " + formatPointerOrDash(iB, digits) +
            " ldr " + formatPointerOrDash(ldrD, digits) +
            " processHeap " + formatPointerOrDash(heapD, digits) +
            " heaps " + formatHexNumber(heapsD) +
            " apiSetMap " + formatPointerOrDash(apiD, digits), "\n");

        var versionD = (majorD === null || minorD === null || buildD === null)
            ? "-"
            : majorD + "." + minorD + "." + buildD;

        host.diagnostics.debugLog(" os: " + versionD, "\n");
        host.diagnostics.debugLog(
            " flags: ntGlobalFlag " +
            formatHexNumber(pebRec.ntGlobalFlag) + "\n");

        if (dumpInfoCache.proc && dumpInfoCache.proc.exeName) {
            host.diagnostics.debugLog(
                " exe  : ", formatQuotedString(dumpInfoCache.proc.exeName),
                "\n");
        }

        if (dumpInfoCache.heaps && dumpInfoCache.heaps.length > 0) {
            for (var hi = 0; hi < dumpInfoCache.heaps.length; hi++) {
                var hp = dumpInfoCache.heaps[hi];

                if (hp && hp.handle !== null) {
                    host.diagnostics.debugLog(
                        " heap[", hi, "]: ",
                        toHexAddress(hp.handle, digits),
                        hp.isDefault ? " (default)" : "", "\n");
                }
            }
        }

        var paramRec = dumpInfoCache.param;

        if (paramsD !== null && paramRec !== null) {
            var imagePathD = paramRec.imagePath;
            var commandLineD = paramRec.commandLine;
            var currentDirD = paramRec.currentDir;

            if (imagePathD !== null || commandLineD !== null ||
                currentDirD !== null) {
                host.diagnostics.debugLog(
                    " params: imagePath " + formatQuotedString(imagePathD) +
                    " commandLine " + formatQuotedString(commandLineD) +
                    (currentDirD !== null
                        ? " currentDir " + formatQuotedString(currentDirD)
                        : ""), "\n");
            }
        }

        return;
    }

    var beingDebugged = tryReadUint8(address.add(off.beingDebugged));
    var imageBase = tryReadPointerWidth(
        address.add(off.imageBase), pointerSize);
    var ldr = tryReadPointerWidth(address.add(off.ldr), pointerSize);
    var params = tryReadPointerWidth(
        address.add(off.processParameters), pointerSize);
    var processHeap = tryReadPointerWidth(
        address.add(off.processHeap), pointerSize);
    var apiSet = tryReadPointerWidth(
        address.add(off.apiSetMap), pointerSize);
    var heapCount = tryReadUint32(address.add(off.numberOfHeaps));
    var major = tryReadUint32(address.add(off.osMajor));
    var minor = tryReadUint32(address.add(off.osMinor));
    var build = readUint16Safe(address.add(off.osBuild));

    host.diagnostics.debugLog(
        "peb " + toHexAddress(address, digits) + ": pid " + piText +
        " beingDebugged " + (beingDebugged === null ? "-" : beingDebugged), "\n");
    host.diagnostics.debugLog(
        " peb: imageBase " + formatPointerOrDash(imageBase, digits) +
        " ldr " + formatPointerOrDash(ldr, digits) +
        " processHeap " + formatPointerOrDash(processHeap, digits) +
        " heaps " + formatHexNumber(heapCount) +
        " apiSetMap " + formatPointerOrDash(apiSet, digits), "\n");

    var version = (major === null || minor === null || build === null)
        ? "-"
        : major + "." + minor + "." + build;

    host.diagnostics.debugLog(" os: " + version, "\n");

    if (params !== null) {
        var imagePath = tryReadUnicodeString(
            params.add(off.imagePathName), pointerSize, 260);
        var commandLine = tryReadUnicodeString(
            params.add(off.commandLine), pointerSize, 512);

        if (imagePath !== null || commandLine !== null) {
            host.diagnostics.debugLog(
                " params: imagePath " + formatQuotedString(imagePath) +
                " commandLine " + formatQuotedString(commandLine), "\n");
        }
    }
}

function listDebuggerModules() {
    var fromDumpInfo = listDumpInfoModules();

    if (fromDumpInfo !== null) {
        return fromDumpInfo;
    }

    var modules = [];
    var output = host.namespace.Debugger.Utility.Control
        .ExecuteCommand("lm");

    for (var line of output) {
        var match = /^\s*([0-9a-f`]+)\s+([0-9a-f`]+)\s+(\S+)/i
            .exec(String(line));

        if (!match) {
            continue;
        }

        try {
            modules.push({
                base: host.parseInt64(match[1].replace(/`/g, ""), 16),
                end: host.parseInt64(match[2].replace(/`/g, ""), 16),
                name: match[3]
            });
        } catch (error) {
            // строка не похожа на модуль — пропускаем
        }
    }

    return modules;
}

function findModuleForAddress(address) {
    var modules = listDebuggerModules();

    for (var i = 0; i < modules.length; i++) {
        if (compareAddress(address, modules[i].base) >= 0 &&
            compareAddress(address, modules[i].end) < 0) {
            return modules[i];
        }
    }

    return null;
}

function formatPeSectionName(address) {
    var bytes = readBytesAt(address, 8);

    if (bytes === null) {
        return "-";
    }

    var text = "";

    for (var i = 0; i < bytes.length && bytes[i] !== 0; i++) {
        text += bytes[i] >= 0x20 && bytes[i] < 0x7f
            ? String.fromCharCode(bytes[i])
            : "?";
    }

    return text || "-";
}

function decodePeInfo(base, rva) {
    try {
        if (readUint16Safe(base) !== 0x5a4d) {
            return null;
        }

        var peOffset = readUint32(base.add(0x3c));

        if (readUint32(base.add(peOffset)) !== 0x00004550) {
            return null;
        }

        var pe = base.add(peOffset);
        var machine = readUint16Safe(pe.add(4));
        var sectionCount = readUint16Safe(pe.add(6));
        var timestamp = tryReadUint32(pe.add(8));
        var optionalSize = readUint16Safe(pe.add(20));
        var optional = pe.add(24);
        var magic = readUint16Safe(optional);

        if (magic !== 0x10b && magic !== 0x20b) {
            return null;
        }

        var entryRva = tryReadUint32(optional.add(16));
        var subsystem = readUint16Safe(optional.add(68));
        var sizeOfHeaders = tryReadUint32(optional.add(60));
        var sectionTable = optional.add(optionalSize);
        var section = null;

        for (var i = 0; i < sectionCount; i++) {
            var header = sectionTable.add(i * 40);
            var va = tryReadUint32(header.add(12));
            var vsize = tryReadUint32(header.add(8));
            var rawSize = tryReadUint32(header.add(16));
            var span = Math.max(vsize === null ? 0 : vsize,
                                rawSize === null ? 0 : rawSize);

            if (va !== null && rva >= va && rva < va + span) {
                section = {
                    name: formatPeSectionName(header),
                    va: va,
                    vsize: span,
                    characteristics: tryReadUint32(header.add(36))
                };
                break;
            }
        }

        if (section === null && sizeOfHeaders !== null &&
            rva < sizeOfHeaders) {
            section = { name: "headers", va: 0, vsize: sizeOfHeaders,
                        characteristics: null };
        }

        return {
            machine: machine,
            timestamp: timestamp,
            subsystem: subsystem,
            entryRva: entryRva,
            section: section
        };
    } catch (error) {
        return null;
    }
}

function peSectionProtection(characteristics) {
    if (characteristics === null || characteristics === undefined) {
        return "-";
    }

    return ((characteristics & 0x40000000) ? "r" : "-") +
           ((characteristics & 0x80000000) ? "w" : "-") +
           ((characteristics & 0x20000000) ? "x" : "-");
}

function reportImageExtra(address, region, digits) {
    var detail = String(region.detail || "").trim();
    var match = /^\[\s*([^;]+?)\s*;\s*"(.*)"\s*\]$/.exec(detail);
    var detailName = match ? match[1] : "";
    var detailPath = match ? match[2] : "";
    var richModule = findDumpInfoModuleByAddress(address);
    var simpleModule = richModule !== null ? null : findModuleForAddress(address);
    var base = richModule !== null
        ? richModule.base
        : (simpleModule !== null ? simpleModule.base : region.base);
    var name = "-";
    var path = detailPath;

    if (richModule !== null) {
        name = richModule.moduleName ||
               String(richModule.imagePath || "").split(/[\\\/]/).pop() ||
               detailName || "-";
        path = richModule.imagePath || detailPath;
    } else if (simpleModule !== null) {
        name = simpleModule.name || detailName || "-";
        path = detailPath || "";
    } else {
        name = detailName || String(path).split(/[\\\/]/).pop() || "-";
    }

    var rva = addressDelta(address, base);

    if (rva < 0) {
        rva = 0;
    }

    var end = richModule !== null && richModule.end !== null
        ? richModule.end
        : (simpleModule !== null ? simpleModule.end : null);
    var moduleSize = end !== null ? addressDelta(end, base) : null;
    var section = null;

    if (richModule !== null && richModule.sections &&
        richModule.sections.length > 0) {
        for (var si = 0; si < richModule.sections.length; si++) {
            var sec = richModule.sections[si];

            if (sec.start !== null && sec.end !== null &&
                compareAddress(address, sec.start) >= 0 &&
                compareAddress(address, sec.end) < 0) {
                section = {
                    name: sec.name || "-",
                    start: sec.start,
                    end: sec.end,
                    vsize: sec.vsize,
                    rawSize: sec.rawSize,
                    rawPtr: sec.rawPtr,
                    characteristics: sec.characteristics
                };
                break;
            }
        }
    }

    var pe = null;

    if (section === null) {
        pe = decodePeInfo(base, rva);

        if (pe !== null && pe.section !== null) {
            var psec = pe.section;
            var pstart = base.add(psec.va);

            section = {
                name: psec.name,
                start: pstart,
                end: pstart.add(psec.vsize),
                vsize: psec.vsize,
                rawSize: null,
                rawPtr: null,
                characteristics: psec.characteristics
            };
        }
    }

    var symbol = nearestSymbolAt(address);
    var symbolText = symbol !== null
        ? symbol
        : name + "+0x" + rva.toString(16) + " (no symbol/export)";

    host.diagnostics.debugLog(
        "image  ", toHexAddress(address, digits), ": ", symbolText, "\n");
    host.diagnostics.debugLog(" module : ", name, "\n");
    host.diagnostics.debugLog(" image  : ", path || "-", "\n");

    if (moduleSize !== null) {
        host.diagnostics.debugLog(
            " range  : ", toHexAddress(base, digits), "..",
            toHexAddress(end, digits), " (0x",
            moduleSize.toString(16), ", ", formatHumanSize(moduleSize),
            ")\n");
    }

    host.diagnostics.debugLog(" rva    : 0x", rva.toString(16), "\n");

    if (section !== null) {
        var secText = " section: " + section.name +
            " " + toHexAddress(section.start, digits) +
            ".." + toHexAddress(section.end, digits) +
            " vsize " + (section.vsize !== null &&
                         section.vsize !== undefined
                ? "0x" + section.vsize.toString(16) : "-") +
            " raw " + (section.rawSize !== null &&
                       section.rawSize !== undefined
                ? "0x" + section.rawSize.toString(16) : "-") +
            " rawptr " + (section.rawPtr !== null &&
                          section.rawPtr !== undefined
                ? "0x" + section.rawPtr.toString(16) : "-") +
            " chars " + formatHexNumber(section.characteristics) +
            " " + peSectionProtection(section.characteristics);

        host.diagnostics.debugLog(secText, "\n");
    } else {
        host.diagnostics.debugLog(" section: -\n");
    }

    if (richModule !== null) {
        host.diagnostics.debugLog(
            " version: file ",
            richModule.fileVersion || "-",
            " product ", richModule.productVersion || "-",
            " flags ", formatHexNumber(richModule.fileFlags),
            " os ", formatHexNumber(richModule.fileOs),
            " type ", formatHexNumber(richModule.fileType),
            " subtype ", formatHexNumber(richModule.fileSubtype), "\n");

        if (richModule.pdbSig !== null) {
            host.diagnostics.debugLog(
                " pdb    : ", richModule.pdbSig,
                richModule.pdbGuid !== null ? " " + richModule.pdbGuid : "",
                richModule.pdbAge !== null
                    ? " age " + richModule.pdbAge : "",
                richModule.pdbTimestamp !== null
                    ? " timestamp " + formatHexNumber(richModule.pdbTimestamp)
                    : "",
                richModule.pdbPath !== null
                    ? " " + richModule.pdbPath : "", "\n");
        } else {
            host.diagnostics.debugLog(" pdb    : -\n");
        }

        if (richModule.symbolFile) {
            host.diagnostics.debugLog(
                " symbols: ", richModule.symbolFile, "\n");
        }

        host.diagnostics.debugLog(
            " pe     : machine ",
            formatHexNumber(richModule.peMachine),
            " subsystem ", formatHexNumber(richModule.peSubsystem),
            " entry ",
            richModule.entry !== null
                ? toHexAddress(richModule.entry, digits) : "-",
            " timestamp ", formatHexNumber(richModule.timestamp),
            " checksum ", formatHexNumber(richModule.checksum),
            " source ", richModule.source || "-", "\n");
    } else if (pe !== null) {
        host.diagnostics.debugLog(
            " pe     : machine ", formatHexNumber(pe.machine),
            " subsystem ", formatHexNumber(pe.subsystem),
            " timestamp ", formatHexNumber(pe.timestamp),
            " entry ", formatHexNumber(pe.entryRva), "\n");
    }
}

function reportKuserExtra(address, region, digits) {
    var base = region.base;
    var root = tryReadWideString(base.add(0x30), 260);
    var build = tryReadUint32(base.add(0x260));
    var product = tryReadUint32(base.add(0x264));
    var major = tryReadUint32(base.add(0x26c));
    var minor = tryReadUint32(base.add(0x270));
    var suite = tryReadUint32(base.add(0x2d0));
    var kd = tryReadUint8(base.add(0x2d4));
    var tick = formatUint64At(base.add(0x320));

    host.diagnostics.debugLog(
        "other " + toHexAddress(address, digits) + ": KUSER_SHARED_DATA", "\n");
    host.diagnostics.debugLog(
        " kuser: version " +
        (major === null ? "-" : (major + "." +
            (minor === null ? "-" : minor) +
            (build === null ? "" : "." + build))) +
        " product " + (product === null ? "-" : product) +
        " systemRoot \"" + (root === null ? "" : root) + "\"", "\n");
    host.diagnostics.debugLog(
        " kuser: tickCount " + (tick === null ? "-" : tick) +
        " suiteMask " + formatHexNumber(suite) +
        " kdDebuggerEnabled " + (kd === null ? "-" : kd), "\n");
}

function reportApiSetExtra(address, region, digits) {
    var base = region.base;
    var version = tryReadUint32(base);
    var size = tryReadUint32(base.add(4));
    var flags = tryReadUint32(base.add(8));
    var count = tryReadUint32(base.add(0x0c));
    var entryOffset = tryReadUint32(base.add(0x10));
    var hashOffset = tryReadUint32(base.add(0x14));
    var hashFactor = tryReadUint32(base.add(0x18));

    host.diagnostics.debugLog(
        "other " + toHexAddress(address, digits) + ": API_SET_NAMESPACE", "\n");
    host.diagnostics.debugLog(
        " apiSet: version " + (version === null ? "-" : version) +
        " size " + formatHexNumber(size) +
        " flags " + formatHexNumber(flags) +
        " count " + formatHexNumber(count) +
        " entryOffset " + formatHexNumber(entryOffset) +
        " hashOffset " + formatHexNumber(hashOffset) +
        " hashFactor " + formatHexNumber(hashFactor), "\n");
}

function reportRawBytesExtra(label, address, digits) {
    var bytes = readBytesAt(address, 16);

    host.diagnostics.debugLog(
        label + " " + toHexAddress(address, digits) + ": " +
        (bytes === null ? "unreadable" : formatBytesHexAscii(bytes)), "\n");
}

function findDumpInfoAnchor(address) {
    var pebRec = dumpInfoCache.peb;

    if (pebRec !== null) {
        if (pebRec.peb !== null &&
            compareAddress(pebRec.peb, address) === 0) {
            return "PEB";
        }

        if (pebRec.imageBase !== null &&
            compareAddress(pebRec.imageBase, address) === 0) {
            return "PEB.ImageBaseAddress";
        }

        if (pebRec.ldr !== null &&
            compareAddress(pebRec.ldr, address) === 0) {
            return "PEB.Ldr";
        }

        if (pebRec.processParameters !== null &&
            compareAddress(pebRec.processParameters, address) === 0) {
            return "PEB.ProcessParameters";
        }

        if (pebRec.processHeap !== null &&
            compareAddress(pebRec.processHeap, address) === 0) {
            return "PEB.ProcessHeap";
        }

        if (pebRec.apiSetMap !== null &&
            compareAddress(pebRec.apiSetMap, address) === 0) {
            return "PEB.ApiSetMap";
        }
    }

    var heaps = dumpInfoCache.heaps;

    if (heaps) {
        for (var hi = 0; hi < heaps.length; hi++) {
            if (heaps[hi].handle !== null &&
                compareAddress(heaps[hi].handle, address) === 0) {
                return "HEAP[" + hi + "]" +
                       (heaps[hi].isDefault ? " (default)" : "");
            }
        }
    }

    var threads = dumpInfoCache.threads;

    if (threads) {
        for (var ti = 0; ti < threads.length; ti++) {
            var th = threads[ti];
            var threadLabel = "~" + (th.dbgId || th.tid || "?");

            if (th.teb !== null &&
                compareAddress(th.teb, address) === 0) {
                return "TEB " + threadLabel;
            }

            if (th.stackStart !== null && th.stackSize !== null &&
                compareAddress(address, th.stackStart) >= 0 &&
                compareAddress(address,
                               th.stackStart.add(th.stackSize)) < 0) {
                return "saved stack " + threadLabel;
            }
        }
    }

    var modules = dumpInfoCache.modules;

    if (modules) {
        for (var mi = 0; mi < modules.length; mi++) {
            var mod = modules[mi];

            if (mod.base !== null &&
                compareAddress(mod.base, address) === 0) {
                return "module " + (mod.moduleName || "?") + " base";
            }
        }
    }

    return null;
}

function reportAnchorExtra(address, digits) {
    var anchor = findDumpInfoAnchor(address);

    if (anchor !== null) {
        host.diagnostics.debugLog(
            "anchor : ", anchor, " (", toHexAddress(address, digits),
            ")\n");
    }
}

function reportOtherExtra(address, region, digits) {
    reportAnchorExtra(address, digits);

    var detail = String(region.detail || "").toLowerCase();

    if (detail.indexOf("user shared data") >= 0) {
        reportKuserExtra(address, region, digits);
        return;
    }

    if (detail.indexOf("api set map") >= 0) {
        reportApiSetExtra(address, region, digits);
        return;
    }

    reportRawBytesExtra("other", address, digits);
}

function reportUnknownExtra(address, region, map, digits, allocation) {
    reportAnchorExtra(address, digits);

    // Если в уже собранной карте хипов нашлась аллокация (регион, который
    // !address не классифицировал как heap), сама строка аллокации уже
    // напечатана вызывающим; добавляем только метаданные кучи.
    if (allocation !== null) {
        if (heapMapCache !== null) {
            reportHeapPathExtra(
                address, region, map, digits,
                { base: "heap", pointerSize: getPointerSize() },
                heapMapCache, allocation);
        } else if (allocation.heap !== undefined) {
            host.diagnostics.debugLog(
                formatHeapMetadataLine(
                    allocation.heap, getPointerSize(), digits), "\n");
        }

        return;
    }

    var bytes = readBytesAt(address, 16);
    var hint = "";

    if (bytes !== null) {
        if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
            hint = " (MZ)";
        } else if (bytes.length >= 4 &&
                   bytes[0] === 0xee && bytes[1] === 0xff &&
                   bytes[2] === 0xfe && bytes[3] === 0xef) {
            hint = " (heap signature)";
        }
    }

    host.diagnostics.debugLog(
        "unknown " + toHexAddress(address, digits) + ": " +
        (bytes === null ? "unreadable" : formatBytesHexAscii(bytes)) +
        hint, "\n");
}

function parseHeapHandleFromDetail(detail) {
    var match = /Handle:\s*([0-9a-f]+)/i.exec(detail || "");

    if (!match) {
        return null;
    }

    try {
        return host.parseInt64(match[1], 16);
    } catch (error) {
        return null;
    }
}

function findDumpInfoModuleByAddress(address) {
    var modules = dumpInfoCache.modules;

    if (!modules) {
        return null;
    }

    for (var i = 0; i < modules.length; i++) {
        var mod = modules[i];

        if (mod.base !== null && mod.end !== null &&
            compareAddress(address, mod.base) >= 0 &&
            compareAddress(address, mod.end) < 0) {
            return mod;
        }
    }

    return null;
}

function nearestSymbolAt(address) {
    try {
        var output = host.namespace.Debugger.Utility.Control
            .ExecuteCommand("ln " + address.toString(16));

        for (var line of output) {
            var text = String(line).trim();

            if (!text || /^Exact matches:/i.test(text)) {
                continue;
            }

            var match = /[A-Za-z0-9_.$?@:<>~-]+![A-Za-z0-9_.$?@:<>~-]+(?:\+0x[0-9a-f]+)?/i
                .exec(text);

            if (match) {
                return match[0];
            }
        }
    } catch (error) {
        // символов/экспортов нет — останется module+offset
    }

    return null;
}

function formatCtxLine(ctx, digits) {
    if (ctx === null) {
        return null;
    }

    var ipText = "-";
    var spText = "-";
    var bpText = "-";

    if (ctx.ip && ctx.ip !== "-") {
        var ip64 = dumpInfoHexAddress(ctx.ip);
        ipText = ip64 !== null
            ? toHexAddress(ip64, digits)
            : "0x" + diTrimHex(ctx.ip);

        if (ip64 !== null) {
            var symbol = nearestSymbolAt(ip64);

            if (symbol !== null) {
                ipText += " (" + symbol + ")";
            }
        }
    }

    if (ctx.sp && ctx.sp !== "-") {
        var sp64 = dumpInfoHexAddress(ctx.sp);
        spText = sp64 !== null
            ? toHexAddress(sp64, digits) : "0x" + diTrimHex(ctx.sp);
    }

    if (ctx.bp && ctx.bp !== "-") {
        var bp64 = dumpInfoHexAddress(ctx.bp);
        bpText = bp64 !== null
            ? toHexAddress(bp64, digits) : "0x" + diTrimHex(ctx.bp);
    }

    var text = "ctx    : ip " + ipText + " sp " + spText + " bp " + bpText;

    if (ctx.flags && ctx.flags !== "-") {
        text += " flags 0x" + diTrimHex(ctx.flags);
    }

    return text;
}

function formatRegionDetails(address, region, map, digits) {
    if (region.allocBase !== undefined ||
        region.allocProtect !== undefined ||
        region.flags !== undefined) {
        var allocBaseText = "-";

        if (region.allocBase !== undefined && region.allocBase !== null) {
            allocBaseText = toHexAddress(region.allocBase, digits);
        }

        var allocProtectText = "-";

        if (region.allocProtect !== undefined &&
            region.allocProtect !== null) {
            allocProtectText = "0x" +
                region.allocProtect.toString(16);

            var pn = dumpInfoProtectName(region.allocProtect);

            if (pn !== "") {
                allocProtectText += " (" + pn + ")";
            }
        }

        var flagsText = "-";

        if (region.flags !== undefined && region.flags !== null) {
            flagsText = "0x" + region.flags.toString(16);

            var flagNames = diFlagNames(region.flags, "region");

            flagsText += flagNames.length > 0
                ? " (" + flagNames.join(", ") + ")"
                : " (none)";
        }

        host.diagnostics.debugLog(
            "region : alloc_base ", allocBaseText,
            " alloc_protect ", allocProtectText,
            " flags ", flagsText, "\n");
    }

    if (map && map.savedRanges) {
        for (var i = 0; i < map.savedRanges.length; i++) {
            var sr = map.savedRanges[i];

            if (compareAddress(address, sr.start) >= 0 &&
                compareAddress(address, sr.end) < 0) {
                host.diagnostics.debugLog(
                    "saved  : ", toHexAddress(sr.start, digits),
                    "..", toHexAddress(sr.end, digits),
                    " (+0x", addressDelta(address, sr.start).toString(16),
                    ")\n");
                break;
            }
        }
    }

    if (map && map.mapMode && map.mapMode !== "full") {
        host.diagnostics.debugLog(
            "map    : ", map.mapMode,
            map.mapMode === "limited" ? " (no MemoryInfoList)" : " (fallback)",
            "\n");
    }
}

function formatHeapXLine(heapAddress, pointerSize, digits) {
    var prefix = "heap " + toHexAddress(heapAddress, digits) + ":";

    try {
        var offsets = getHeapOffsets(pointerSize);
        var info = classifyHeap(heapAddress, offsets);

        if (info.kind === "segment_heap") {
            return prefix + " type segment_heap (walk not implemented)";
        }

        if (info.kind !== "heap") {
            return prefix + " type unknown" +
                   (info.marker === null
                       ? ""
                       : " marker " + formatHexNumber(info.marker));
        }

        var walkOffsets = getHeapWalkOffsets(pointerSize);
        var ctx = {
            heap: heapAddress,
            offsets: walkOffsets,
            is64: pointerSize === 8,
            format: getHeapFormat(pointerSize)
        };
        var encoding = readHeapEncoding(ctx);
        var lfhKey = pointerSize === getPointerSize() ? readLfhKey() : null;

        var text = prefix + " xorKey " +
            (encoding === null ? "unreadable" : encoding.keyHex) +
            " lfhKey " +
            (lfhKey === null ? "unreadable" : lfhKeyText(lfhKey));

        if (isProtectedHeap(heapAddress, info.kind, offsets)) {
            text += " protected";
        }

        return text;
    } catch (error) {
        return prefix + " unreadable";
    }
}

function formatHeapSegmentLine(segmentAddress, segmentBase, pointerSize,
                               digits) {
    var base = segmentBase;
    var first = null;
    var last = null;
    var pages = null;

    try {
        var offsets = getHeapWalkOffsets(pointerSize);

        if (base === null || base === undefined) {
            base = readPointerAt(segmentAddress.add(offsets.segmentBase));
        }

        pages = readUint32(segmentAddress.add(offsets.segmentPages));
        first = readPointerAt(segmentAddress.add(offsets.segmentFirst));
        last = readPointerAt(segmentAddress.add(offsets.segmentLast));
    } catch (error) {
        // часть полей заголовка сегмента недоступна — выводим "-"
    }

    var addressText = base !== null && base !== undefined
        ? toHexAddress(base, digits)
        : toHexAddress(segmentAddress, digits);

    return " segment " + addressText +
           ": range " +
           (first !== null ? toHexAddress(first, digits) : "-") + ".." +
           (last !== null ? toHexAddress(last, digits) : "-") +
           " pages " + (pages !== null ? pages.toString(16) : "-");
}

function findHeapEntryByAddress(heapMap, address) {
    var allocations = heapMap.allocations;

    for (var i = 0; i < allocations.length; i++) {
        var item = allocations[i];

        if (item.kind === "entry" &&
            compareAddress(item.address, address) === 0) {
            return item;
        }
    }

    return null;
}

function findLfhGridForAddress(heapMap, allocation) {
    var allocations = heapMap.allocations;

    for (var i = 0; i < allocations.length; i++) {
        var item = allocations[i];

        if (item.kind !== "lfhGrid" || item.size <= 0) {
            continue;
        }

        if (compareAddress(item.heap, allocation.heap) !== 0) {
            continue;
        }

        if (compareAddress(allocation.address, item.address) >= 0 &&
            compareAddress(allocation.address,
                           item.address.add(item.size)) < 0) {
            return item;
        }
    }

    return null;
}

function reportHeapPathExtra(address, region, map, digits, kindInfo,
                             heapMap, allocation) {
    var pointerSize = kindInfo.pointerSize;
    var heapAddress = allocation !== null ? allocation.heap : null;

    if (heapAddress === null) {
        heapAddress = parseHeapHandleFromDetail(region.detail);

        if (heapAddress === null) {
            heapAddress = region.base;
        }
    }

    host.diagnostics.debugLog(
        formatHeapXLine(heapAddress, pointerSize, digits), "\n");

    if (allocation === null || heapMap === null) {
        host.diagnostics.debugLog(
            " allocation: not found in heap cache\n");
        return;
    }

    if (allocation.kind === "virtual") {
        host.diagnostics.debugLog(
            " virtualBlock ", toHexAddress(allocation.address, digits),
            ": reserve 0x", allocation.reserve.toString(16),
            " commit 0x", allocation.commit.toString(16), "\n");
        return;
    }

    if (allocation.kind === "lfh") {
        var grid = findLfhGridForAddress(heapMap, allocation);

        if (grid === null) {
            host.diagnostics.debugLog(
                " lfhSubsegment: grid not found in heap cache\n");
            return;
        }

        var parentEntry = findHeapEntryByAddress(heapMap, grid.parent);

        if (parentEntry !== null) {
            host.diagnostics.debugLog(
                formatHeapSegmentLine(parentEntry.segment,
                                      parentEntry.segmentBase,
                                      pointerSize, digits), "\n");
        }

        var blockOffset = addressDelta(grid.address, grid.parent);
        host.diagnostics.debugLog(
            "   lfhSubsegment ", toHexAddress(grid.parent, digits),
            ": blockSize ", grid.step.toString(16),
            " blockCount ", grid.count.toString(16),
            " blockOffset ", blockOffset.toString(16), "\n");
        host.diagnostics.debugLog(
            "    lfhEntry ", toHexAddress(allocation.address, digits),
            ": index ", padField(3, allocation.index),
            " used ", padField(5, allocation.used),
            " (", hexField(2, allocation.unused), ")",
            allocation.busy ? " busy" : " free", "\n");
        return;
    }

    if (allocation.kind === "entry") {
        host.diagnostics.debugLog(
            formatHeapSegmentLine(allocation.segment,
                                  allocation.segmentBase,
                                  pointerSize, digits), "\n");
        host.diagnostics.debugLog(
            "  entry ", toHexAddress(allocation.address, digits), ": ",
            formatHeapEntryFields(allocation), "\n");
        return;
    }

    host.diagnostics.debugLog(
        " allocation: unsupported kind ", allocation.kind, "\n");
}

function formatHeapMetadataLine(heapAddress, pointerSize, digits) {
    var prefix = "heap " + toHexAddress(heapAddress, digits) + ":";

    try {
        var offsets = getHeapOffsets(pointerSize);
        var info = classifyHeap(heapAddress, offsets);

        if (info.kind === "segment_heap") {
            return prefix + " type segment_heap (walk not implemented)";
        }

        if (info.kind !== "heap") {
            return prefix + " type unknown" +
                   (info.marker === null
                       ? ""
                       : " marker " + formatHexNumber(info.marker));
        }

        var walkOffsets = getHeapWalkOffsets(pointerSize);
        var ctx = {
            heap: heapAddress,
            offsets: walkOffsets,
            is64: pointerSize === 8,
            format: getHeapFormat(pointerSize)
        };
        var encoding = readHeapEncoding(ctx);
        var lfhKey = pointerSize === getPointerSize() ? readLfhKey() : null;
        var segments = null;

        try {
            segments = collectHeapSegments(
                heapAddress, walkOffsets, null).length;
        } catch (error) {
            segments = null;
        }

        var text = prefix + " xorKey " +
            (encoding === null ? "unreadable" : encoding.keyHex) +
            " lfhKey " + (lfhKey === null ? "-" : lfhKeyText(lfhKey)) +
            (segments === null ? "" : " segments " + segments);

        if (isProtectedHeap(heapAddress, info.kind, offsets)) {
            text += " protected";
        }

        return text;
    } catch (error) {
        return prefix + " unreadable";
    }
}

function reportHeapExtra(address, region, map, digits, kindInfo, allocation) {
    var pointerSize = kindInfo.pointerSize;
    var heapAddress = allocation !== null ? allocation.heap : null;

    if (heapAddress === null) {
        heapAddress = parseHeapHandleFromDetail(region.detail);

        if (heapAddress === null) {
            heapAddress = region.base;
        }
    }

    host.diagnostics.debugLog(
        formatHeapMetadataLine(heapAddress, pointerSize, digits), "\n");
}

function reportMemoryExtra(address, region, map, digits) {
    var kindInfo = parseMemoryKindInfo(region.kind);
    var baseKind = kindInfo.base;
    var heapLike = baseKind === "heap" || baseKind === "pageheap" ||
                   baseKind === "segment_heap";
    var heapMap = heapMapCache;
    var allocation = null;

    formatRegionDetails(address, region, map, digits);

    // Кэш аллокаций нужен только heap-видам (лениво строится при
    // отсутствии); для остальных видов используется уже готовый кэш, если
    // он есть.
    if (heapMap !== null) {
        allocation = findHeapAllocation(heapMap, address);
    } else if (heapLike) {
        heapMap = getHeapMap(false);
        allocation = findHeapAllocation(heapMap, address);
    }

    if (heapLike) {
        reportHeapPathExtra(
            address, region, map, digits, kindInfo, heapMap, allocation);
    } else if (baseKind === "stack") {
        reportStackExtra(address, region, map, kindInfo.pointerSize, digits);
    } else if (baseKind === "teb") {
        reportTebExtra(address, region, kindInfo.pointerSize, digits);
    } else if (baseKind === "peb") {
        reportPebExtra(address, region, kindInfo.pointerSize, digits);
    } else if (baseKind === "image") {
        reportImageExtra(address, region, digits);
    } else if (baseKind === "other") {
        reportOtherExtra(address, region, digits);
    } else if (baseKind === "free") {
        return;
    } else if (baseKind === "clr") {
        host.diagnostics.debugLog("clr    : not parsed\n");
        reportRawBytesExtra("clr", address, digits);
    } else {
        reportUnknownExtra(address, region, map, digits, allocation);
    }
}

// Команда mem: карта памяти.
//   mem            — перестроить кэш и напечатать число регионов;
//   mem <address>  — регион, которому принадлежит адрес (из кэша);
//   mem -v <address> — регион + детальная информация по виду памяти;
//        кэш хипов при отсутствии строится, unknown уточняется как heap;
//   mem -v         — все регионы по одной строке (из кэша);
//   mem -v -flt    — только регионы перечисленных kind;
//   mem -stat      — общая статистика по памяти (из кэша);
//   mem -f         — принудительно перестроить кэш карты хипов.
function runMemoryMap(attrs, flags) {
    var verbose = !!(flags && flags.verbose);
    var statistics = !!(flags && flags.statistics);
    var forceHeap = !!(flags && flags.forceHeap);
    var kindFilter = flags && flags.kindFilter !== undefined
        ? flags.kindFilter
        : null;
    var hasAddress = attrs.address !== undefined;
    var map;

    if (forceHeap) {
        try {
            getHeapMap(true);
        } catch (error) {
            host.diagnostics.debugLog(
                "error: cannot build heap map: ", error.message, "\n");
            return;
        }
    }

    // -flt и режим детальной печати по адресу требуют достоверных типов
    // регионов: строим кэш хипов, если его нет, и уточняем unknown по нему.
    if (!forceHeap && (kindFilter !== null || (hasAddress && verbose))) {
        try {
            getHeapMap(false);
            applyHeapMapToMemoryMap();
        } catch (error) {
            host.diagnostics.debugLog(
                "error: cannot build heap map: ", error.message, "\n");
        }
    }

    try {
        // Без параметров команда явно перестраивает карту. -v, -stat и
        // <address> работают с кэшем; при его отсутствии карта строится
        // один раз.
        map = getMemoryMap(!hasAddress && !verbose && !statistics);
    } catch (error) {
        host.diagnostics.debugLog(
            "error: cannot build memory map: ", error.message, "\n");
        return;
    }

    if (hasAddress) {
        var region = findMemoryRegion(map, attrs.address);

        if (region !== null &&
            kindMatchesFilter(kindFilter, region.kind)) {
            // Строка региона из кэша карты памяти идёт первой для всех видов
            // памяти; -v добавляет детальную информацию после неё.
            host.diagnostics.debugLog(
                formatMemoryRegion(
                    region, map.addressWidth, map.sizeWidth, false), "\n");

            if (verbose) {
                try {
                    reportMemoryExtra(
                        attrs.address, region, map, getPointerSize() * 2);
                } catch (error) {
                    host.diagnostics.debugLog(
                        "error: cannot read memory details: ",
                        error.message, "\n");
                }
            }
        }

        if (statistics) {
            printMemoryStats(map, kindFilter);
        }

        return;
    }

    if (verbose) {
        for (var i = 0; i < map.regions.length; i++) {
            if (!kindMatchesFilter(kindFilter, map.regions[i].kind)) {
                continue;
            }

            host.diagnostics.debugLog(
                formatMemoryRegion(
                    map.regions[i], map.addressWidth, map.sizeWidth), "\n");
        }

        if (statistics) {
            printMemoryStats(map, kindFilter);
        }

        return;
    }

    if (statistics) {
        printMemoryStats(map, kindFilter);
        return;
    }

    var regionCount = 0;

    for (var r = 0; r < map.regions.length; r++) {
        if (kindMatchesFilter(kindFilter, map.regions[r].kind)) {
            regionCount++;
        }
    }

    host.diagnostics.debugLog(
        "regions: ", formatCount(regionCount), "\n");
}

// Приводит разобранный -r (или его отсутствие) к началу и исключающей
// границе кандидатов: start <= адрес_кандидата < limitEnd.
// Для L?N длина — N элементов ширины поиска; для A B — B - A + 1 байт.
function resolveSearchRange(range, width, pointerSize) {
    if (!range) {
        var fullEnd = pointerSize === 8
            ? host.parseInt64("800000000000", 16)
            : host.parseInt64("100000000", 16);
        var zero = host.parseInt64("0", 16);

        return {
            start: zero,
            limitEnd: fullEnd,
            length: addressDelta(fullEnd, zero),
            whole: true
        };
    }

    if (range.count !== undefined) {
        var length = range.count * width;

        if (!isFinite(length) || length < 0) {
            throw new Error("invalid range length");
        }

        return {
            start: range.start,
            limitEnd: range.start.add(length),
            length: length,
            whole: false
        };
    }

    return {
        start: range.start,
        limitEnd: range.end.add(1),
        length: addressDelta(range.end, range.start) + 1,
        whole: false
    };
}

function runS(attrs, flags) {
    var pointerSize = getPointerSize();
    var digits = pointerSize * 2;
    var widthCount = 0;

    if (flags && flags.word) {
        widthCount++;
    }

    if (flags && flags.dword) {
        widthCount++;
    }

    if (flags && flags.qword) {
        widthCount++;
    }

    if (widthCount > 1) {
        host.diagnostics.debugLog(
            "error: only one of -w, -d, -q may be specified\n");
        return;
    }

    var width = 1;

    if (flags && flags.word) {
        width = 2;
    } else if (flags && flags.dword) {
        width = 4;
    } else if (flags && flags.qword) {
        width = 8;
    }

    var limit = flags && flags.limit !== undefined ? flags.limit : null;
    var command = flags && flags.command ? flags.command : null;
    var kindFilter = flags && flags.kindFilter !== undefined
        ? flags.kindFilter
        : null;
    // -v включает вывод kind после найденного адреса.
    var showKind = !!(flags && flags.verbose);
    var pattern;
    var search;

    try {
        pattern = parseSearchValue(attrs.value, width);
        search = resolveSearchRange(
            flags && flags.range ? flags.range : null, width, pointerSize);
    } catch (error) {
        host.diagnostics.debugLog("error: ", error.message, "\n");
        return;
    }

    if (search.length === 0) {
        return;
    }

    var found = 0;
    var state = { stop: false };
    var chunkElems = Math.max(1, Math.floor(SEARCH_CHUNK_BYTES / width));
    var leafElems = Math.max(1, Math.floor(SEARCH_LEAF_BYTES / width));
    var kindMapLoaded = false;
    var kindMap = null;

    // Режимы s -v и s -flt: кэш карты хипов должен существовать (строим,
    // если его нет), а unknown-регионы карты памяти уточняются по нему до
    // первого вывода/фильтрации kind.
    if (showKind || kindFilter !== null) {
        kindMapLoaded = true;

        try {
            getHeapMap(false);
        } catch (error) {
            // карта хипов недоступна — kind останется из карты памяти
        }

        try {
            kindMap = getMemoryMap(false);
            applyHeapMapToMemoryMap();
        } catch (error) {
            kindMap = null;
        }
    }

    // kind региона из карты памяти; ошибка построения не ломает поиск
    // (kind "-").
    function regionKind(address) {
        if (!kindMapLoaded) {
            kindMapLoaded = true;

            try {
                kindMap = getMemoryMap(false);
            } catch (error) {
                kindMap = null;
            }
        }

        if (kindMap === null) {
            return "-";
        }

        var region = findMemoryRegion(kindMap, address);

        if (region === null || !region.kind) {
            return "-";
        }

        return normalizeMemoryKind(region.kind);
    }

    function allowsHit(address) {
        if (kindFilter === null) {
            return true;
        }

        return kindMatchesFilter(kindFilter, regionKind(address));
    }

    function reportHit(address) {
        if (!allowsHit(address)) {
            return;
        }

        var hex = toHexAddress(address, digits);
        var column = hex;

        if (showKind) {
            var kind = regionKind(address);

            // Без -c выравнивать нечего: печатаем kind сразу после адреса.
            // С -c колонка kind фиксированной ширины (как в mem -v), иначе
            // при разных kind (heap/stack/unknown/...) "|" и продолжения
            // команды разъезжались бы.
            column += " " + (command
                ? padLeftText(kind, MEMORY_MAP_KIND_WIDTH)
                : kind);
        }

        if (command) {
            host.diagnostics.debugLog(column, " | ");
            var filler = spaces(column.length + 1) + "| ";
            var printed = executeForNode(command, hex, filler);

            if (printed === 0) {
                host.diagnostics.debugLog("\n");
            }
        } else {
            host.diagnostics.debugLog(column, "\n");
        }

        found++;

        if (limit !== null && found >= limit) {
            state.stop = true;
        }
    }

    // Просматривает прочитанные элементы и вызывает onHit для совпадений.
    // onHit возвращает true, если пора остановиться.
    function visitValues(address, values, elems, onHit) {
        if (width === 8) {
            for (var i = 0; i < elems; i++) {
                var lo = heapValue(values[i * 2]) >>> 0;
                var hi = heapValue(values[i * 2 + 1]) >>> 0;

                if (lo === pattern.low && hi === pattern.high &&
                    onHit(address.add(i * 8))) {
                    return true;
                }
            }

            return false;
        }

        for (var j = 0; j < elems; j++) {
            var got = heapValue(values[j]);
            var matched;

            if (width === 4) {
                matched = (got >>> 0) === pattern.low;
            } else if (width === 2) {
                matched = (got & 0xffff) === pattern.low;
            } else {
                matched = (got & 0xff) === pattern.low;
            }

            if (matched && onHit(address.add(j * width))) {
                return true;
            }
        }

        return false;
    }

    function readElements(address, elems) {
        var needed = width === 8 ? elems * 2 : elems;
        var elemSize = width === 8 ? 4 : width;
        var values = null;

        try {
            values = host.memory.readMemoryValues(address, needed, elemSize);
        } catch (error) {
            values = null;
        }

        return values && values.length >= needed ? values : null;
    }

    // Небольшой явный диапазон читаем напрямую, без !address. Совпадения
    // сначала копятся в массиве: если чтение где-то не удалось (дырка в
    // дампе, страница вне дампа), ничего не печатаем и уходим на путь с
    // картой регионов — так вывод не задваивается и не теряются попадания
    // в читаемой части невыровненного куска.
    function tryDirectSearch() {
        var hits = [];
        var enough = false;

        function collect(address) {
            if (!allowsHit(address)) {
                return false;
            }

            hits.push(address);

            if (limit !== null && hits.length >= limit) {
                enough = true;
                return true;
            }

            return false;
        }

        var remaining = Math.ceil(search.length / width);
        var address = search.start;

        while (remaining > 0 && !enough) {
            var elems = remaining < chunkElems ? remaining : chunkElems;
            var values = readElements(address, elems);

            if (values === null) {
                return false;
            }

            if (visitValues(address, values, elems, collect)) {
                enough = true;
            }

            address = address.add(elems * width);
            remaining -= elems;
        }

        for (var i = 0; i < hits.length && !state.stop; i++) {
            reportHit(hits[i]);
        }

        return true;
    }

    // Читает блок элементов одним вызовом на пути с картой регионов. Если
    // чтение всё же не удалось, блок дробится пополам; на листе
    // фиксированного размера нечитаемый кусок просто пропускается.
    function scanBlock(address, elems) {
        if (state.stop || elems <= 0) {
            return;
        }

        var values = readElements(address, elems);

        if (values !== null) {
            visitValues(address, values, elems, function (hit) {
                reportHit(hit);
                return state.stop;
            });
            return;
        }

        if (elems <= leafElems) {
            return;
        }

        var half = Math.floor(elems / 2);

        scanBlock(address, half);

        if (!state.stop) {
            scanBlock(address.add(half * width), elems - half);
        }
    }

    // Ищет кандидатов в читаемом регионе [regionStart, regionEnd).
    // Кандидат обязан начинаться внутри диапазона и целиком лежать в
    // регионе; шаг и выравнивание — от search.start.
    function scanRegion(regionStart, regionEnd) {
        if (state.stop || compareAddress(regionEnd, regionStart) <= 0) {
            return;
        }

        if (addressDelta(regionEnd, regionStart) < width) {
            return;
        }

        var lower = compareAddress(regionStart, search.start) > 0
            ? regionStart
            : search.start;
        var upper = compareAddress(regionEnd, search.limitEnd) < 0
            ? regionEnd
            : search.limitEnd;

        if (compareAddress(upper, lower) <= 0) {
            return;
        }

        var upperLast = upper.subtract(1);
        var regionLast = regionEnd.subtract(width);
        var last = compareAddress(upperLast, regionLast) < 0
            ? upperLast
            : regionLast;

        if (compareAddress(last, lower) < 0) {
            return;
        }

        var mask = width - 1;
        var delta = ((search.start.getLowPart() - lower.getLowPart()) & mask) >>> 0;
        var first = lower.add(delta);

        if (compareAddress(first, last) > 0) {
            return;
        }

        var count = Math.floor(addressDelta(last, first) / width) + 1;
        var remaining = count;
        var address = first;

        while (remaining > 0 && !state.stop) {
            var elems = remaining < chunkElems ? remaining : chunkElems;

            scanBlock(address, elems);

            address = address.add(elems * width);
            remaining -= elems;
        }
    }

    // Маленький явный диапазон сначала читаем напрямую, не платя за карту
    // памяти. Большой диапазон и поиск без -r: один раз берём читаемые
    // регионы из !address и ищем только в них.
    if (!search.whole && search.length <= SEARCH_DIRECT_LIMIT &&
        tryDirectSearch()) {
        return;
    }

    var regions;

    try {
        regions = readReadableRegions();
    } catch (error) {
        host.diagnostics.debugLog(
            "error: cannot enumerate memory: ", error.message, "\n");
        return;
    }

    for (var r = 0; r < regions.length && !state.stop; r++) {
        scanRegion(regions[r].start, regions[r].end);
    }
}
