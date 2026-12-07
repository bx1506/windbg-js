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

#pragma comment(lib, "dbghelp.lib")

// Глобальные переменные с C-именем: в дампе их можно посмотреть напрямую,
// без поиска по памяти, например: x test!g_tree_root_node
extern "C" {
void* g_list_first_node = nullptr;
void* g_list_first_value = nullptr;
void* g_tree_root_node = nullptr;
}

namespace {

using wide_string = std::wstring;
using wide_string_ptr = std::shared_ptr<wide_string>;
using tree = std::map<std::uint32_t, wide_string_ptr>;

constexpr std::uint32_t kElementCount = 16;
constexpr std::uint32_t kSignatureBase = 0xFEDCBA00u;

// Зеркало служебной части узла MSVC std::_Tree_node.
// Нужно только для чтения _Parent и _Isnil при поиске корня дерева.
struct tree_node_header {
    void* left;
    void* parent;
    void* right;
    char color;
    char isnil;
};

// Смещение поля _Myval внутри _Tree_node: три указателя, два char,
// затем выравнивание до alignof(value_type).
constexpr std::size_t align_up(std::size_t value, std::size_t alignment) {
    return (value + alignment - 1) & ~(alignment - 1);
}

constexpr std::size_t kTreeNodeValueOffset =
    align_up(sizeof(void*) * 3 + 2, alignof(tree::value_type));

// Смещение _Myval в std::_List_node: _Next, _Prev, затем значение.
constexpr std::size_t kListNodeValueOffset =
    align_up(sizeof(void*) * 2, alignof(std::uint32_t));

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

std::wstring make_dump_file_name() {
    return L"test-" + architecture_name() + L"-" +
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

// Возвращает указатель на корневой узел std::map.
// Начинаем с самого левого элемента (begin) и поднимаемся по _Parent,
// пока родитель не станет головным узлом (_Isnil != 0).
void* find_tree_root(tree& values) {
    if (values.empty()) {
        return nullptr;
    }

    auto* node = reinterpret_cast<tree_node_header*>(
        reinterpret_cast<char*>(&*values.begin()) - kTreeNodeValueOffset);

    for (;;) {
        auto* parent = reinterpret_cast<tree_node_header*>(node->parent);
        if (parent == nullptr || parent->isnil != 0) {
            break;
        }
        node = parent;
    }

    return node;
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

        // Первый элемент списка: узел и его значение.
        g_list_first_node = numbers.empty()
                                ? nullptr
                                : static_cast<void*>(
                                      reinterpret_cast<char*>(&numbers.front()) -
                                      kListNodeValueOffset);
        g_list_first_value = numbers.empty() ? nullptr : &numbers.front();

        // Корневой узел дерева: в дампе виден как g_tree_root_node.
        g_tree_root_node = find_tree_root(values);
        std::wcout << L"list node: " << g_list_first_node
                   << L", list value: " << g_list_first_value
                   << L", tree root: " << g_tree_root_node << L'\n';

        const auto dump_path =
            std::filesystem::current_path() / make_dump_file_name();
        write_minidump(dump_path);

        std::wcout << L"std::list<uint32_t> items: " << numbers.size() << L'\n';
        std::wcout << L"std::map<uint32_t, shared_ptr<wstring>> items: "
                   << values.size() << L'\n';
        std::wcout << L"dump: " << dump_path.wstring() << L'\n';
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "Error: " << error.what() << '\n';
        return 1;
    }
}
