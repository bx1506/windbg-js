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
//   dx @$scriptContents.cmd("heap 01526000 -a")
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
//   -v — подробный разбор: сегменты, блоки, LFH-блоки, виртуальные блоки,
//        незакоммиченные диапазоны, LFHKey и параметры кодирования.
//        Без адреса -v разбирает все хипы подряд.
//   -a — добавляет построчный вывод блоков и LFH-блоков.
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
        usage: 'heap [addr] [-a] [-v] [-n count]',
        flags: {
            '-v': 'verbose',
            '-a': 'details',
            '-n': { name: 'limit', parse: parseLimit }
        },
        attrs: [
            { name: 'address', parse: parseAddress, required: false }
        ],
        run: runHeap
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

        flags[entry.name] = entry.parse
            ? entry.parse(raw[i + 1])
            : String(raw[i + 1]);
        i++;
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

    return (BigInt(value.getHighPart()) << BIGINT_32) |
           BigInt(value.getLowPart());
}

function spaces(count) {
    return " ".repeat(count);
}

// Размер указателя цели: 4 для x86, 8 для x64.
// Свойство есть и в WinDbg из Store, и в cdb/windbg из Windows SDK.
function getPointerSize() {
    return host.currentSession.Attributes.Machine.PointerSize;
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

// Читает Uint4B. Значение помещается в Number, поэтому приведение безопасно.
function readUint32(address) {
    var values = host.memory.readMemoryValues(address, 1, 4);

    if (!values || values.length === 0) {
        throw new Error("cannot read uint32 at " + address.toString(16));
    }

    var value = values[0];
    return typeof value === "number" ? value : value.getLowPart();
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
    return evaluateAddress("@$peb");
}

// Смещения полей ntdll для разбора хипов.
// Берутся из типов ntdll; если символов нет — значения по умолчанию для
// текущей разрядности.
function getHeapOffsets(pointerSize) {
    var x64 = pointerSize === 8;

    var offsets = {
        // _PEB
        numberOfHeaps: x64 ? 0xe8 : 0x88,
        maximumNumberOfHeaps: x64 ? 0xec : 0x8c,
        processHeaps: x64 ? 0xf0 : 0x90,
        // _HEAP
        heapSignature: x64 ? 0x98 : 0x60,
        heapSegmentSignature: x64 ? 0x10 : 0x08,
        heapListEntry: x64 ? 0x188 : 0xdc,
        heapReadOnly: x64 ? 0x233 : 0x20d,
        // _SEGMENT_HEAP
        segmentSignature: x64 ? 0x10 : 0x08,
        segmentInternalFlags: x64 ? 0x1e : 0x16,
        segmentListEntry: x64 ? 0x38 : 0x24
    };

    function useField(type, field, name) {
        if (type && type.fields && type.fields[field]) {
            offsets[name] = type.fields[field].offset.getLowPart();
        }
    }

    try {
        var pebType = host.getModuleType("ntdll", "_PEB");
        useField(pebType, "NumberOfHeaps", "numberOfHeaps");
        useField(pebType, "MaximumNumberOfHeaps", "maximumNumberOfHeaps");
        useField(pebType, "ProcessHeaps", "processHeaps");
    } catch (error) {
        // символов ntdll нет — остаются значения по умолчанию
    }

    try {
        var heapType = host.getModuleType("ntdll", "_HEAP");
        useField(heapType, "Signature", "heapSignature");
        useField(heapType, "SegmentSignature", "heapSegmentSignature");
        useField(heapType, "UserContext", "heapListEntry");
        useField(heapType, "ReadOnly", "heapReadOnly");
    } catch (error) {
        // символов ntdll нет — остаются значения по умолчанию
    }

    try {
        var segmentType = host.getModuleType("ntdll", "_SEGMENT_HEAP");
        useField(segmentType, "Signature", "segmentSignature");
        useField(segmentType, "InternalFlags", "segmentInternalFlags");
        useField(segmentType, "UserContext", "segmentListEntry");
    } catch (error) {
        // символов ntdll нет — остаются значения по умолчанию
    }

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
        return { kind: "segment", marker: marker };
    }

    return { kind: "unknown", marker: marker };
}

// Признак protected-кучи, как в RtlpHeapIsProtected: у классического _HEAP
// флаг лежит в байте +0x233, у _SEGMENT_HEAP — бит 1 word +0x1E.
function isProtectedHeap(address, kind, offsets) {
    if (kind === "segment") {
        var flags = host.memory.readMemoryValues(
            address.add(offsets.segmentInternalFlags), 1, 2)[0];
        var value = typeof flags === "number" ? flags : flags.getLowPart();
        return (value >> 1) & 1;
    }

    var value2 = host.memory.readMemoryValues(
        address.add(offsets.heapReadOnly), 1, 1)[0];

    return (typeof value2 === "number" ? value2 : value2.getLowPart()) & 1;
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
        var text = value.toString(16).toLowerCase();
        while (text.length < digits) {
            text = "0" + text;
        }
        return text;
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

    while (count < 1000000 && !stop) {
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
        var text = value.toString(16).toLowerCase();
        while (text.length < digits) {
            text = "0" + text;
        }
        return text;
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

    var ll = left.getLowPart();
    var rl = right.getLowPart();

    if (ll === rl) {
        return 0;
    }

    return ll < rl ? -1 : 1;
}

function isNullAddress(value) {
    return value.getHighPart() === 0 && value.getLowPart() === 0;
}

// Смещения полей для обхода. Берутся из типов ntdll, при отсутствии
// символов остаются значения для текущей разрядности.
function getHeapWalkOffsets(pointerSize) {
    var x64 = pointerSize === 8;

    var offsets = {
        encodeFlagMask: x64 ? 0x07c : 0x04c,
        encoding: x64 ? 0x080 : 0x050,
        segmentList: x64 ? 0x120 : 0x0a4,
        virtualAllocdBlocks: x64 ? 0x110 : 0x09c,
        ucrList: x64 ? 0x0f0 : 0x08c,
        frontEndHeap: x64 ? 0x198 : 0x0e4,
        frontEndHeapType: x64 ? 0x1a2 : 0x0ea,
        totalFreeSize: x64 ? 0x0c0 : 0x084,

        segmentLink: x64 ? 0x018 : 0x010,
        segmentBase: x64 ? 0x030 : 0x01c,
        segmentPages: x64 ? 0x038 : 0x020,
        segmentFirst: x64 ? 0x040 : 0x024,
        segmentLast: x64 ? 0x048 : 0x028,

        vaCommit: x64 ? 0x020 : 0x010,
        vaReserve: x64 ? 0x028 : 0x014,

        ucrAddress: x64 ? 0x020 : 0x010,
        ucrSize: x64 ? 0x028 : 0x014,

        lfhBuckets: x64 ? 0x1c0 : 0x180,
        lfhAvailable: x64 ? 0x018 : 0x014,
        lfhFull: x64 ? 0x028 : 0x01c,
        lfhBlockSize: x64 ? 0x028 : 0x01c,
        lfhFreeCount: x64 ? 0x020 : 0x014,
        lfhBlockCount: x64 ? 0x022 : 0x016
    };

    function useField(type, field, name) {
        if (type && type.fields && type.fields[field]) {
            offsets[name] = type.fields[field].offset.getLowPart();
        }
    }

    try {
        var heapType = host.getModuleType("ntdll", "_HEAP");
        useField(heapType, "EncodeFlagMask", "encodeFlagMask");
        useField(heapType, "Encoding", "encoding");
        useField(heapType, "SegmentList", "segmentList");
        useField(heapType, "VirtualAllocdBlocks", "virtualAllocdBlocks");
        useField(heapType, "UCRList", "ucrList");
        useField(heapType, "FrontEndHeap", "frontEndHeap");
        useField(heapType, "FrontEndHeapType", "frontEndHeapType");
        useField(heapType, "TotalFreeSize", "totalFreeSize");
    } catch (error) {
        // символов ntdll нет — остаются значения по умолчанию
    }

    try {
        var segmentType = host.getModuleType("ntdll", "_HEAP_SEGMENT");
        useField(segmentType, "SegmentListEntry", "segmentLink");
        useField(segmentType, "BaseAddress", "segmentBase");
        useField(segmentType, "NumberOfPages", "segmentPages");
        useField(segmentType, "FirstEntry", "segmentFirst");
        useField(segmentType, "LastValidEntry", "segmentLast");
    } catch (error) {
        // символов ntdll нет — остаются значения по умолчанию
    }

    try {
        var vaType = host.getModuleType("ntdll", "_HEAP_VIRTUAL_ALLOC_ENTRY");
        useField(vaType, "CommitSize", "vaCommit");
        useField(vaType, "ReserveSize", "vaReserve");
    } catch (error) {
        // символов ntdll нет — остаются значения по умолчанию
    }

    try {
        var ucrType = host.getModuleType("ntdll", "_HEAP_UCR_DESCRIPTOR");
        useField(ucrType, "Address", "ucrAddress");
        useField(ucrType, "Size", "ucrSize");
    } catch (error) {
        // символов ntdll нет — остаются значения по умолчанию
    }

    try {
        var lfhType = host.getModuleType("ntdll", "_HEAP_LFH_CONTEXT");
        useField(lfhType, "Buckets", "lfhBuckets");
    } catch (error) {
        // символов ntdll нет — остаются значения по умолчанию
    }

    return offsets;
}

// LFH-ключ процесса: ntdll!RtlpLFHKey.
function readLfhKey() {
    var address = tryEvaluateAddress("ntdll!RtlpLFHKey");

    if (address === null) {
        return null;
    }

    try {
        return heapValue(host.memory.readMemoryValues(address, 1, 4)[0]);
    } catch (error) {
        return null;
    }
}

// Кодировщик заголовков: EncodeFlagMask и Encoding из _HEAP.
function readHeapEncoding(heap, offsets, is64) {
    try {
        var mask = readUint32(heap.add(offsets.encodeFlagMask));
        var at = heap.add(offsets.encoding);
        var words = host.memory.readMemoryValues(at, is64 ? 4 : 2, 4);

        if (!words || words.length < (is64 ? 4 : 2)) {
            return null;
        }

        return {
            encodeFlagMask: mask,
            size: heapValue(is64 ? words[2] : words[0]) & 0xffff,
            previousSize: heapValue(is64 ? words[3] : words[1]) & 0xffff,
            // Флаги кодировщика лежат в байте +2/_HEAP_ENTRY (второй dword).
            flags: is64 ? ((heapValue(words[2]) >>> 16) & 0xff)
                        : ((heapValue(words[0]) >>> 16) & 0xff)
        };
    } catch (error) {
        return null;
    }
}

// Декодирует заголовок блока.
// x64: заголовок 16 байт (Size/Flags в +8, PreviousSize/Unused в +12),
//      размеры в 16-байтных единицах.
// x86: заголовок 8 байт (Size/Flags в +0, PreviousSize/Unused в +4),
//      размеры в 8-байтных единицах (Granularity = 8).
//
// Помимо размеров кодируются и флаги: дизасм RtlpWalkHeap делает
//   shr eax,14h / and al,[rbx+8Ah] / xor al,[rbp+0Ah]
// то есть Flags ^= (EncodeFlagMask >> 20) & Encoding.Flags.
function decodeHeapEntry(entryAddress, encoding, is64) {
    var words = host.memory.readMemoryValues(entryAddress, is64 ? 4 : 2, 4);

    if (!words || words.length < (is64 ? 4 : 2)) {
        throw new Error("cannot read entry at " + entryAddress.toString(16));
    }

    var raw = heapValue(is64 ? words[2] : words[0]);
    var tail = heapValue(is64 ? words[3] : words[1]);

    var unit = is64 ? 16 : 8;
    var sizeUnits = raw & 0xffff;
    var flags = (raw >>> 16) & 0xff;
    var prevUnits = tail & 0xffff;
    var unused = (tail >>> 24) & 0xff;

    if (encoding && (raw & encoding.encodeFlagMask) !== 0) {
        sizeUnits = (sizeUnits ^ encoding.size) & 0xffff;
        prevUnits = (prevUnits ^ encoding.previousSize) & 0xffff;
        flags = (flags ^ encoding.flags) & 0xff;
    }

    return {
        size: sizeUnits * unit,
        prev: prevUnits * unit,
        flags: flags,
        unused: unused,
        busy: (flags & 1) !== 0,
        lfh: (unused & 0x80) !== 0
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

function findUncommittedRange(ranges, address) {
    for (var i = 0; i < ranges.length; i++) {
        if (compareAddress(address, ranges[i].start) >= 0 &&
            compareAddress(address, ranges[i].end) < 0) {
            return ranges[i];
        }
    }

    return null;
}

// Обход блоков одного сегмента. Ошибки целостности копятся в stats.
function walkSegmentEntries(segment, offsets, encoding, ranges,
                            options, digits, report) {
    var stats = { blocks: 0, busy: 0, free: 0, lfh: 0, broken: 0,
                  lfhBlocks: 0, lfhBusy: 0, lfhFree: 0 };
    var is64 = getPointerSize() === 8;
    var base;
    var pages;
    var first;
    var last;

    try {
        base = readPointerAt(segment.add(offsets.segmentBase));
        pages = readUint32(segment.add(offsets.segmentPages));
        first = readPointerAt(segment.add(offsets.segmentFirst));
        last = readPointerAt(segment.add(offsets.segmentLast));
    } catch (error) {
        report("    segment " + toHexAddress(segment, digits) +
               ": cannot read header");
        stats.broken++;
        return stats;
    }

    report("    segment " + toHexAddress(base, digits) +
           ": pages=" + pages + ", entries " +
           toHexAddress(first, digits) + ".." +
           toHexAddress(last, digits));

    var current = first;
    var prevSize = -1;
    var seen = new Set();

    while (compareAddress(current, last) < 0) {
        var key = addressKey(current);

        if (seen.has(key)) {
            report("      loop at " + toHexAddress(current, digits));
            stats.broken++;
            break;
        }

        seen.add(key);

        var gap = findUncommittedRange(ranges, current);

        if (gap !== null) {
            report("      uncommitted " + toHexAddress(current, digits) +
                   ".." + toHexAddress(gap.end, digits) +
                   ", skipped 0x" + gap.size.toString(16));
            current = gap.end;
            prevSize = -1;
            continue;
        }

        var decoded;

        try {
            decoded = decodeHeapEntry(current, encoding, is64);
        } catch (error) {
            report("      cannot read entry at " +
                   toHexAddress(current, digits));
            stats.broken++;
            break;
        }

        if (decoded.size === 0) {
            report("      zero size at " + toHexAddress(current, digits));
            stats.broken++;
            break;
        }

        // Цепочка размеров: PreviousSize блока обязан совпасть с Size
        // предыдущего блока. Расхождение — признак повреждения кучи.
        if (prevSize >= 0 && decoded.prev !== prevSize) {
            report("      broken prev at " + toHexAddress(current, digits) +
                   ": 0x" + decoded.prev.toString(16) +
                   ", expected 0x" + prevSize.toString(16));
            stats.broken++;
        }

        var next = current.add(decoded.size);

        if (compareAddress(next, last) > 0) {
            report("      block at " + toHexAddress(current, digits) +
                   " overruns segment end by 0x" +
                   next.subtract(last).toString(16));
            stats.broken++;
            break;
        }

        if (decoded.busy) {
            stats.busy++;
        } else {
            stats.free++;
        }

        if (decoded.lfh) {
            stats.lfh++;
        }

        if (options.detail) {
            report("      " + toHexAddress(current, digits) + ": " +
                   (decoded.busy ? "busy" : "free") +
                   " size=0x" + decoded.size.toString(16) +
                   " prev=0x" + decoded.prev.toString(16) +
                   " flags=0x" + decoded.flags.toString(16) +
                   " unused=0x" + decoded.unused.toString(16) +
                   (isLfhInternalBlock(decoded) ? " internal" : ""));
        }

        // Внутри internal-блока лежат LFH-аллокации: они не входят
        // в цепочку блоков, поэтому обходим их отдельно.
        if (isLfhInternalBlock(decoded)) {
            var lfhStats = walkLfhSubsegment(
                current, decoded.size, digits, report);

            stats.lfhBlocks += lfhStats.blocks;
            stats.lfhBusy += lfhStats.busy;
            stats.lfhFree += lfhStats.free;
            stats.broken += lfhStats.broken;
        }

        prevSize = decoded.size;
        stats.blocks++;
        current = next;

        if (stats.blocks > 0x100000) {
            report("      too many blocks, stop");
            stats.broken++;
            break;
        }
    }

    return stats;
}

// LFH-блоки внутри "internal"-блока.
//
// LFH-аллокации не лежат отдельными блоками цепочки: они размещены внутри
// обычного блока, у которого в Flags выставлен бит 0x08. Такой блок
// называется внутренним (internal) и содержит подсегмент LFH:
//
//   block + 0x30 (x64) / +0x1C (x86)  Uint2  количество LFH-блоков;
//   block + 0x50 (x64) / +0x28 (x86)  первый LFH-блок;
//   шаг между блоками равен размеру LFH-блока.
//
// Смещения заголовка подсегмента кратны разрядности: на x86 заголовок
// блока занимает 8 байт, поэтому подсегмент начинается на 8 байт позже
// начала блока, а поля структуры сдвинуты на 8 относительно x64.
//
// Состояние LFH-блока хранится в последнем байте заголовка (UnusedBytes):
// x64 +0x0F, x86 +0x07. Бит 0x80 означает, что блок существует;
// младшие 6 бит — UnusedBytes, блок занят, если они не нулевые
// (дизасм RtlpWalkLFHBlock: test al,3Fh / je -> свободный блок).
// Размер занятого блока = blockSize - UnusedBytes.
var LFH_INTERNAL_FLAG = 0x08;

// Признак внутреннего блока, содержащего LFH-подсегмент.
function isLfhInternalBlock(decoded) {
    return (decoded.flags & LFH_INTERNAL_FLAG) !== 0;
}

// Обходит LFH-блоки внутри internal-блока и печатает их.
function walkLfhSubsegment(block, blockSize, digits, report) {
    var result = { blocks: 0, busy: 0, free: 0, broken: 0 };
    var x64 = getPointerSize() === 8;
    var countOffset = x64 ? 0x30 : 0x1c;
    var headerOffset = x64 ? 0x50 : 0x28;
    var stateOffset = x64 ? 0x0f : 0x07;
    var count;

    try {
        count = readUint32(block.add(countOffset)) & 0xffff;
    } catch (error) {
        report("        lfh: cannot read block count");
        result.broken++;
        return result;
    }

    if (count === 0) {
        return result;
    }

    // Настоящий подсегмент начинается с блока, у которого выставлен бит
    // 0x80 в байте состояния. Иначе internal-блок занят чем-то другим.
    var firstState;

    try {
        firstState = heapValue(host.memory.readMemoryValues(
            block.add(headerOffset).add(stateOffset), 1, 1)[0]);
    } catch (error) {
        return result;
    }

    if ((firstState & 0x80) === 0) {
        return result;
    }

    if (count > 0x1000) {
        report("        lfh: invalid block count " + count);
        result.broken++;
        return result;
    }

    // Размер LFH-блока: (blockSize - headerOffset) / count, округление вниз
    // до гранулярности кучи (16 байт на x64, 8 на x86). Формула проверена
    // на всех подсегментах дампов 26100 и 17763.
    var granularity = x64 ? 0x10 : 0x08;
    var available = blockSize - headerOffset;

    if (available < granularity) {
        return result;
    }

    var step = available / count;

    if (step < granularity) {
        // Блок занят заголовком подсегмента, собственных LFH-блоков нет.
        return result;
    }

    step = Math.floor(step / granularity) * granularity;

    if (step === 0) {
        step = granularity;
    }

    report("        lfh: blockSize=0x" + step.toString(16) +
           " blockCount=" + count +
           " blockOffset=0x" + headerOffset.toString(16));

    var entry = block.add(headerOffset);
    var end = block.add(blockSize);
    var index = 0;

    while (compareAddress(entry, end) < 0 && index < count) {
        var state;

        try {
            state = heapValue(host.memory.readMemoryValues(
                entry.add(stateOffset), 1, 1)[0]);
        } catch (error) {
            report("        lfh entry " + toHexAddress(entry, digits) +
                   ": cannot read");
            result.broken++;
            break;
        }

        if ((state & 0x80) === 0) {
            break;
        }

        var unused = state & 0x3f;
        var busy = unused !== 0;

        if (busy) {
            result.busy++;
        } else {
            result.free++;
        }

        result.blocks++;
        report("        lfh entry " + toHexAddress(entry, digits) +
               " index=" + (index < 0x10 ? "0" : "") + index.toString(16) +
               " " + (busy ? "busy" : "free") +
               " unused=0x" + unused.toString(16));

        entry = entry.add(step);
        index++;
    }

    return result;
}

// LFH-подсегменты: бакеты 0..127 в _HEAP_LFH_CONTEXT.
function walkLfhBuckets(heap, offsets, options, digits, report) {
    var result = { buckets: 0, subsegments: 0, blocks: 0, free: 0 };
    var context;

    try {
        context = readPointerAt(heap.add(offsets.frontEndHeap));
    } catch (error) {
        return result;
    }

    if (isNullAddress(context)) {
        return result;
    }

    var pointerSize = getPointerSize();

    for (var index = 0; index < 128; index++) {
        var bucket;

        try {
            bucket = readPointerAt(context.add(
                offsets.lfhBuckets + index * pointerSize));
        } catch (error) {
            continue;
        }

        if (isNullAddress(bucket)) {
            continue;
        }

        var subsegments;

        try {
            subsegments = collectList(
                bucket.add(offsets.lfhAvailable),
                offsets.lfhAvailable, 0x1000).concat(collectList(
                    bucket.add(offsets.lfhFull),
                    offsets.lfhFull, 0x1000));
        } catch (error) {
            continue;
        }

        if (subsegments.length === 0) {
            continue;
        }

        result.buckets++;

        for (var i = 0; i < subsegments.length; i++) {
            var subsegment = subsegments[i];
            var blockSize;
            var blockCount;
            var freeCount;

            try {
                blockSize = readUint32(
                    subsegment.add(offsets.lfhBlockSize)) & 0xffff;
                blockCount = readUint32(
                    subsegment.add(offsets.lfhBlockCount)) & 0xffff;
                freeCount = readUint32(
                    subsegment.add(offsets.lfhFreeCount)) & 0xffff;
            } catch (error) {
                report("      subsegment " +
                       toHexAddress(subsegment, digits) + ": cannot read");
                continue;
            }

            result.subsegments++;
            result.blocks += blockCount;
            result.free += freeCount;

            if (options.detail) {
                report("      lfh subsegment " +
                       toHexAddress(subsegment, digits) +
                       ": bucket=" + index +
                       " blockSize=0x" + (blockSize * 16).toString(16) +
                       " blocks=" + blockCount + " free=" + freeCount);
            }
        }
    }

    return result;
}

// Адрес в hex с ведущими нулями по разрядности.
function toHexAddress(value, digits) {
    var text = value.toString(16).toLowerCase();
    while (text.length < digits) {
        text = "0" + text;
    }
    return text;
}

// Подробный разбор одного хипа.
function reportHeapContents(heap, kind, baseOffsets, options, digits, report) {
    var offsets = getHeapWalkOffsets(getPointerSize());
    var is64 = getPointerSize() === 8;
    var encoding = readHeapEncoding(heap, offsets, is64);
    var lfhKey = readLfhKey();

    // options.detail включает построчный вывод блоков.
    var walkOptions = { detail: !!(options && options.details) };

    report("  encoding: " + (encoding
        ? "mask=0x" + encoding.encodeFlagMask.toString(16) +
          " size=0x" + encoding.size.toString(16) +
          " prev=0x" + encoding.previousSize.toString(16)
        : "unreadable"));
    report("  lfh key: " + (lfhKey === null
        ? "unreadable"
        : "0x" + lfhKey.toString(16)));

    if (kind === "segment") {
        report("  segment heap: block walking is not implemented");
        return;
    }

    if (kind !== "heap") {
        report("  not a heap: block walking is not possible");
        return;
    }

    var ranges = readUncommittedRanges(heap, offsets);
    var segments;

    try {
        segments = collectList(heap.add(offsets.segmentList),
                               offsets.segmentLink, 0x1000);
    } catch (error) {
        report("  cannot read segment list: " + error.message);
        return;
    }

    var total = { blocks: 0, busy: 0, free: 0, lfh: 0, broken: 0,
                  lfhBlocks: 0, lfhBusy: 0, lfhFree: 0 };

    for (var i = 0; i < segments.length; i++) {
        var stats = walkSegmentEntries(
            segments[i], offsets, encoding, ranges, walkOptions, digits, report);

        total.blocks += stats.blocks;
        total.busy += stats.busy;
        total.free += stats.free;
        total.lfh += stats.lfh;
        total.lfhBlocks += stats.lfhBlocks;
        total.lfhBusy += stats.lfhBusy;
        total.lfhFree += stats.lfhFree;
        total.broken += stats.broken;
    }

    var virtualBlocks = 0;

    try {
        var blocks = collectList(
            heap.add(offsets.virtualAllocdBlocks), 0, 0x1000);
        virtualBlocks = blocks.length;

        for (var v = 0; v < blocks.length; v++) {
            var reserve = readPointerAt(blocks[v].add(offsets.vaReserve));
            var commit = readPointerAt(blocks[v].add(offsets.vaCommit));

            report("  virtual block " + toHexAddress(blocks[v], digits) +
                   ": reserve=0x" + reserve.toString(16) +
                   " commit=0x" + commit.toString(16));
        }
    } catch (error) {
        report("  virtual blocks: " + error.message);
    }

    report("  uncommitted ranges: " + ranges.length);

    for (var r = 0; r < ranges.length; r++) {
        report("    " + toHexAddress(ranges[r].start, digits) +
               ": 0x" + ranges[r].size.toString(16));
    }

    var lfh = { buckets: 0, subsegments: 0, blocks: 0, free: 0 };

    try {
        var typeValue = heapValue(host.memory.readMemoryValues(
            heap.add(offsets.frontEndHeapType), 1, 1)[0]);

        if (typeValue === 2) {
            lfh = walkLfhBuckets(heap, offsets, walkOptions, digits, report);
        }
    } catch (error) {
        report("  lfh: " + error.message);
    }

    report("  segments: " + segments.length +
           ", blocks: " + total.blocks +
           " (busy " + total.busy + ", free " + total.free + ")");
    report("  lfh blocks: " + total.lfhBlocks +
           " (busy " + total.lfhBusy + ", free " + total.lfhFree + ")");
    report("  lfh buckets: " + lfh.buckets +
           " subsegments=" + lfh.subsegments +
           " blocks=" + lfh.blocks + " free=" + lfh.free);
    report("  virtual blocks: " + virtualBlocks +
           ", uncommitted ranges: " + ranges.length);

    if (total.broken > 0) {
        report("  integrity problems: " + total.broken);
    }
}

// Перечисление хипов процесса.
// Основной источник — связный список ntdll!RtlpProcessHeaps (Windows 10 2004+,
// проверено на 26100). Если символа нет (например, 17763), берётся массив
// PEB.ProcessHeaps[0..NumberOfHeaps-1]. Результаты объединяются без дублей.
function runHeap(attrs, flags) {
    var pointerSize = getPointerSize();
    var digits = pointerSize * 2;
    var verbose = !!(flags && flags.verbose);
    var limit = flags && flags.limit !== undefined ? flags.limit : null;

    function reportSize(count, truncated) {
        if (truncated) {
            host.diagnostics.debugLog(
                "size: > ", formatCount(limit), "\n");
        } else {
            host.diagnostics.debugLog("size: ", formatCount(count), "\n");
        }
    }

    function fail(message) {
        host.diagnostics.debugLog(message, "\n");
        reportSize(0, false);
    }

    var offsets = getHeapOffsets(pointerSize);
    var listLayout = getHeapListLayout(pointerSize);
    var found = [];

    // Указан адрес: разбираем только этот хип.
    if (attrs.address !== undefined) {
        var single = attrs.address;
        var singleKind = classifyHeap(single, offsets).kind;

        host.diagnostics.debugLog(
            toHexAddress(single, digits) + "  " + singleKind, "\n");

        reportHeapContents(single, singleKind, offsets, flags, digits,
            function (line) {
                host.diagnostics.debugLog(line, "\n");
            });

        reportSize(1, false);
        return;
    }
    // Список RtlpProcessHeaps: обход до возврата к голове, защита от циклов.
    function collectFromList() {
        var head = tryEvaluateAddress("ntdll!RtlpProcessHeaps");

        if (head === null) {
            return false;
        }

        var headKey = addressKey(head);
        var current = readPointerAt(head);
        var seen = new Set();
        var entries = 0;

        while (addressKey(current) !== headKey && entries < MAX_HEAPS) {
            var key = addressKey(current);

            if (seen.has(key)) {
                host.diagnostics.debugLog(
                    "loop in heap list at " +
                    toHexAddress(current, digits), "\n");
                break;
            }

            seen.add(key);

            var heap = readPointerAt(current.add(listLayout.heap));

            if (!isNullAddress(heap)) {
                found.push({ address: heap, source: "list" });
            }

            entries++;
            current = readPointerAt(current);
        }

        return true;
    }

    // PEB.ProcessHeaps — источник для сборок без RtlpProcessHeaps.
    function collectFromPeb() {
        var peb = getPebAddress();
        var number = readUint32(peb.add(offsets.numberOfHeaps));
        var maximum = readUint32(peb.add(offsets.maximumNumberOfHeaps));
        var array = readPointerAt(peb.add(offsets.processHeaps));

        if (number === 0) {
            return 0;
        }

        var count = number;

        if (number > maximum) {
            host.diagnostics.debugLog(
                "broken heap count: " + number + ", maximum " + maximum, "\n");
            count = maximum;
        }

        if (count > MAX_HEAPS) {
            host.diagnostics.debugLog(
                "broken heap count: " + count + ", limit " + MAX_HEAPS, "\n");
            count = MAX_HEAPS;
        }

        if (count === 0 || isNullAddress(array)) {
            return 0;
        }

        var values = host.memory.readMemoryValues(array, count, pointerSize);

        if (!values || values.length < count) {
            throw new Error("cannot read ProcessHeaps at " +
                            toHexAddress(array, digits));
        }

        for (var index = 0; index < count; index++) {
            var heap = toInt64(values[index]);

            if (!isNullAddress(heap)) {
                found.push({ address: heap, source: "peb" });
            }
        }

        return count;
    }

    var usedList = false;

    try {
        usedList = collectFromList();
    } catch (error) {
        host.diagnostics.debugLog(
            "heap list unavailable: " + error.message, "\n");
    }

    try {
        collectFromPeb();
    } catch (error) {
        if (!usedList) {
            fail("cannot read PEB heaps: " + error.message);
            return;
        }

        host.diagnostics.debugLog(
            "PEB heaps unavailable: " + error.message, "\n");
    }

    // Дедупликация: одна и та же куча может быть и в списке, и в PEB.
    var unique = [];
    var seenHeaps = new Set();

    for (var i = 0; i < found.length; i++) {
        var key = addressKey(found[i].address);

        if (seenHeaps.has(key)) {
            continue;
        }

        seenHeaps.add(key);
        unique.push(found[i]);
    }

    var walked = 0;
    var truncated = false;

    for (var index2 = 0; index2 < unique.length; index2++) {
        if (limit !== null && walked >= limit) {
            truncated = true;
            break;
        }

        var heapAddress = unique[index2].address;
        var notes = [];
        var kind = "unknown";

        try {
            var info = classifyHeap(heapAddress, offsets);
            kind = info.kind;

            if (info.kind === "unknown") {
                notes.push("unknown heap type: marker " +
                           (info.marker === null
                                ? "unreadable"
                                : "0x" + info.marker.toString(16)));
            }

            if (info.kind === "heap") {
                var signature = readUint32(
                    heapAddress.add(offsets.heapSignature));

                if (signature !== HEAP_SIGNATURE) {
                    notes.push("broken signature: 0x" +
                               signature.toString(16) + ", expected 0x" +
                               HEAP_SIGNATURE.toString(16));
                }
            }

            if (isProtectedHeap(heapAddress, info.kind, offsets)) {
                notes.push("protected");
            }
        } catch (error) {
            notes.push("cannot read heap at " +
                       toHexAddress(heapAddress, digits));
        }

        var column = toHexAddress(heapAddress, digits) + "  " + kind;

        if (notes.length) {
            column += "  ! " + notes.join("; ");
        }

        host.diagnostics.debugLog(column, "\n");

        // -v печатает подробный разбор каждого хипа, как это делает
        // "heap <addr>"; -a дополнительно даёт построчные блоки.
        if (verbose) {
            reportHeapContents(heapAddress, kind, offsets, flags, digits,
                function (line) {
                    host.diagnostics.debugLog(line, "\n");
                });
        }

        walked++;
    }

    reportSize(walked, truncated);
}
