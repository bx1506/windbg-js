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
//        Без -v печатается только количество хипов.
//   -x <address> — напечатать блок, которому принадлежит адрес, и его предков.
//        С адресом хипа ищет только в нём. Если адрес ничей — ничего не печатает.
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
        usage: 'heap [addr] [-x address] [-v] [-n count]',
        flags: {
            '-v': 'verbose',
            '-x': { name: 'target', parse: parseAddress },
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
        return { kind: "segment_heap", marker: marker };
    }

    return { kind: "unknown", marker: marker };
}

// Признак protected-кучи, как в RtlpHeapIsProtected: у классического _HEAP
// флаг лежит в байте +0x233, у _SEGMENT_HEAP — бит 1 word +0x1E.
function isProtectedHeap(address, kind, offsets) {
    if (kind === "segment_heap") {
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
        // BusyBlock — заголовок _HEAP_ENTRY внутри _HEAP_VIRTUAL_ALLOC_ENTRY.
        // RtlpWalkHeap берёт его как node + 0x30 (x64) / node + 0x18 (x86)
        // и разбирает общим путём обработки записи.
        vaBusyBlock: x64 ? 0x030 : 0x018,

        ucrAddress: x64 ? 0x020 : 0x010,
        ucrSize: x64 ? 0x028 : 0x014,

        lfhBuckets: x64 ? 0x1c0 : 0x180,
        lfhAvailable: x64 ? 0x018 : 0x014,
        lfhFull: x64 ? 0x028 : 0x01c,
        lfhBlockSize: x64 ? 0x028 : 0x01c,
        lfhFreeCount: x64 ? 0x020 : 0x014,
        lfhBlockCount: x64 ? 0x022 : 0x016,

        // _HEAP_USERDATA_HEADER — заголовок данных внутренней LFH-записи.
        // SubSegment (+0) указывает на дескриптор подсегмента, Signature — метка
        // LFH (0xF0E0D0C0), EncodedOffsets — закодированное смещение первого
        // блока (RtlpGetFirstBlockAddress).
        udhSubSegment: 0x000,
        udhSignature: x64 ? 0x014 : 0x00c,
        udhEncodedOffsets: x64 ? 0x018 : 0x010,
        // BusyBitmap — _RTL_BITMAP_EX (x64) / _RTL_BITMAP (x86):
        // SizeOfBitMap и Buffer, биты лежат в BitmapData за заголовком.
        udhBitmapSize: x64 ? 0x020 : 0x014,
        udhBitmapBuffer: x64 ? 0x028 : 0x018,

        // _HEAP_SUBSEGMENT — дескриптор подсегмента: BlockSize в гранулах,
        // Flags (младшие 2 бита — крупный резерв, RtlpGetReservedBlockSize)
        // и BlockCount.
        subBlockSize: x64 ? 0x024 : 0x014,
        subFlags: x64 ? 0x026 : 0x016,
        subBlockCount: x64 ? 0x028 : 0x018,
        subUserBlocks: x64 ? 0x008 : 0x004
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
        useField(vaType, "BusyBlock", "vaBusyBlock");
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

    try {
        var udhType = host.getModuleType("ntdll", "_HEAP_USERDATA_HEADER");
        useField(udhType, "SubSegment", "udhSubSegment");
        useField(udhType, "Signature", "udhSignature");
        useField(udhType, "EncodedOffsets", "udhEncodedOffsets");
    } catch (error) {
        // символов ntdll нет — остаются значения по умолчанию
    }

    try {
        var subType = host.getModuleType("ntdll", "_HEAP_SUBSEGMENT");
        useField(subType, "BlockSize", "subBlockSize");
        useField(subType, "Flags", "subFlags");
        useField(subType, "BlockCount", "subBlockCount");
        useField(subType, "UserBlocks", "subUserBlocks");
    } catch (error) {
        // символов ntdll нет — остаются значения по умолчанию
    }

    // BusyBitmap вложен в _HEAP_USERDATA_HEADER: смещения udhBitmapSize и
    // udhBitmapBuffer уже заданы от начала UDH, а тип _RTL_BITMAP_EX даёт
    // смещения от начала самого битмапа. Подстановка через useField здесь
    // не годится.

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
// Encoding — это не размеры, а XOR-ключ, которым закодированы заголовки
// блоков. На x64 нужные байты лежат в младших двух dword'ах по +8/+12,
// на x86 — в единственных двух dword'ах по +0/+4.
//
// EncodeFlagMask — не ключ, а признак: при нулевой маске блоки не
// кодируются, поэтому ключ считается нулевым.
function readHeapEncoding(heap, offsets, is64) {
    try {
        var mask = readUint32(heap.add(offsets.encodeFlagMask));
        var at = heap.add(offsets.encoding);
        var words = host.memory.readMemoryValues(at, is64 ? 4 : 2, 4);

        if (!words || words.length < (is64 ? 4 : 2)) {
            return null;
        }

        var lowWord = heapValue(is64 ? words[2] : words[0]);
        var highWord = heapValue(is64 ? words[3] : words[1]);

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

// Декодирует заголовок блока.
// x64: заголовок 16 байт (Size/Flags в +8, PreviousSize/Unused в +12),
//      размеры в 16-байтных единицах.
// x86: заголовок 8 байт (Size/Flags в +0, PreviousSize/Unused в +4),
//      размеры в 8-байтных единицах (Granularity = 8).
//
// Помимо размеров кодируются и флаги: Flags ^= Encoding.Flags.
// SmallTagIndex — контрольная сумма заголовка: sizeLo ^ sizeHi ^ Flags
// (RtlpValidateHeapEntry).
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
    var checksumOk = !encoded ||
        (((sizeUnits & 0xff) ^ ((sizeUnits >>> 8) & 0xff) ^ flags) & 0xff) === tag;

    return {
        size: sizeUnits * unit,
        prev: prevUnits * unit,
        flags: flags,
        unused: unused,
        busy: (flags & 1) !== 0,
        lfh: (unused & 0x80) !== 0,
        checksumOk: checksumOk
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

// Обход цепочки блоков одного сегмента.
// Пишет строки "entry" и вложенные "lfhEntry", копит статистику.
function walkSegmentEntries(segment, offsets, encoding, ranges, heap, lfhKey,
                            detail, digits, out) {
    var stats = { blocks: 0, busy: 0, free: 0, broken: 0,
                  busySize: 0, freeSize: 0,
                  lfhBlocks: 0, lfhBusy: 0, lfhFree: 0,
                  lfhBusySize: 0, lfhFreeSize: 0 };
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
        out.error(" segment " + toHexAddress(segment, digits) +
                  ": cannot read header");
        stats.broken++;
        return stats;
    }

    if (detail) {
        // Диапазон печатается в строке сегмента: отдельная строка range
        // удваивала число строк без новой информации.
        out.emit(heapLine(1, "segment", toHexAddress(base, digits),
            "range " + toHexAddress(first, digits) +
            ".." + toHexAddress(last, digits) +
            " pages " + pages.toString(16)));
    }

    var current = first;
    var prevSize = -1;
    var seen = new Set();

    while (compareAddress(current, last) < 0) {
        var key = addressKey(current);

        if (seen.has(key)) {
            out.error(" entry " + toHexAddress(current, digits) +
                      ": loop detected");
            stats.broken++;
            break;
        }

        seen.add(key);

        var gap = findUncommittedRange(ranges, current);

        if (gap !== null) {
            if (detail) {
                out.emit(heapLine(2, "uncommitted",
                    toHexAddress(current, digits) +
                    ".." + toHexAddress(gap.end, digits),
                    "0x" + gap.size.toString(16) + " bytes"));
            }

            current = gap.end;
            prevSize = -1;
            continue;
        }

        var decoded;

        try {
            decoded = decodeHeapEntry(current, encoding, is64);
        } catch (error) {
            out.error(" entry " + toHexAddress(current, digits) +
                      ": cannot read");
            stats.broken++;
            break;
        }

        if (decoded.size === 0) {
            out.error(" entry " + toHexAddress(current, digits) +
                      ": zero size");
            stats.broken++;
            break;
        }

        // Цепочка размеров: PreviousSize обязан совпасть с Size предыдущего.
        if (prevSize >= 0 && decoded.prev !== prevSize) {
            out.error(" entry " + toHexAddress(current, digits) +
                      ": broken prev 0x" + decoded.prev.toString(16) +
                      ", expected 0x" + prevSize.toString(16));
            stats.broken++;
        }

        // Контрольная сумма заголовка: SmallTagIndex == sizeLo ^ sizeHi ^ Flags.
        if (!decoded.checksumOk) {
            out.error(" entry " + toHexAddress(current, digits) +
                      ": broken checksum, size=0x" +
                      decoded.size.toString(16) +
                      " flags " + decoded.flags.toString(16));
            stats.broken++;
        }

        var next = current.add(decoded.size);

        if (compareAddress(next, last) > 0) {
            out.error(" entry " + toHexAddress(current, digits) +
                      ": overruns segment by 0x" +
                      next.subtract(last).toString(16));
            stats.broken++;
            break;
        }

        if (decoded.busy) {
            stats.busy++;
            stats.busySize += decoded.size - decoded.unused;
        } else {
            stats.free++;
            stats.freeSize += decoded.size;
        }

        if (detail) {
            out.emit(heapLine(2, "entry", toHexAddress(current, digits),
                "prev " + padField(5, decoded.prev) +
                " size " + padField(5, decoded.size) +
                " flags " + hexField(2, decoded.flags) +
                " unused " + hexField(2, decoded.unused) +
                (decoded.busy ? " busy" : " free") +
                (isLfhInternalBlock(decoded) ? " internal" : "")));
        }

        // LFH-аллокации лежат внутри internal-блока.
        if (isLfhInternalBlock(decoded)) {
            var lfhStats = walkLfhSubsegment(
                current, decoded.size, heap, lfhKey, digits, detail, out);

            stats.lfhBlocks += lfhStats.blocks;
            stats.lfhBusy += lfhStats.busy;
            stats.lfhFree += lfhStats.free;
            stats.lfhBusySize += lfhStats.busySize;
            stats.lfhFreeSize += lfhStats.freeSize;
            stats.broken += lfhStats.broken;
        }

        prevSize = decoded.size;
        stats.blocks++;
        current = next;

        if (stats.blocks > 0x100000) {
            out.error(" entry " + toHexAddress(current, digits) +
                      ": too many blocks, stop");
            stats.broken++;
            break;
        }
    }

    return stats;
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
function isLfhInternalBlock(decoded) {
    return decoded.busy && (decoded.flags & LFH_INTERNAL_FLAG) !== 0;
}

// Смещение первого LFH-блока от _HEAP_USERDATA_HEADER (RtlpGetFirstBlockAddress):
//   FirstAllocationOffset = LFHKey ^ (UDH & 0xffff) ^ EncodedOffsets, все 16 бит.
function lfhFirstOffset(udh, offsets) {
    var encoded = readUint32(udh.add(offsets.udhEncodedOffsets));
    var key = readLfhKey();
    var low = udh.getLowPart() & 0xffff;

    if (key === null || key === undefined) {
        return null;
    }

    return ((key ^ low ^ encoded) & 0xffff);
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

// Проверка контрольной суммы блока LFH (RtlpWalkLFHBlock):
//   (addr >> 4) ^ codeword ^ heap ^ LFHKey, младшие 16 бит должны быть нулём.
// На x86 сдвиг 3 и codeword в начале блока; на x64 сдвиг 4 и codeword на +8.
function lfhChecksumOk(entry, heap, key, is64) {
    if (key === null || key === undefined) {
        return true;
    }

    var codeword = readUint32(is64 ? entry.add(8) : entry);

    if (codeword === null) {
        return false;
    }

    var shift = is64 ? 4 : 3;
    var address = entry.getLowPart() >>> shift;
    var value = (address ^ codeword ^ (heap.getLowPart() >>> 0) ^ key) & 0xffff;

    return value === 0;
}

// Бит занятости в BusyBitmap. Слова — 64-битные на обеих разрядностях:
// RtlpLowFragHeapAllocFromContext считает слово как index >> 6 и ставит бит
// командой bts над qword. Значение читается двумя dword'ами, чтобы не
// зависеть от того, как провайдер отдаёт 8 байт.
function lfhBitmapBit(buffer, index) {
    var word = buffer.add(Math.floor(index / 64) * 8);
    var low = readUint32(word);
    var high = readUint32(word.add(4));
    var bit = index % 64;

    return bit < 32
        ? (low >>> bit) & 1
        : (high >>> (bit - 32)) & 1;
}

function walkLfhSubsegment(block, blockSize, heap, key, digits, detail, out) {
    var result = { blocks: 0, busy: 0, free: 0, broken: 0,
                   busySize: 0, freeSize: 0 };
    var is64 = getPointerSize() === 8;
    var offsets = getHeapWalkOffsets(getPointerSize());
    var granularity = is64 ? 0x10 : 0x08;
    var stateOffset = is64 ? 0x0f : 0x07;
    var udh = block.add(granularity);

    // Признак подсегмента — сигнатура в _HEAP_USERDATA_HEADER.
    var signature;

    try {
        signature = readUint32(udh.add(offsets.udhSignature));
    } catch (error) {
        return result;
    }

    if (signature !== LFH_SIGNATURE) {
        return result;
    }

    var sub;

    try {
        sub = readPointerAt(udh.add(offsets.udhSubSegment));
    } catch (error) {
        out.error("   lfhSubsegment " + toHexAddress(block, digits) +
                  ": cannot read subsegment pointer");
        result.broken++;
        return result;
    }

    if (isNullAddress(sub)) {
        out.error("   lfhSubsegment " + toHexAddress(block, digits) +
                  ": subsegment pointer is NULL");
        result.broken++;
        return result;
    }

    var count;
    var step;
    var first;

    try {
        count = readUint32(sub.add(offsets.subBlockCount)) & 0xffff;
        step = lfhBlockSize(sub, offsets, granularity);
        first = lfhFirstOffset(udh, offsets);
    } catch (error) {
        out.error("   lfhSubsegment " + toHexAddress(block, digits) +
                  ": cannot read subsegment");
        result.broken++;
        return result;
    }

    if (count === 0) {
        return result;
    }

    if (count > 0x1000) {
        out.error("   lfhSubsegment " + toHexAddress(block, digits) +
                  ": invalid block count " + count);
        result.broken++;
        return result;
    }

    if (first === null) {
        out.error("   lfhSubsegment " + toHexAddress(block, digits) +
                  ": LFH key is unreadable, block offset unknown");
        result.broken++;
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
        out.error("   lfhSubsegment " + toHexAddress(block, digits) +
                  ": blockSize " + step.toString(16) +
                  " x blockCount " + count.toString(16) +
                  " overruns entry by 0x" + (used - blockSize).toString(16));
        result.broken++;
        return result;
    }

    if (detail) {
        out.emit(heapLine(3, "lfhSubsegment", toHexAddress(block, digits),
            "blockSize " + step.toString(16) +
            " blockCount " + count.toString(16) +
            " blockOffset " + headerOffset.toString(16)));
    }

    // Сверка связанных полей UDH и дескриптора: ntdll ведёт их согласованно.
    var bitmapSize = readUint32(udh.add(offsets.udhBitmapSize));
    var bitmapBuffer = readPointerAt(udh.add(offsets.udhBitmapBuffer));
    var userBlocks = readPointerAt(sub.add(offsets.subUserBlocks));

    if (bitmapSize !== count) {
        out.error("   lfhSubsegment " + toHexAddress(block, digits) +
                  ": BusyBitmap.SizeOfBitMap " + bitmapSize +
                  " differs from BlockCount " + count);
        result.broken++;
    }

    if (compareAddress(userBlocks, udh) !== 0) {
        out.error("   lfhSubsegment " + toHexAddress(block, digits) +
                  ": SubSegment.UserBlocks points to " +
                  toHexAddress(userBlocks, digits) +
                  ", expected " + toHexAddress(udh, digits));
        result.broken++;
    }

    // Слова битмапа — 64-битные (RtlpLowFragHeapAllocFromContext: shl N,6 и
    // bts qword) на обеих разрядностях.
    var bitmapOk = !isNullAddress(bitmapBuffer) || count === 0;

    if (isNullAddress(bitmapBuffer) && count > 0) {
        out.error("   lfhSubsegment " + toHexAddress(block, digits) +
                  ": BusyBitmap.Buffer is NULL");
        result.broken++;
    }

    var entry = block.add(headerOffset);
    var index = 0;
    var failed = false;

    while (index < count) {
        var state;

        try {
            state = heapValue(host.memory.readMemoryValues(
                entry.add(stateOffset), 1, 1)[0]);
        } catch (error) {
            out.error("    lfhEntry " + toHexAddress(entry, digits) +
                      ": cannot read");
            result.broken++;
            failed = true;
            break;
        }

        if ((state & 0x80) === 0) {
            out.error("    lfhEntry " + toHexAddress(entry, digits) +
                      ": state " + state.toString(16) +
                      ": block does not exist");
            result.broken++;
            failed = true;
            break;
        }

        // Индекс блока в слове состояния (младшие 16 бит state >> 8).
        var stored = (heapValue(host.memory.readMemoryValues(
            entry.add(is64 ? 13 : 5), 1, 2)[0]) >>> 0) & 0xffff;

        if (stored !== index) {
            out.error("    lfhEntry " + toHexAddress(entry, digits) +
                      ": index " + index.toString(16) +
                      ", stored " + stored.toString(16));
            result.broken++;
        }

        if (!lfhChecksumOk(entry, heap, key, is64)) {
            out.error("    lfhEntry " + toHexAddress(entry, digits) +
                      ": checksum mismatch");
            result.broken++;
            failed = true;
            break;
        }

        var unused = state & 0x3f;
        var busy = unused !== 0;

        // Сверка с BusyBitmap: бит занятости должен совпадать с состоянием.
        // Слова 64-битные, бит = 1 означает занятый блок.
        var bitmapBusy = lfhBitmapBit(bitmapBuffer, index) !== 0;

        if (bitmapOk && bitmapBusy !== busy) {
            out.error("    lfhEntry " + toHexAddress(entry, digits) +
                      ": BusyBitmap says " +
                      (bitmapBusy ? "busy" : "free") +
                      ", state says " + (busy ? "busy" : "free"));
            result.broken++;
        }

        if (busy) {
            result.busy++;
            result.busySize += step - unused;
        } else {
            result.free++;
            result.freeSize += step;
        }

        result.blocks++;

        if (detail) {
            out.emit(heapLine(4, "lfhEntry", toHexAddress(entry, digits),
                "index " + padField(3, index) +
                " size " + padField(5, busy ? step - unused : step) +
                " unused " + hexField(2, unused) +
                (busy ? " busy" : " free")));
        }

        entry = entry.add(step);
        index++;
    }

    // За последним блоком сетки могут остаться байты — обычный паддинг
    // подсегмента. После ошибки остаток не описывается: сетка недостоверна.
    // Размер печатается без выравнивания: это остаток, а не размер поля.
    if (!failed && index === count) {
        var tail = blockSize - (headerOffset + step * count);

        if (tail > 0) {
            out.emit(heapLine(4, "tail", toHexAddress(entry, digits),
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
function checkVirtualBlock(node, offsets, encoding, commitSize, digits, out) {
    var problems = 0;
    var is64 = getPointerSize() === 8;
    var granule = is64 ? 16 : 8;
    var headerOffset = offsets.vaBusyBlock;
    var header = node.add(headerOffset);

    function fail(text) {
        out.error(heapLine(1, "virtualBlock", toHexAddress(node, digits), text));
        problems++;
    }

    // CommitSize приходит Int64; для проверок достаточно младших 32 бит:
    // размер закоммиченной части в этих дампах много меньше 4 ГБ.
    var low = commitSize.getLowPart() >>> 0;
    var high = commitSize.getHighPart();

    var decoded;

    try {
        decoded = decodeHeapEntry(header, encoding, is64);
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
        fail("BusyBlock checksum mismatch: size " + decoded.size.toString(16) +
             " flags " + decoded.flags.toString(16));
    }

    return problems;
}

// Подробный разбор одного хипа.
// out.emit(line) печатает строку только в подробном режиме; out.error(line)
// печатает всегда — ошибки видны и без -v. Вложенные элементы всё равно
// обходятся и проверяются.
function reportHeapContents(heap, kind, options, digits, out) {
    var offsets = getHeapWalkOffsets(getPointerSize());
    var is64 = getPointerSize() === 8;
    var detail = !!(options && options.verbose);

    // xorKey и lfhKey печатаются в строке кучи: отдельные строки на каждое
    // значение раздували вывод, а оба поля относятся к куче целиком.
    var encoding = readHeapEncoding(heap, offsets, is64);
    var lfhKey = readLfhKey();

    if (detail) {
        var heapDetail = encoding
            ? "xorKey " + encoding.keyHex
            : "xorKey unreadable";

        heapDetail += " lfhKey " +
            (lfhKey === null ? "unreadable" : lfhKey.toString(16));

        // Тип печатается только для нетипичных куч: для обычной _HEAP слово
        // "heap" в начале строки избыточно.
        if (kind !== "heap") {
            heapDetail += " " + kind;
        }

        out.emit(heapLine(0, "heap", toHexAddress(heap, digits), heapDetail));
    }

    if (kind !== "heap") {
        out.error(heapLine(1, "walk", "",
            kind === "segment_heap"
                ? "segment heap: walking is not implemented"
                : "not a heap: walking is not possible"));

        return { problems: 0, lfhBlocks: 0, lfhBusy: 0, lfhFree: 0 };
    }

    var ranges = readUncommittedRanges(heap, offsets);
    var segments;

    try {
        segments = collectList(heap.add(offsets.segmentList),
                               offsets.segmentLink, 0x1000);
    } catch (error) {
        out.error(heapLine(1, "segments", "",
            "cannot read segment list: " + error.message));
        return { problems: 1, lfhBlocks: 0, lfhBusy: 0, lfhFree: 0 };
    }

    var total = { blocks: 0, busy: 0, free: 0, broken: 0,
                  busySize: 0, freeSize: 0,
                  lfhBlocks: 0, lfhBusy: 0, lfhFree: 0,
                  lfhBusySize: 0, lfhFreeSize: 0 };

    for (var i = 0; i < segments.length; i++) {
        var stats = walkSegmentEntries(
            segments[i], offsets, encoding, ranges, heap, lfhKey,
            detail, digits, out);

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
    }

    // Виртуальные блоки.
    try {
        var blocks = collectList(
            heap.add(offsets.virtualAllocdBlocks), 0, 0x1000);

        for (var v = 0; v < blocks.length; v++) {
            var reserve = readPointerAt(blocks[v].add(offsets.vaReserve));
            var commit = readPointerAt(blocks[v].add(offsets.vaCommit));

            out.emit(heapLine(1, "virtualBlock", toHexAddress(blocks[v], digits),
                "reserve 0x" + reserve.toString(16) +
                " commit 0x" + commit.toString(16)));

            total.broken += checkVirtualBlock(
                blocks[v], offsets, encoding, commit, digits, out);
        }
    } catch (error) {
        out.error(heapLine(1, "virtualBlocks", "", error.message));
        total.broken++;
    }

    // Незакоммиченные диапазоны печатаются в тех сегментах, где встретились;
    // здесь — только сводка, если сегментов не было.
    if (detail && segments.length === 0) {
        for (var r = 0; r < ranges.length; r++) {
            out.emit(heapLine(1, "uncommitted",
                toHexAddress(ranges[r].start, digits),
                "0x" + ranges[r].size.toString(16) + " bytes"));
        }
    }

    // LFH-бакеты: подсегменты, которые не нашлись внутри internal-блоков.
    try {
        var typeValue = heapValue(host.memory.readMemoryValues(
            heap.add(offsets.frontEndHeapType), 1, 1)[0]);

        if (typeValue === 2) {
            walkLfhBuckets(heap, offsets, detail, digits, out);
        }
    } catch (error) {
        out.error(heapLine(1, "lfhBuckets", "", error.message));
    }

    if (detail) {
        out.emit(heapLine(1, "stats", "",
            "entries " + total.blocks +
            " (busy " + total.busy + " [" + total.busySize + "]" +
            ", free " + total.free + " [" + total.freeSize + "])" +
            ", lfh " + total.lfhBlocks +
            " (busy " + total.lfhBusy + " [" + total.lfhBusySize + "]" +
            ", free " + total.lfhFree + " [" + total.lfhFreeSize + "])"));
    }

    return { problems: total.broken,
             lfhBlocks: total.lfhBlocks,
             lfhBusy: total.lfhBusy,
             lfhFree: total.lfhFree };
}

// LFH-подсегменты из бакетов _HEAP_LFH_CONTEXT.
function walkLfhBuckets(heap, offsets, detail, digits, out) {
    var context;

    try {
        context = readPointerAt(heap.add(offsets.frontEndHeap));
    } catch (error) {
        return;
    }

    if (isNullAddress(context)) {
        return;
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

        for (var i = 0; i < subsegments.length; i++) {
            if (!detail) {
                break;
            }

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
                out.error(heapLine(2, "lfhBucket",
                    toHexAddress(subsegment, digits), "cannot read"));
                continue;
            }

            out.emit(heapLine(2, "lfhBucket",
                toHexAddress(subsegment, digits),
                "bucket " + index.toString(16) +
                " blockSize " + (blockSize * 16).toString(16) +
                " blocks " + blockCount.toString(16) +
                " free " + freeCount.toString(16)));
        }
    }
}

// Поиск блока, которому принадлежит адрес.
//
// Используется параметр -x, как у встроенной команды !heap: она ищет блок
// кучи, содержащий адрес. Обход идёт от хипов к сегментам, а внутри
// сегмента — по цепочке записей; незакоммиченные диапазоны пропускаются.
// Внутри internal-записи дополнительно проверяются LFH-блоки.
//
// Возвращает цепочку предков найденного блока: heap, segment, entry и, если
// адрес попал в LFH, lfhSubsegment. null — адрес не принадлежит ничему.
function findBlockByAddress(heaps, target, offsets, encoding, is64, digits, lfhKey) {
    // offsets здесь — смещения обхода (getHeapWalkOffsets). Для проверки
    // типа кучи нужны поля из getHeapOffsets, это другой набор.
    var kindOffsets = getHeapOffsets(is64 ? 8 : 4);

    for (var h = 0; h < heaps.length; h++) {
        var heap = heaps[h];

        if (classifyHeap(heap, kindOffsets).kind !== "heap") {
            continue;
        }

        var ranges = readUncommittedRanges(heap, offsets);
        var segments;

        try {
            segments = collectList(heap.add(offsets.segmentList),
                                   offsets.segmentLink, 0x1000);
        } catch (error) {
            continue;
        }

        var virtualHit = findVirtualBlock(heap, target, offsets, encoding, digits);

        if (virtualHit !== null) {
            return { heap: heap, segment: null, entry: virtualHit };
        }

        for (var s = 0; s < segments.length; s++) {
            var found = findInSegment(
                segments[s], target, offsets, encoding, ranges, heap,
                lfhKey, is64, digits);

            if (found !== null) {
                found.heap = heap;
                return found;
            }
        }
    }

    return null;
}

// Виртуальные блоки лежат вне сегментов, но принадлежат куче: адрес внутри
// [node, node + commitSize) считается принадлежащим блоку.
function findVirtualBlock(heap, target, offsets, encoding, digits) {
    var blocks;

    try {
        blocks = collectList(heap.add(offsets.virtualAllocdBlocks), 0, 0x1000);
    } catch (error) {
        return null;
    }

    for (var i = 0; i < blocks.length; i++) {
        var node = blocks[i];

        try {
            var commit = readPointerAt(node.add(offsets.vaCommit));

            if (compareAddress(target, node) >= 0 &&
                compareAddress(target, node.add(commit)) < 0) {
                return { addr: node, size: commit };
            }
        } catch (error) {
            continue;
        }
    }

    return null;
}

// Поиск адреса в одном сегменте.
function findInSegment(segment, target, offsets, encoding, ranges, heap,
                       lfhKey, is64, digits) {
    var first;
    var last;

    try {
        first = readPointerAt(segment.add(offsets.segmentFirst));
        last = readPointerAt(segment.add(offsets.segmentLast));
    } catch (error) {
        return null;
    }

    if (compareAddress(target, first) < 0 || compareAddress(target, last) >= 0) {
        return null;
    }

    var current = first;
    var seen = new Set();
    var granule = is64 ? 16 : 8;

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
            return null;
        }

        if (decoded.size === 0) {
            return null;
        }

        var next = current.add(decoded.size);

        if (compareAddress(target, next) < 0) {
            var entry = { addr: current, size: decoded.size, block: decoded };

            if (!isLfhInternalBlock(decoded)) {
                return { segment: segment, entry: entry };
            }

            var lfh = findLfhBlock(current.add(granule), target, decoded.size,
                                   offsets, heap, lfhKey, is64, digits);

            return { segment: segment, entry: entry,
                     lfhSubsegment: lfh ? lfh.subsegment : null,
                     lfhEntry: lfh ? lfh.entry : null };
        }

        current = next;
    }

    return null;
}

// Поиск LFH-блока внутри internal-записи. Первый блок ищется тем же
// способом, что и при обычном обходе.
function findLfhBlock(udh, target, blockSize, offsets, heap, lfhKey, is64, digits) {
    var sub;
    var count;
    var step;
    var first;

    try {
        sub = readPointerAt(udh.add(offsets.udhSubSegment));

        if (isNullAddress(sub)) {
            return null;
        }

        count = readUint32(sub.add(offsets.subBlockCount)) & 0xffff;
        step = lfhBlockSize(sub, offsets, is64 ? 0x10 : 0x08);
        first = lfhFirstOffset(udh, offsets);
    } catch (error) {
        return null;
    }

    if (count === 0 || first === null || step === 0) {
        return null;
    }

    var granule = is64 ? 16 : 8;
    var headerOffset = first + granule;
    var entry = udh.subtract(granule).add(headerOffset);
    var end = entry.add(step * count);
    var index = 0;

    while (compareAddress(entry, end) < 0 && index < count) {
        var next = entry.add(step);

        if (compareAddress(target, entry) >= 0 &&
            compareAddress(target, next) < 0) {
            var state;

            try {
                state = heapValue(host.memory.readMemoryValues(
                    entry.add(is64 ? 0x0f : 0x07), 1, 1)[0]);
            } catch (error) {
                return null;
            }

            return {
                subsegment: { addr: udh.subtract(granule), blockOffset: headerOffset,
                              blockSize: step, blockCount: count },
                entry: { addr: entry, size: step, index: index,
                         unused: state & 0x3f, exists: (state & 0x80) !== 0 }
            };
        }

        entry = next;
        index++;
    }

    return null;
}

// Печать найденного блока и его предков. Печатаются только строки пути,
// без соседей и без статистики: цель параметра -x — показать, чему
// принадлежит адрес.
function printFoundBlock(found, offsets, encoding, lfhKey, is64, digits, out) {
    var heap = found.heap;
    var heapKind = findFoundKind(heap);

    var heapDetail = encoding ? "xorKey " + encoding.keyHex : "xorKey unreadable";

    heapDetail += " lfhKey " +
        (lfhKey === null ? "unreadable" : lfhKey.toString(16));

    if (heapKind !== "heap") {
        heapDetail += " " + heapKind;
    }

    out.error(heapLine(0, "heap", toHexAddress(heap, digits), heapDetail));

    if (found.segment !== null) {
        var base = readPointerAt(found.segment.add(offsets.segmentBase));
        var pages = readUint32(found.segment.add(offsets.segmentPages));
        var first = readPointerAt(found.segment.add(offsets.segmentFirst));
        var last = readPointerAt(found.segment.add(offsets.segmentLast));

        out.error(heapLine(1, "segment", toHexAddress(base, digits),
            "range " + toHexAddress(first, digits) +
            ".." + toHexAddress(last, digits) +
            " pages " + pages.toString(16)));
    }

    var entry = found.entry;

    if (entry.block) {
        var block = entry.block;

        out.error(heapLine(2, "entry", toHexAddress(entry.addr, digits),
            "prev " + padField(5, block.prev) +
            " size " + padField(5, block.size) +
            " flags " + hexField(2, block.flags) +
            " unused " + hexField(2, block.unused) +
            (block.busy ? " busy" : " free") +
            (isLfhInternalBlock(block) ? " internal" : "")));
    } else {
        // Виртуальный блок: у него нет цепочки, только размер коммита.
        out.error(heapLine(2, "virtualBlock", toHexAddress(entry.addr, digits),
            "size " + entry.size.toString(16) + " busy"));
    }

    if (found.lfhSubsegment) {
        var sub = found.lfhSubsegment;

        out.error(heapLine(3, "lfhSubsegment", toHexAddress(sub.addr, digits),
            "blockSize " + sub.blockSize.toString(16) +
            " blockCount " + sub.blockCount.toString(16) +
            " blockOffset " + sub.blockOffset.toString(16)));

        var lfh = found.lfhEntry;
        var busy = lfh.unused !== 0;

        out.error(heapLine(4, "lfhEntry", toHexAddress(lfh.addr, digits),
            "index " + padField(3, lfh.index) +
            " size " + padField(5, busy ? lfh.size - lfh.unused : lfh.size) +
            " unused " + hexField(2, lfh.unused) +
            (busy ? " busy" : " free")));
    }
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
    var pointerSize = getPointerSize();
    var digits = pointerSize * 2;
    var verbose = !!(flags && flags.verbose);
    var limit = flags && flags.limit !== undefined ? flags.limit : null;
    var target = flags && flags.target !== undefined ? flags.target : null;

    var out = {
        // Обычный вывод печатается только в подробном режиме.
        emit: function (line) {
            if (!verbose) {
                return;
            }

            host.diagnostics.debugLog(line, "\n");
        },
        // Ошибки печатаются в любом режиме.
        error: function (line) {
            host.diagnostics.debugLog(line, "\n");
        }
    };

    var offsets = getHeapOffsets(pointerSize);
    var listLayout = getHeapListLayout(pointerSize);
    var totalProblems = 0;
    var totalLfhBlocks = 0;

    function reportSize(count, truncated) {
        if (truncated) {
            host.diagnostics.debugLog(
                "heaps: > ", formatCount(limit), "\n");
        } else {
            host.diagnostics.debugLog(
                "heaps: ", formatCount(count), "\n");
        }
    }

    // -x: найти блок, которому принадлежит адрес, и напечатать только его
    // с предками. Пустой результат ничего не печатает.
    function runSearch(only, address) {
        var heaps = only;
        var is64 = pointerSize === 8;

        // Для поиска нужны смещения обхода (сегменты, записи, LFH), а не
        // только поля списка куч: getHeapOffsets их не содержит.
        var walkOffsets = getHeapWalkOffsets(pointerSize);

        if (heaps === null) {
            heaps = collectHeapsForSearch();

            if (heaps.length === 0) {
                return;
            }
        } else if (classifyHeap(heaps[0], offsets).kind !== "heap") {
            return;
        }

        var encoding = readHeapEncoding(heaps[0], walkOffsets, is64);
        var lfhKey = readLfhKey();
        var found = findBlockByAddress(
            heaps, address, walkOffsets, encoding, is64, digits, lfhKey);

        if (found === null) {
            return;
        }

        // Ключ кодирования у каждого хипа свой: для найденного блока берём
        // ключ его кучи, а не первого из списка.
        var heapEncoding = readHeapEncoding(found.heap, walkOffsets, is64);

        printFoundBlock(found, walkOffsets, heapEncoding, lfhKey, is64, digits, out);
    }

    // Список куч для поиска: тот же источник, что и у обычного обхода, но
    // без вывода и без остановки на битых записях — поиск должен просто
    // пройти по всем кандидатам.
    function collectHeapsForSearch() {
        var result = [];
        var seen = new Set();

        function add(heap) {
            if (isNullAddress(heap)) {
                return;
            }

            var key = addressKey(heap);

            if (!seen.has(key)) {
                seen.add(key);
                result.push(heap);
            }
        }

        try {
            var head = tryEvaluateAddress("ntdll!RtlpProcessHeaps");

            if (head !== null) {
                var headKey = addressKey(head);
                var current = readPointerAt(head);
                var hops = new Set();
                var count = 0;

                while (addressKey(current) !== headKey && count < MAX_HEAPS) {
                    var k = addressKey(current);

                    if (hops.has(k)) {
                        break;
                    }

                    hops.add(k);
                    add(readPointerAt(current.add(listLayout.heap)));
                    count++;
                    current = readPointerAt(current);
                }
            }
        } catch (error) {
            // список недоступен — остаётся PEB
        }

        try {
            var peb = getPebAddress();
            var number = readUint32(peb.add(offsets.numberOfHeaps));
            var maximum = readUint32(peb.add(offsets.maximumNumberOfHeaps));
            var array = readPointerAt(peb.add(offsets.processHeaps));
            var limitCount = Math.min(number, maximum, MAX_HEAPS);

            if (limitCount > 0 && !isNullAddress(array)) {
                var values = host.memory.readMemoryValues(
                    array, limitCount, pointerSize);

                if (values && values.length >= limitCount) {
                    for (var i = 0; i < limitCount; i++) {
                        add(toInt64(values[i]));
                    }
                }
            }
        } catch (error) {
            // PEB недоступен — остаётся список
        }

        return result;
    }

    // Указан адрес: разбираем только этот хип, список не запрашиваем.
    if (attrs.address !== undefined) {
        var single = attrs.address;

        // -x вместе с адресом хипа: ищем только в нём.
        if (target !== null) {
            runSearch([single], target);
            return;
        }

        var singleKind = classifyHeap(single, offsets).kind;
        var result = reportHeapContents(single, singleKind, flags, digits, out);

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
        runSearch(null, target);
        return;
    }

    var found = [];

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
                    "heap: " + toHexAddress(current, digits) +
                    ": loop in process heap list\n");
                break;
            }

            seen.add(key);

            var heap = readPointerAt(current.add(listLayout.heap));

            if (!isNullAddress(heap)) {
                found.push(heap);
            }

            entries++;
            current = readPointerAt(current);
        }

        return true;
    }

    function collectFromPeb() {
        var peb = getPebAddress();
        var number = readUint32(peb.add(offsets.numberOfHeaps));
        var maximum = readUint32(peb.add(offsets.maximumNumberOfHeaps));
        var array = readPointerAt(peb.add(offsets.processHeaps));

        if (number === 0) {
            return;
        }

        var count = number;

        if (number > maximum) {
            host.diagnostics.debugLog(
                "peb: broken heap count " + number +
                ", maximum " + maximum + "\n");
            count = maximum;
        }

        if (count > MAX_HEAPS) {
            host.diagnostics.debugLog(
                "peb: heap count " + count + " limited to " + MAX_HEAPS + "\n");
            count = MAX_HEAPS;
        }

        if (count === 0 || isNullAddress(array)) {
            return;
        }

        var values = host.memory.readMemoryValues(array, count, pointerSize);

        if (!values || values.length < count) {
            throw new Error("cannot read ProcessHeaps at " +
                            toHexAddress(array, digits));
        }

        for (var index = 0; index < count; index++) {
            var heap = toInt64(values[index]);

            if (!isNullAddress(heap)) {
                found.push(heap);
            }
        }
    }

    var usedList = false;

    try {
        usedList = collectFromList();
    } catch (error) {
        host.diagnostics.debugLog(
            "process heaps: " + error.message + "\n");
    }

    try {
        collectFromPeb();
    } catch (error) {
        if (!usedList) {
            host.diagnostics.debugLog(
                "process heaps: " + error.message + "\n");
            reportSize(0, false);
            return;
        }

        host.diagnostics.debugLog("peb: " + error.message + "\n");
    }

    // Дедупликация: одна и та же куча может быть и в списке, и в PEB.
    var unique = [];
    var seenHeaps = new Set();

    for (var i = 0; i < found.length; i++) {
        var key = addressKey(found[i]);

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

        var heapAddress = unique[index2];
        var kind = "unknown";
        var notes = [];

        try {
            var info = classifyHeap(heapAddress, offsets);
            kind = info.kind;

            if (info.kind === "unknown") {
                notes.push("unknown type" +
                           (info.marker === null
                                ? ""
                                : ": marker 0x" + info.marker.toString(16)));
            }

            if (info.kind === "heap") {
                var signature = readUint32(
                    heapAddress.add(offsets.heapSignature));

                if (signature !== HEAP_SIGNATURE) {
                    notes.push("broken signature 0x" +
                               signature.toString(16) + ", expected 0x" +
                               HEAP_SIGNATURE.toString(16));
                }
            }

            if (isProtectedHeap(heapAddress, info.kind, offsets)) {
                notes.push("protected");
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

        var result = reportHeapContents(
            heapAddress, kind, flags, digits, out);

        totalProblems += result.problems;
        totalLfhBlocks += result.lfhBlocks;

        walked++;
    }

    reportSize(walked, truncated);

    if (totalProblems > 0) {
        host.diagnostics.debugLog(
            "problems: " + totalProblems + "\n");
    }

    if (verbose) {
        host.diagnostics.debugLog(
            "lfh entries: " + totalLfhBlocks + "\n");
    }
}
