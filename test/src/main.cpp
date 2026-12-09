#include <windows.h>
#include <dbghelp.h>

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <iostream>
#include <list>
#include <map>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

#pragma comment(lib, "dbghelp.lib")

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
#if defined(_M_X64)
    return L"x64";
#elif defined(_M_IX86)
    return L"x86";
#elif defined(_M_ARM64)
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

void write_minidump(const std::filesystem::path& path) {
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

// Наполняет кучу блоками разных размеров, чтобы появились сегменты
// и задействовались разные пути выделения.
void fill_heap(HANDLE heap) {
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

    for (void* block : blocks) {
        HeapFree(heap, 0, block);
    }
}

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
HANDLE create_heap(DWORD flags, SIZE_T reserve, SIZE_T commit) {
    const HANDLE heap = HeapCreate(flags, reserve, commit);
    if (heap == nullptr) {
        throw std::runtime_error("HeapCreate failed, error " +
                                 std::to_string(GetLastError()));
    }

    fill_heap(heap);
    return heap;
}

// Куча с принудительно включённой низкой фрагментацией (LFH).
HANDLE create_lfh_heap() {
    const HANDLE heap = create_heap(0, 0, 0);
    ULONG compatibility = 2; // 2 = включить LFH

    if (!HeapSetInformation(heap, HeapCompatibilityInformation,
                            &compatibility, sizeof(compatibility))) {
        const DWORD error = GetLastError();
        HeapDestroy(heap);
        throw std::runtime_error("HeapSetInformation(LFH) failed, error " +
                                 std::to_string(error));
    }

    return heap;
}

std::wstring describe_heap(HANDLE heap) {
    if (heap == nullptr) {
        return L"<null>";
    }

    const std::uintptr_t value = reinterpret_cast<std::uintptr_t>(heap);
    WCHAR buffer[32];
    swprintf_s(buffer, L"0x%llx", static_cast<unsigned long long>(value));
    return buffer;
}

} // namespace

int wmain() {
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
        const HANDLE plain_heap = create_heap(0, 0, 0);

        // Куча без сериализации: в дампе у неё другой набор флагов.
        const HANDLE no_serialize_heap = create_heap(HEAP_NO_SERIALIZE, 0, 0);

        // Куча, выделяющая исключения вместо nullptr: отдельная ветка
        // обработки ошибок в ntdll.
        const HANDLE exceptions_heap = create_heap(HEAP_GENERATE_EXCEPTIONS, 0, 0);

        // Куча с LFH: другой механизм выделения внутри того же типа _HEAP.
        const HANDLE lfh_heap = create_lfh_heap();

        // Куча с собственным reserve/commit: другой размер сегмента.
        const HANDLE reserving_heap = create_heap(0, 0x100000, 0x10000);

        // Крупные выделения: уходят в _HEAP.VirtualAllocdBlocks, а не в сегменты.
        const std::vector<void*> virtual_blocks =
            fill_virtual_blocks(reserving_heap);

        // Пакет однотипных куч: расширяет PEB.ProcessHeaps за 16 элементов.
        std::vector<HANDLE> extra_heaps;
        extra_heaps.reserve(kExtraHeapCount);

        for (std::size_t i = 0; i < kExtraHeapCount; ++i) {
            extra_heaps.push_back(create_heap(0, 0, 0));
        }

        std::wcout << L"std::list<uint32_t> items: " << numbers.size() << L'\n';
        std::wcout << L"std::map<uint32_t, shared_ptr<wstring>> items: "
                   << values.size() << L'\n';
        std::wcout << L"plain heap: " << describe_heap(plain_heap) << L'\n';
        std::wcout << L"no-serialize heap: "
                   << describe_heap(no_serialize_heap) << L'\n';
        std::wcout << L"exceptions heap: "
                   << describe_heap(exceptions_heap) << L'\n';
        std::wcout << L"LFH heap: " << describe_heap(lfh_heap) << L'\n';
        std::wcout << L"reserving heap: " << describe_heap(reserving_heap) << L'\n';
        std::wcout << L"virtual blocks: " << virtual_blocks.size() << L'\n';
        std::wcout << L"extra heaps: " << extra_heaps.size() << L'\n';

        const auto dump_path =
            std::filesystem::current_path() / make_dump_file_name();
        write_minidump(dump_path);

        std::wcout << L"dump: " << dump_path.wstring() << L'\n';
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "Error: " << error.what() << '\n';
        return 1;
    }
}
