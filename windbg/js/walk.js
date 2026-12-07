"use strict";

// Обход связного списка с произвольного узла.
//
//   .scriptload <путь>\windbg\js\walk.js
//   dx @$scriptContents.cmd("list 015306c8")
//   dx @$scriptContents.cmd("list 015306c8 -v")
//   dx @$scriptContents.cmd("list 015306c8 0")
//   dx @$scriptContents.cmd("list 015306c8 0 4")
//   dx @$scriptContents.cmd("list 015306c8 0 4 -v")
//   dx @$scriptContents.cmd("list 015306c8 0 8 -v -c dd %x L?4; dq %x L?2")
//
// Команда list: node (обязательный), nextOffset, prevOffset (необязательные).
//   nextOffset — смещение поля со ссылкой на следующий узел, по умолчанию 0;
//   prevOffset — смещение поля со ссылкой на предыдущий узел; если задан,
//        список считается двусвязным и связи проверяются;
//   -v — подробный вывод: адреса узлов;
//   -n <count> — максимум нод для обхода; без него ограничения нет;
//   -c <command> — выполнить команду WinDbg для каждой ноды; должна идти
//        последним, весь остаток строки считается командой. Все вхождения
//        %x заменяются на hex-адрес ноды по размеру указателя.
// Без флагов печатается только размер. При достижении лимита печатается
// size: > 0x<hex> (<dec>). Ошибки проверок печатаются всегда: в -v — в строке
// узла, без -v — отдельной строкой.
// Вывод -c печатается как есть; в -v начинается на строке адреса.
// Ошибки чтения завершают обход.
// Обход идёт по *(node + nextOffset) до возврата к стартовому узлу.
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
