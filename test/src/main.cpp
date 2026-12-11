#include <windows.h>
#include <dbghelp.h>

#include <cstddef>
#include <cstdint>
#include <iostream>
#include <list>
#include <map>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

// MSVC подключает библиотеку директивой, MinGW — флагом -ldbghelp.
#if defined(_MSC_VER)
#pragma comment(lib, "dbghelp.lib")
#endif

namespace {

using wide_string = std::wstring;
using wide_string_ptr = std::shared_ptr<wide_string>;
using tree = std::map<std::uint32_t, wide_string_ptr>;

constexpr std::uint32_t kElementCount = 16;
constexpr std::uint32_t kSignatureBase = 0xFEDCBA00u;

// Дополнительные кучи: PEB.ProcessHeaps стартует с массива на 16 элементов,
// поэтому список из 20 куч заставляет ntdll его переаллоцировать.
constexpr std::size_t kExtraHeapCount = 20;

std::wstring architecture_name() {
    // _M_* определяет MSVC, __*__ — GCC/MinGW.
#if defined(_M_X64) || defined(__x86_64__)
    return L"x64";
#elif defined(_M_IX86) || defined(__i386__)
    return L"x86";
#elif defined(_M_ARM64) || defined(__aarch64__)
    return L"arm64";
#else
    return L"unknown";
#endif
}

// Локальная копия RTL_OSVERSIONINFOW: не тянет winternl.h и его конфликты.
struct os_version_info {
    ULONG size;
    ULONG major;
    ULONG minor;
    ULONG build;
    ULONG platform_id;
    WCHAR csd_version[128];
};

// RtlGetVersion возвращает настоящую версию ОС, в отличие от GetVersionEx,
// которая врёт без манифеста совместимости.
os_version_info os_version() {
    using rtl_get_version_fn = LONG(WINAPI*)(os_version_info*);

    const HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    if (ntdll == nullptr) {
        throw std::runtime_error("GetModuleHandleW(ntdll) failed");
    }

    const auto rtl_get_version = reinterpret_cast<rtl_get_version_fn>(
        GetProcAddress(ntdll, "RtlGetVersion"));
    if (rtl_get_version == nullptr) {
        throw std::runtime_error("GetProcAddress(RtlGetVersion) failed");
    }

    os_version_info info{};
    info.size = sizeof(info);

    if (rtl_get_version(&info) != 0) {
        throw std::runtime_error("RtlGetVersion failed");
    }

    return info;
}

std::wstring make_dump_file_name() {
    const os_version_info version = os_version();

    // test-<архитектура>-<major>.<minor>.<build>-<PID>.dmp
    return L"test-" + architecture_name() + L"-" +
           std::to_wstring(version.major) + L"." +
           std::to_wstring(version.minor) + L"." +
           std::to_wstring(version.build) + L"-" +
           std::to_wstring(GetCurrentProcessId()) + L".dmp";
}

// Текущий каталог через WinAPI: std::filesystem требует C++17 и не работает
// на XP, где нужный тулчейн его не поддерживает.
std::wstring current_directory() {
    DWORD size = GetCurrentDirectoryW(0, nullptr);

    if (size == 0) {
        throw std::runtime_error("GetCurrentDirectoryW failed, error " +
                                 std::to_string(GetLastError()));
    }

    std::vector<WCHAR> buffer(size);
    const DWORD written = GetCurrentDirectoryW(size, buffer.data());

    if (written == 0 || written >= size) {
        throw std::runtime_error("GetCurrentDirectoryW failed, error " +
                                 std::to_string(GetLastError()));
    }

    return std::wstring(buffer.data(), written);
}

// Склеивает каталог и имя файла, не добавляя лишний разделитель.
std::wstring join_path(const std::wstring& directory, const std::wstring& name) {
    if (directory.empty()) {
        return name;
    }

    const wchar_t last = directory[directory.size() - 1];
    const bool separator = last == L'\\' || last == L'/';

    return separator ? directory + name : directory + L"\\" + name;
}

void write_minidump(const std::wstring& path) {
    const HANDLE file = CreateFileW(
        path.c_str(),
        GENERIC_WRITE,
        0,
        nullptr,
        CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);

    if (file == INVALID_HANDLE_VALUE) {
        throw std::runtime_error("CreateFileW failed, error " +
                                 std::to_string(GetLastError()));
    }

    const BOOL ok = MiniDumpWriteDump(
        GetCurrentProcess(),
        GetCurrentProcessId(),
        file,
        MiniDumpWithFullMemory,
        nullptr,
        nullptr,
        nullptr);

    const DWORD error = ok ? ERROR_SUCCESS : GetLastError();
    CloseHandle(file);

    if (!ok) {
        throw std::runtime_error("MiniDumpWriteDump failed, error " +
                                 std::to_string(error));
    }
}

// Количество блоков одного размера для LFH-кучи. Большое значение нужно,
// чтобы получить много LFH-подсегментов; остальным кучам столько не надо.
constexpr std::uint32_t kUniformCount = 60000;

// Обычное количество для куч, которым нужны лишь разные пути выделения:
// небольшой набор живых блоков, чтобы в дампе были свободные и занятые
// записи, но без лишнего расхода памяти.
constexpr std::uint32_t kSmallUniformCount = 60;

// Размер блока в LFH-диапазоне (0x40..0x4000), кратен гранулярности.
constexpr std::size_t kUniformSize = 0x80;

// Блоки среднего размера: сами по себе не LFH, но вместе с uniform
// переполняют 64-килобайтный резерв и вызывают новый сегмент.
constexpr std::uint32_t kMediumCount = 40;
constexpr std::size_t kMediumSize = 0x2000;

// Наполняет кучу блоками разных размеров, чтобы появились сегменты
// и задействовались разные пути выделения.
void fill_heap(HANDLE heap, std::uint32_t uniformCount) {
    if (heap == nullptr) {
        throw std::invalid_argument("fill_heap: null heap");
    }

    std::vector<void*> blocks;

    for (std::uint32_t i = 0; i < kElementCount; ++i) {
        void* block = HeapAlloc(heap, 0, 0x40 + i * 0x30);
        if (block == nullptr) {
            throw std::runtime_error("HeapAlloc failed, error " +
                                     std::to_string(GetLastError()));
        }
        blocks.push_back(block);
    }

    // Крупный блок: уходит в отдельный сегмент, а не в бакеты LFH.
    void* large = HeapAlloc(heap, 0, 0x40000);
    if (large == nullptr) {
        throw std::runtime_error("HeapAlloc(large) failed, error " +
                                 std::to_string(GetLastError()));
    }
    blocks.push_back(large);

    // Набор одинаковых блоков: каждый второй освобождается, поэтому в
    // подсегментах гарантированно есть и занятые, и свободные блоки.
    // Освобождённые не трогаются повторно в общем цикле ниже.
    std::vector<void*> uniform;

    for (std::uint32_t i = 0; i < uniformCount; ++i) {
        void* block = HeapAlloc(heap, 0, kUniformSize);
        if (block == nullptr) {
            throw std::runtime_error("HeapAlloc(uniform) failed, error " +
                                     std::to_string(GetLastError()));
        }

        uniform.push_back(block);
    }

    for (std::uint32_t i = 1; i < uniformCount; i += 2) {
        if (!HeapFree(heap, 0, uniform[i])) {
            throw std::runtime_error("HeapFree(uniform) failed, error " +
                                     std::to_string(GetLastError()));
        }

        uniform[i] = nullptr;
    }

    // Блоки среднего размера: вместе с uniform они переполняют резерв в
    // 64 КБ, и с забором за ним куча вынуждена создать второй сегмент.
    std::vector<void*> medium;

    for (std::uint32_t i = 0; i < kMediumCount; ++i) {
        void* block = HeapAlloc(heap, 0, kMediumSize);
        if (block == nullptr) {
            throw std::runtime_error("HeapAlloc(medium) failed, error " +
                                     std::to_string(GetLastError()));
        }

        medium.push_back(block);
    }

    for (void* block : blocks) {
        HeapFree(heap, 0, block);
    }

    // Занятые блоки остаются живыми до дампа: иначе подсегменты опустеют.
    for (void* block : uniform) {
        if (block != nullptr) {
            blocks.push_back(block);
        }
    }

    blocks.insert(blocks.end(), medium.begin(), medium.end());
}

// Забор сразу за резервом кучи: не даёт ей расти непрерывно, поэтому
// следующее расширение уходит в новый сегмент.
//
// Находим область, выделенную под кучу (по AllocationBase от адреса кучи),
// и резервируем страницу без доступа сразу за ней. Продлить сегмент ntdll
// уже не сможет и создаст новый.
class heap_guard {
public:
    heap_guard() = default;

    heap_guard(const heap_guard&) = delete;
    heap_guard& operator=(const heap_guard&) = delete;

    // false — забор поставить не удалось, рост кучи пойдёт как обычно.
    bool install(HANDLE heap) {
        MEMORY_BASIC_INFORMATION info{};

        if (VirtualQuery(heap, &info, sizeof(info)) == 0) {
            return false;
        }

        // Область кучи целиком: идём по регионам с тем же AllocationBase.
        unsigned char* end = static_cast<unsigned char*>(info.BaseAddress) +
                             info.RegionSize;

        for (;;) {
            MEMORY_BASIC_INFORMATION probe{};

            if (VirtualQuery(end, &probe, sizeof(probe)) == 0) {
                break;
            }

            if (probe.AllocationBase != info.AllocationBase) {
                break;
            }

            end = static_cast<unsigned char*>(probe.BaseAddress) +
                  probe.RegionSize;
        }

        guard_ = VirtualAlloc(end, 0x1000, MEM_RESERVE | MEM_COMMIT,
                              PAGE_NOACCESS);

        return guard_ != nullptr;
    }

    ~heap_guard() {
        if (guard_ != nullptr) {
            VirtualFree(guard_, 0, MEM_RELEASE);
        }
    }

private:
    void* guard_ = nullptr;
};

// Выделения больше _HEAP.VirtualMemoryThreshold идут мимо сегментов, через
// VirtualAlloc, и попадают в список _HEAP.VirtualAllocdBlocks.
// Порог хранится в гранулах: RtlpAllocateHeap делает
//   cmp <размер в гранулах>, [_HEAP+VirtualMemoryThreshold]
//   ja  -> ветка VirtualAlloc
// то есть равенство порогу ещё идёт в сегмент. Значения на проверенных
// сборках: x64 0xFF00 * 16 = 0xFF000, x86 0xFE00 * 8 = 0x7F000.
// Размеры взяты заведомо больше обоих порогов; 0x180000 не кратен странице
// после вычета заголовка, поэтому в записи остаётся хвост.
constexpr std::size_t kVirtualBlockSizes[] = {0x100000, 0x180000};

// Блоки не освобождаются: после HeapFree виртуальный блок уходит из списка
// и в дампе его не будет.
std::vector<void*> fill_virtual_blocks(HANDLE heap) {
    std::vector<void*> blocks;

    for (std::size_t size : kVirtualBlockSizes) {
        void* block = HeapAlloc(heap, 0, size);
        if (block == nullptr) {
            throw std::runtime_error("HeapAlloc(virtual) failed, error " +
                                     std::to_string(GetLastError()));
        }
        blocks.push_back(block);
    }

    return blocks;
}

// Создаёт дополнительную кучу и наполняет её.
// uniformCount — сколько блоков одного размера добавить; большие наборы
// нужны только LFH-куче, остальным хватает небольшого.
HANDLE create_heap(DWORD flags, SIZE_T reserve, SIZE_T commit,
                   std::uint32_t uniformCount = kSmallUniformCount) {
    const HANDLE heap = HeapCreate(flags, reserve, commit);
    if (heap == nullptr) {
        throw std::runtime_error("HeapCreate failed, error " +
                                 std::to_string(GetLastError()));
    }

    fill_heap(heap, uniformCount);
    return heap;
}

// Куча с принудительно включённой низкой фрагментацией (LFH).
// Порядок важен: LFH включается до заполнения, иначе мелкие блоки уйдут в
// обычные сегменты и подсегментов не появится.
//
// Резерв задан явно и небольшим, максимум не ограничен: забор ставится сразу
// за резервом, поэтому первое же расширение сверх 64 КБ уходит в новый сегмент.
HANDLE create_lfh_heap(heap_guard& guard) {
    const HANDLE heap = HeapCreate(0, 0x10000, 0);
    if (heap == nullptr) {
        throw std::runtime_error("HeapCreate failed, error " +
                                 std::to_string(GetLastError()));
    }

    ULONG compatibility = 2; // 2 = включить LFH

    // На XP такого режима нет: HeapSetInformation вернёт FALSE. Это не ошибка,
    // тест продолжает работать без LFH-подсегментов.
    if (!HeapSetInformation(heap, HeapCompatibilityInformation,
                            &compatibility, sizeof(compatibility))) {
        const DWORD error = GetLastError();

        if (error != ERROR_INVALID_PARAMETER && error != ERROR_NOT_SUPPORTED &&
            error != ERROR_CALL_NOT_IMPLEMENTED) {
            HeapDestroy(heap);
            throw std::runtime_error("HeapSetInformation(LFH) failed, error " +
                                     std::to_string(error));
        }
    }

    // Забор ставится до заполнения: иначе куча успеет вырасти непрерывно.
    // Если страницу зарезервировать не удалось (на XP раскладка адресов
    // другая, да и на новых системах место может быть занято), это не
    // ошибка: куча просто вырастет обычным образом.
    guard.install(heap);

    fill_heap(heap, kUniformCount);
    return heap;
}

// Маркер дочернего процесса: он уже работает с пустым окружением и пишет дамп.
constexpr wchar_t kChildArgument[] = L"--child";

// Путь к собственному исполняемому файлу.
std::wstring own_path() {
    std::vector<WCHAR> buffer(MAX_PATH);
    DWORD size = 0;

    for (;;) {
        size = GetModuleFileNameW(nullptr, buffer.data(),
                                  static_cast<DWORD>(buffer.size()));

        if (size == 0) {
            throw std::runtime_error("GetModuleFileNameW failed, error " +
                                     std::to_string(GetLastError()));
        }

        if (size < buffer.size()) {
            break;
        }

        buffer.resize(buffer.size() * 2);
    }

    return std::wstring(buffer.data(), size);
}

// Перезапуск себя с минимальным блоком окружения и минимальной командной
// строкой. Окружение родителя (пути профиля, токены CI, прочие переменные) в
// дочерний процесс не попадает: lpEnvironment указывает на собственный блок,
// а не NULL, иначе Windows скопировала бы окружение вызывающего.
//
// На NT 5.x (XP/2003) msvcrt при пустом блоке окружения возвращает
// envp == NULL, и CRT завершается с R6008 ("not enough space for arguments")
// ещё до wmain. Поэтому там передаётся одна синтетическая переменная
// TEST_DUMP=1; на новых системах блок остаётся пустым.
//
// Ограничение: ImagePathName и CommandLine ядро заполняет само, поэтому путь
// к exe в дампе неизбежен. Для запуска используйте нейтральный каталог.
int run_child() {
    const std::wstring exe = own_path();
    const std::wstring line = L"\"" + exe + L"\" " + kChildArgument;

    // CreateProcessW требует изменяемый буфер командной строки.
    std::vector<wchar_t> command_line(line.begin(), line.end());
    command_line.push_back(L'\0');

    // Пустой блок: две NUL подряд, без единой переменной.
    const wchar_t empty_environment[] = {L'\0', L'\0'};

    // Блок для NT 5.x: одна безвредная переменная, чтобы envp не был NULL.
    const wchar_t nt5_environment[] = L"TEST_DUMP=1\0";

    const bool is_nt5 = os_version().major == 5;
    const wchar_t* environment = is_nt5 ? nt5_environment : empty_environment;

    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);

    PROCESS_INFORMATION process{};

    const BOOL created = CreateProcessW(
        exe.c_str(),
        command_line.data(),
        nullptr,
        nullptr,
        FALSE, // не наследовать handle'ы
        CREATE_UNICODE_ENVIRONMENT,
        const_cast<wchar_t*>(environment),
        nullptr, // рабочая папка не передаётся
        &startup,
        &process);

    if (!created) {
        throw std::runtime_error("CreateProcessW failed, error " +
                                 std::to_string(GetLastError()));
    }

    WaitForSingleObject(process.hProcess, INFINITE);

    DWORD code = 1;
    GetExitCodeProcess(process.hProcess, &code);

    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);

    return static_cast<int>(code);
}

} // namespace

int run_test() {
    try {
        std::list<std::uint32_t> numbers;
        tree values;

        for (std::uint32_t i = 0; i < kElementCount; ++i) {
            const std::uint32_t signature = kSignatureBase | i;
            numbers.push_back(signature);
            values.emplace(
                signature,
                std::make_shared<wide_string>(L"item-" + std::to_wstring(i)));
        }

        // Куча по умолчанию, созданная без флагов.
        [[maybe_unused]] const HANDLE plain_heap = create_heap(0, 0, 0);

        // Куча без сериализации: в дампе у неё другой набор флагов.
        [[maybe_unused]] const HANDLE no_serialize_heap = create_heap(HEAP_NO_SERIALIZE, 0, 0);

        // Куча, выделяющая исключения вместо nullptr: отдельная ветка
        // обработки ошибок в ntdll.
        [[maybe_unused]] const HANDLE exceptions_heap = create_heap(HEAP_GENERATE_EXCEPTIONS, 0, 0);

        // Куча с LFH: другой механизм выделения внутри того же типа _HEAP.
        // Крупные выделения кладутся сюда же, чтобы в одном хипе были видны
        // все виды: сегменты, LFH-подсегменты и виртуальные блоки.
        // Забор живёт до конца теста: иначе страница освободится раньше кучи.
        heap_guard lfh_guard;
        const HANDLE lfh_heap = create_lfh_heap(lfh_guard);
        const std::vector<void*> virtual_blocks =
            fill_virtual_blocks(lfh_heap);

        // Куча с собственным reserve/commit: другой размер сегмента.
        [[maybe_unused]] const HANDLE reserving_heap = create_heap(0, 0x100000, 0x10000);

        // Пакет однотипных куч: расширяет PEB.ProcessHeaps за 16 элементов.
        std::vector<HANDLE> extra_heaps;
        extra_heaps.reserve(kExtraHeapCount);

        for (std::size_t i = 0; i < kExtraHeapCount; ++i) {
            // Этим кучам нужен только сам факт наличия в PEB.ProcessHeaps:
            // большой набор однотипных блоков здесь не нужен.
            extra_heaps.push_back(create_heap(0, 0, 0, 0));
        }

        const std::wstring dump_path =
            join_path(current_directory(), make_dump_file_name());
        write_minidump(dump_path);
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "Error: " << error.what() << '\n';
        return 1;
    }
}

// argv[1] == "--child" — это уже перезапуск с пустым окружением: сразу тест.
int wmain(int argc, wchar_t* argv[]) {
    if (argc > 1 && std::wstring(argv[1]) == kChildArgument) {
        return run_test();
    }

    try {
        return run_child();
    } catch (const std::exception& error) {
        // Ошибку всё же печатаем: иначе код возврата ничего не объясняет.
        std::cerr << "Error: " << error.what() << '\n';
        return 1;
    }
}
