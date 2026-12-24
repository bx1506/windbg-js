// dumpinfo.dll - WinDbg/cdb extension: dump metadata, memory map, modules,
// threads, PEB and optional minidump streams without ntdll/PDB symbols.
// Protocol and record layout: dumpinfo/doc/dumpinfo.md.
//
// Build: see build.cmd (Release /MT, x86/x64/arm64).

// Compatibility shim: MSVC 14.16 (VS2017) ARM64 compiler lacks several ARM64
// acquire/release intrinsics referenced by Windows SDK 10.0.26100 winnt.h.
// These wrappers keep the extension buildable with the older ARM64 compiler.
#if defined(_M_ARM64) && _MSC_VER < 1920
extern "C" void __dmb(unsigned int);
extern "C" {
static __forceinline unsigned char __ldar8(unsigned char const volatile *p) { __dmb(0xb); unsigned char v = *p; return v; }
static __forceinline unsigned short __ldar16(unsigned short const volatile *p) { __dmb(0xb); unsigned short v = *p; return v; }
static __forceinline unsigned int __ldar32(unsigned int const volatile *p) { __dmb(0xb); unsigned int v = *p; return v; }
static __forceinline unsigned __int64 __ldar64(unsigned __int64 const volatile *p) { __dmb(0xb); unsigned __int64 v = *p; return v; }
static __forceinline void __stlr8(unsigned char volatile *p, unsigned char v) { __dmb(0xb); *p = v; }
static __forceinline void __stlr16(unsigned short volatile *p, unsigned short v) { __dmb(0xb); *p = v; }
static __forceinline void __stlr32(unsigned int volatile *p, unsigned int v) { __dmb(0xb); *p = v; }
static __forceinline void __stlr64(unsigned __int64 volatile *p, unsigned __int64 v) { __dmb(0xb); *p = v; }
static __forceinline unsigned int _CountOneBits64(unsigned __int64 v) {
    unsigned int c = 0;
    while (v) { v &= v - 1; c++; }
    return c;
}
}
#endif

#include <windows.h>
#include <dbgeng.h>
#include <dbghelp.h>
#include <minidumpapiset.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdarg.h>
#include <string.h>
#include <stdlib.h>
#include <string>
#include <vector>
#include <map>
#include <set>
#include <algorithm>

#ifdef _M_IX86
#pragma comment(linker, "/EXPORT:dumpinfo=_dumpinfo@8")
#pragma comment(linker, "/EXPORT:DebugExtensionInitialize=_DebugExtensionInitialize@8")
#pragma comment(linker, "/EXPORT:DebugExtensionUninitialize=_DebugExtensionUninitialize@0")
#pragma comment(linker, "/EXPORT:help=_help@8")
#endif

// ---------------------------------------------------------------------------
// Small helpers

typedef uint64_t u64;
typedef uint32_t u32;
typedef uint16_t u16;
typedef uint8_t  u8;

static const ULONG ST_UNUSED          = 0;
static const ULONG ST_THREAD_LIST     = 3;
static const ULONG ST_MODULE_LIST     = 4;
static const ULONG ST_MEMORY_LIST     = 5;
static const ULONG ST_EXCEPTION       = 6;
static const ULONG ST_SYSTEM_INFO     = 7;
static const ULONG ST_THREAD_EX_LIST  = 8;
static const ULONG ST_MEMORY64_LIST   = 9;
static const ULONG ST_COMMENT_A       = 10;
static const ULONG ST_COMMENT_W       = 11;
static const ULONG ST_HANDLE_DATA     = 12;
static const ULONG ST_FUNCTION_TABLE  = 13;
static const ULONG ST_UNLOADED_MODULE = 14;
static const ULONG ST_MISC_INFO       = 15;
static const ULONG ST_MEMORY_INFO     = 16;
static const ULONG ST_THREAD_INFO     = 17;
static const ULONG ST_SYSTEM_MEMORY   = 21;
static const ULONG ST_PROCESS_VM      = 22;
static const ULONG ST_THREAD_NAMES    = 24;

static const u32 ARCH_I386  = 0x014c;
static const u32 ARCH_AMD64 = 0x8664;
static const u32 ARCH_ARM64 = 0xaa64;

static u16 RdU16(const BYTE* p) { u16 v; memcpy(&v, p, 2); return v; }
static u32 RdU32(const BYTE* p) { u32 v; memcpy(&v, p, 4); return v; }
static u64 RdU64(const BYTE* p) { u64 v; memcpy(&v, p, 8); return v; }

static std::string HexU64(u64 v) {
    char buf[32];
    sprintf_s(buf, "%llx", (unsigned long long)v);
    return std::string(buf);
}

static std::string HexBytes(const BYTE* data, size_t len) {
    static const char* h = "0123456789abcdef";
    std::string out;
    out.resize(len * 2);
    for (size_t i = 0; i < len; i++) {
        out[i * 2] = h[data[i] >> 4];
        out[i * 2 + 1] = h[data[i] & 15];
    }
    return out;
}

// S field: null -> "-", else lowercase hex of UTF-16LE code units.
static std::string HexWide(const std::wstring& s) {
    static const char* h = "0123456789abcdef";
    std::string out;
    out.resize(s.size() * 4);
    size_t o = 0;
    for (size_t i = 0; i < s.size(); i++) {
        u16 c = (u16)s[i];
        out[o++] = h[(c >> 12) & 15];
        out[o++] = h[(c >> 8) & 15];
        out[o++] = h[(c >> 4) & 15];
        out[o++] = h[c & 15];
    }
    return out;
}

static std::string NullWide() { return std::string("-"); }

static std::wstring WidenAnsi(const char* s, int len = -1) {
    if (!s) return std::wstring();
    if (len < 0) len = (int)strlen(s);
    if (len <= 0) return std::wstring();
    int n = MultiByteToWideChar(CP_ACP, 0, s, len, NULL, 0);
    if (n <= 0) return std::wstring();
    std::wstring out;
    out.resize(n);
    MultiByteToWideChar(CP_ACP, 0, s, len, &out[0], n);
    return out;
}

static std::wstring WidenAnsiBytes(const BYTE* p, size_t len) {
    if (!p || !len) return std::wstring();
    int n = MultiByteToWideChar(CP_ACP, 0, (const char*)p, (int)len, NULL, 0);
    if (n <= 0) return std::wstring();
    std::wstring out;
    out.resize(n);
    MultiByteToWideChar(CP_ACP, 0, (const char*)p, (int)len, &out[0], n);
    return out;
}

static std::wstring WidenAsciiBytes(const BYTE* p, size_t len) {
    std::wstring out;
    for (size_t i = 0; i < len; i++) {
        if (p[i] == 0) break;
        out.push_back((wchar_t)p[i]);
    }
    return out;
}

static std::wstring TrimWide(const WCHAR* s, size_t maxLen) {
    std::wstring out;
    for (size_t i = 0; i < maxLen && s[i]; i++) out.push_back(s[i]);
    return out;
}

static std::string BoolStr(bool b) { return b ? "1" : "0"; }

// CRC-32/IEEE
static u32 Crc32Update(u32 crc, const BYTE* data, size_t len) {
    static u32 table[256];
    static bool init = false;
    if (!init) {
        for (u32 i = 0; i < 256; i++) {
            u32 c = i;
            for (int k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
            table[i] = c;
        }
        init = true;
    }
    for (size_t i = 0; i < len; i++) crc = table[(crc ^ data[i]) & 0xff] ^ (crc >> 8);
    return crc;
}

// ---------------------------------------------------------------------------
// Protocol writer

class Proto {
public:
    explicit Proto(IDebugControl* ctl) : ctl_(ctl), crc_(0xFFFFFFFFu), count_(0) {}

    void Header(const std::string& sections) {
        if (ctl_) ctl_->Output(DEBUG_OUTPUT_NORMAL, "#DUMPINFO\t1\t%s\n", sections.c_str());
    }

    void Emit(const std::string& tag, const std::vector<std::string>& fields) {
        std::string line = tag;
        for (size_t i = 0; i < fields.size(); i++) {
            line.push_back('\t');
            line += fields[i];
        }
        line.push_back('\n');
        crc_ = Crc32Update(crc_, (const BYTE*)line.data(), line.size());
        count_++;
        if (ctl_) ctl_->Output(DEBUG_OUTPUT_NORMAL, "%s", line.c_str());
    }

    void End() {
        u32 finalCrc = crc_ ^ 0xFFFFFFFFu;
        char buf[64];
        sprintf_s(buf, "%x\t%08x", count_, finalCrc);
        if (ctl_) ctl_->Output(DEBUG_OUTPUT_NORMAL, "#END\t%s\n", buf);
    }

    void Error(const char* code, const std::wstring& detail) {
        std::string d = HexWide(detail);
        if (ctl_) ctl_->Output(DEBUG_OUTPUT_NORMAL, "#ERROR\t%s\t%s\n", code, d.c_str());
    }
    void ErrorA(const char* code, const char* detail) {
        Error(code, WidenAnsi(detail));
    }

    void Warn(const char* code, const std::wstring& detail) {
        std::vector<std::string> f;
        f.push_back(code);
        f.push_back(HexWide(detail));
        Emit("#WARN", f);
    }

    unsigned Count() const { return count_; }

private:
    IDebugControl* ctl_;
    u32 crc_;
    unsigned count_;
};

// ---------------------------------------------------------------------------
// Context / dump file reader

struct StreamEntry { ULONG size; ULONG rva; };
struct ThreadRec;
struct RegSet;

struct Ctx {
    IDebugClient* client;
    IDebugControl* ctl;
    IDebugAdvanced2* adv;
    IDebugDataSpaces4* ds;
    IDebugSymbols3* sym;
    IDebugSystemObjects4* sys;
    IDebugRegisters2* regs;
    IDebugClient5* cli5;
    Proto* proto;

    u32 machine;
    u32 ptrSize;
    bool is64;

    HANDLE hFile;
    u64 fileSize;
    bool fileOpen;
    bool directoryValid;
    std::map<ULONG, StreamEntry> dir;

    std::map<ULONG, std::vector<BYTE> > streamCache;
    std::map<ULONG, bool> presentCache;

    bool pebTried;
    u64 pebAddr;
    bool pebOk;

    bool threadsLoaded;
    std::vector<ThreadRec> threads;

    Ctx()
        : client(NULL), ctl(NULL), adv(NULL), ds(NULL), sym(NULL), sys(NULL),
          regs(NULL), cli5(NULL), proto(NULL), machine(0), ptrSize(8), is64(true),
          hFile(INVALID_HANDLE_VALUE), fileSize(0), fileOpen(false), directoryValid(false),
          pebTried(false), pebAddr(0), pebOk(false), threadsLoaded(false) {}
    ~Ctx() {
        if (hFile != INVALID_HANDLE_VALUE) CloseHandle(hFile);
    }
};

static bool FileReadAt(Ctx& c, u64 off, void* buf, ULONG size) {
    if (c.hFile == INVALID_HANDLE_VALUE || size == 0) return size == 0;
    if (off > c.fileSize || (u64)size > c.fileSize - off) return false;
    LARGE_INTEGER li;
    li.QuadPart = (LONGLONG)off;
    if (!SetFilePointerEx(c.hFile, li, NULL, FILE_BEGIN)) return false;
    BYTE* p = (BYTE*)buf;
    ULONG left = size;
    while (left > 0) {
        DWORD got = 0;
        if (!ReadFile(c.hFile, p, left, &got, NULL) || got == 0) return false;
        p += got;
        left -= got;
    }
    return true;
}

static void OpenDumpFile(Ctx& c) {
    if (!c.cli5) return;
    WCHAR path[2048];
    memset(path, 0, sizeof(path));
    ULONG nameSize = 0, type = 0;
    ULONG64 handle = 0;
    if (FAILED(c.cli5->GetDumpFileWide(0, path, 2048, &nameSize, &handle, &type))) return;
    if (!path[0]) return;
    c.hFile = CreateFileW(path, GENERIC_READ,
                          FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                          NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (c.hFile == INVALID_HANDLE_VALUE) return;
    c.fileOpen = true;
    LARGE_INTEGER fs;
    if (!GetFileSizeEx(c.hFile, &fs)) return;
    c.fileSize = (u64)fs.QuadPart;
    BYTE hdr[32];
    if (!FileReadAt(c, 0, hdr, 32)) return;
    if (RdU32(hdr) != 0x504d444du) return; // "MDMP"
    ULONG nstreams = RdU32(hdr + 8);
    ULONG dirRva = RdU32(hdr + 12);
    if (nstreams == 0 || nstreams > 4096) return;
    std::vector<BYTE> dirBuf;
    dirBuf.resize((size_t)nstreams * 12);
    if (!FileReadAt(c, dirRva, dirBuf.data(), (ULONG)dirBuf.size())) return;
    for (ULONG i = 0; i < nstreams; i++) {
        const BYTE* p = dirBuf.data() + (size_t)i * 12;
        StreamEntry e;
        e.size = RdU32(p + 4);
        e.rva = RdU32(p + 8);
        ULONG t = RdU32(p);
        c.dir[t] = e;
    }
    c.directoryValid = true;
}

static bool ReadDumpStream(Ctx& c, ULONG type, std::vector<BYTE>& out) {
    out.clear();
    std::map<ULONG, std::vector<BYTE> >::iterator it = c.streamCache.find(type);
    if (it != c.streamCache.end()) {
        out = it->second;
        return true;
    }
    if (c.directoryValid) {
        std::map<ULONG, StreamEntry>::iterator de = c.dir.find(type);
        if (de == c.dir.end()) return false;
        ULONG sz = de->second.size;
        ULONG rva = de->second.rva;
        if (sz == 0) {
            c.streamCache[type].clear();
            return true;
        }
        if (sz > 512u * 1024u * 1024u) return false;
        out.resize(sz);
        if (!FileReadAt(c, rva, out.data(), sz)) {
            out.clear();
            return false;
        }
        c.streamCache[type] = out;
        return true;
    }
    if (!c.adv) return false;
    const ULONG chunk = 64 * 1024;
    u64 offset = 0;
    bool any = false;
    for (;;) {
        std::vector<BYTE> buf(chunk);
        DEBUG_READ_USER_MINIDUMP_STREAM req;
        memset(&req, 0, sizeof(req));
        req.StreamType = type;
        req.Flags = 0;
        req.Offset = offset;
        req.Buffer = buf.data();
        req.BufferSize = chunk;
        req.BufferUsed = 0;
        HRESULT hr = c.adv->Request(DEBUG_REQUEST_READ_USER_MINIDUMP_STREAM,
                                    &req, sizeof(req), NULL, 0, NULL);
        if (FAILED(hr)) {
            if (!any) return false;
            break;
        }
        any = true;
        if (req.BufferUsed == 0) break;
        out.insert(out.end(), buf.begin(), buf.begin() + req.BufferUsed);
        offset += req.BufferUsed;
        if (req.BufferUsed < chunk) break;
        if (offset > 512ull * 1024ull * 1024ull) break;
    }
    c.streamCache[type] = out;
    return true;
}

static bool StreamPresent(Ctx& c, ULONG type) {
    if (c.directoryValid) return c.dir.find(type) != c.dir.end();
    std::map<ULONG, bool>::iterator it = c.presentCache.find(type);
    if (it != c.presentCache.end()) return it->second;
    bool present = false;
    if (c.adv) {
        BYTE b = 0;
        DEBUG_READ_USER_MINIDUMP_STREAM req;
        memset(&req, 0, sizeof(req));
        req.StreamType = type;
        req.Offset = 0;
        req.Buffer = &b;
        req.BufferSize = 1;
        HRESULT hr = c.adv->Request(DEBUG_REQUEST_READ_USER_MINIDUMP_STREAM,
                                    &req, sizeof(req), NULL, 0, NULL);
        present = SUCCEEDED(hr);
    }
    c.presentCache[type] = present;
    return present;
}

static bool ReadRvaBytes(Ctx& c, u64 rva, ULONG size, std::vector<BYTE>& out) {
    out.clear();
    if (!c.directoryValid) return false;
    if (size == 0) return true;
    if (size > 128u * 1024u * 1024u) return false;
    out.resize(size);
    if (!FileReadAt(c, rva, out.data(), size)) {
        out.clear();
        return false;
    }
    return true;
}

static bool ReadRvaString(Ctx& c, u64 rva, std::wstring& out, bool& ok) {
    ok = false;
    out.clear();
    if (!c.directoryValid || rva == 0) return false;
    BYTE lenBuf[4];
    if (!FileReadAt(c, rva, lenBuf, 4)) return false;
    u32 len = RdU32(lenBuf);
    if (len > 4u * 1024u * 1024u) return false;
    if (len == 0) { ok = true; return true; }
    std::vector<BYTE> buf;
    if (!ReadRvaBytes(c, rva + 4, len, buf)) return false;
    size_t n = len / 2;
    out.resize(n);
    for (size_t i = 0; i < n; i++) out[i] = (wchar_t)RdU16(buf.data() + i * 2);
    ok = true;
    return true;
}

// ---------------------------------------------------------------------------
// DbgEng memory / target helpers

static bool ReadMem(Ctx& c, u64 addr, void* buf, ULONG size) {
    if (!c.ds || size == 0) return false;
    ULONG got = 0;
    HRESULT hr = c.ds->ReadVirtual(addr, buf, size, &got);
    return SUCCEEDED(hr) && got == size;
}

static bool ReadU8(Ctx& c, u64 addr, u8* v) { return ReadMem(c, addr, v, 1); }
static bool ReadU16(Ctx& c, u64 addr, u16* v) { return ReadMem(c, addr, v, 2); }
static bool ReadU32(Ctx& c, u64 addr, u32* v) { return ReadMem(c, addr, v, 4); }
static bool ReadU64(Ctx& c, u64 addr, u64* v) { return ReadMem(c, addr, v, 8); }

static bool ReadPtr(Ctx& c, u64 addr, u64* v) {
    if (c.ptrSize == 8) return ReadU64(c, addr, v);
    u32 x = 0;
    if (!ReadU32(c, addr, &x)) return false;
    *v = x;
    return true;
}

static bool ReadPtrAt(Ctx& c, u64 base, u64 off, u64* v) {
    return ReadPtr(c, base + off, v);
}

static bool ReadUnicodeStringAt(Ctx& c, u64 base, u64 usOff, std::wstring& out, bool& ok) {
    ok = false;
    out.clear();
    u16 len = 0;
    if (!ReadU16(c, base + usOff, &len)) return false;
    u64 bufPtr = 0;
    if (!ReadPtrAt(c, base, usOff + (c.ptrSize == 8 ? 8 : 4), &bufPtr)) {
        if (len == 0) { ok = true; return true; }
        return false;
    }
    if (len == 0) { ok = true; return true; }
    if (len > 1024 * 1024) return false;
    std::vector<BYTE> buf(len);
    if (!ReadMem(c, bufPtr, buf.data(), len)) return false;
    size_t n = len / 2;
    out.resize(n);
    for (size_t i = 0; i < n; i++) out[i] = (wchar_t)RdU16(buf.data() + i * 2);
    ok = true;
    return true;
}

// ---------------------------------------------------------------------------
// TEB / PEB / ProcessParameters offsets

struct TebOff { ULONG stackBase, stackLimit, clientId, tls, peb, lastError, dealloc; };
struct PebOff {
    ULONG beingDebugged, imageBase, ldr, processParameters, processHeap, apiSetMap,
          numberOfHeaps, processHeaps, osMajor, osMinor, osBuild, ntGlobalFlag;
};
struct ParamOff {
    ULONG flags, debugFlags, consoleHandle, stdinH, stdoutH, stderrH;
    ULONG curDirDos, dllPath, imagePath, commandLine, environment,
          windowTitle, desktopInfo, shellInfo;
};

static bool GetTebOffsets(Ctx& c, TebOff& o) {
    if (c.machine != ARCH_I386 && c.machine != ARCH_AMD64) return false;
    if (c.ptrSize == 8) {
        o.stackBase = 0x8; o.stackLimit = 0x10; o.clientId = 0x40; o.tls = 0x58;
        o.peb = 0x60; o.lastError = 0x68; o.dealloc = 0x1478;
    } else {
        o.stackBase = 0x4; o.stackLimit = 0x8; o.clientId = 0x20; o.tls = 0x2c;
        o.peb = 0x30; o.lastError = 0x34; o.dealloc = 0xe0c;
    }
    return true;
}

static bool GetPebOffsets(Ctx& c, PebOff& o) {
    if (c.machine != ARCH_I386 && c.machine != ARCH_AMD64) return false;
    if (c.ptrSize == 8) {
        o.beingDebugged = 0x2; o.imageBase = 0x10; o.ldr = 0x18;
        o.processParameters = 0x20; o.processHeap = 0x30; o.apiSetMap = 0x68;
        o.numberOfHeaps = 0xe8; o.processHeaps = 0xf0;
        o.osMajor = 0x118; o.osMinor = 0x11c; o.osBuild = 0x120;
        o.ntGlobalFlag = 0xbc;
    } else {
        o.beingDebugged = 0x2; o.imageBase = 0x8; o.ldr = 0xc;
        o.processParameters = 0x10; o.processHeap = 0x18; o.apiSetMap = 0x38;
        o.numberOfHeaps = 0x88; o.processHeaps = 0x90;
        o.osMajor = 0xa4; o.osMinor = 0xa8; o.osBuild = 0xac;
        o.ntGlobalFlag = 0x68;
    }
    return true;
}

static bool GetParamOffsets(Ctx& c, ParamOff& o) {
    if (c.machine != ARCH_I386 && c.machine != ARCH_AMD64) return false;
    if (c.ptrSize == 8) {
        o.flags = 0x8; o.debugFlags = 0xc; o.consoleHandle = 0x10;
        o.stdinH = 0x20; o.stdoutH = 0x28; o.stderrH = 0x30;
        o.curDirDos = 0x38; o.dllPath = 0x50; o.imagePath = 0x60;
        o.commandLine = 0x70; o.environment = 0x80; o.windowTitle = 0x88;
        o.desktopInfo = 0x98; o.shellInfo = 0xa8;
    } else {
        o.flags = 0x8; o.debugFlags = 0xc; o.consoleHandle = 0x10;
        o.stdinH = 0x18; o.stdoutH = 0x1c; o.stderrH = 0x20;
        o.curDirDos = 0x24; o.dllPath = 0x30; o.imagePath = 0x38;
        o.commandLine = 0x40; o.environment = 0x48; o.windowTitle = 0x4c;
        o.desktopInfo = 0x54; o.shellInfo = 0x5c;
    }
    return true;
}

// ---------------------------------------------------------------------------
// Thread records

struct ThreadRec {
    u32 tid; bool hasTid;
    u32 dbgId; bool hasDbgId;
    bool hasStream;
    u32 suspendCount, priorityClass, priority;
    u64 teb; bool hasTeb;
    u64 peb; bool hasPeb;
    u32 clientPid, clientTid; bool hasClient;
    u64 stackStart, stackSize; bool hasStack;
    u64 stackBase, stackLimit, deallocStack; bool hasStackTeb;
    u32 lastError; bool hasLastError;
    u64 tls; bool hasTls;
    u32 ctxRva, ctxSize; bool hasCtx;
    u64 backingStart, backingSize; bool hasBacking;

    ThreadRec()
        : tid(0), hasTid(false), dbgId(0), hasDbgId(false), hasStream(false),
          suspendCount(0), priorityClass(0), priority(0), teb(0), hasTeb(false),
          peb(0), hasPeb(false), clientPid(0), clientTid(0), hasClient(false),
          stackStart(0), stackSize(0), hasStack(false),
          stackBase(0), stackLimit(0), deallocStack(0), hasStackTeb(false),
          lastError(0), hasLastError(false), tls(0), hasTls(false),
          ctxRva(0), ctxSize(0), hasCtx(false),
          backingStart(0), backingSize(0), hasBacking(false) {}
};

static void ReadTebFields(Ctx& c, ThreadRec& t) {
    if (!t.hasTeb || !t.teb) return;
    TebOff o;
    if (!GetTebOffsets(c, o)) return;
    u64 v = 0;
    if (ReadPtrAt(c, t.teb, o.peb, &v) && v) { t.peb = v; t.hasPeb = true; }
    if (ReadPtrAt(c, t.teb, o.stackBase, &v) && v) { t.stackBase = v; t.hasStackTeb = true; }
    if (ReadPtrAt(c, t.teb, o.stackLimit, &v) && v) { t.stackLimit = v; t.hasStackTeb = true; }
    if (ReadPtrAt(c, t.teb, o.dealloc, &v)) { t.deallocStack = v; t.hasStackTeb = true; }
    if (ReadPtrAt(c, t.teb, o.tls, &v)) { t.tls = v; t.hasTls = true; }
    u64 cp = 0, ct = 0;
    if (ReadPtrAt(c, t.teb, o.clientId, &cp) && ReadPtrAt(c, t.teb, o.clientId + c.ptrSize, &ct)) {
        t.clientPid = (u32)cp;
        t.clientTid = (u32)ct;
        t.hasClient = true;
    }
    u32 le = 0;
    if (ReadU32(c, t.teb + o.lastError, &le)) { t.lastError = le; t.hasLastError = true; }
}

static void EnsureThreads(Ctx& c) {
    if (c.threadsLoaded) return;
    c.threadsLoaded = true;
    c.threads.clear();

    // DbgEng thread map: system id -> debugger id
    std::map<u32, u32> tidToDbg;
    if (c.sys) {
        ULONG n = 0;
        if (SUCCEEDED(c.sys->GetNumberThreads(&n)) && n > 0 && n < 100000) {
            std::vector<ULONG> ids(n), sysids(n);
            if (SUCCEEDED(c.sys->GetThreadIdsByIndex(0, n, ids.data(), sysids.data()))) {
                for (ULONG i = 0; i < n; i++) tidToDbg[sysids[i]] = ids[i];
            }
        }
    }

    std::vector<BYTE> data;
    bool loadedFromStream = false;
    if (ReadDumpStream(c, ST_THREAD_LIST, data) && data.size() >= 4) {
        u32 count = RdU32(data.data());
        size_t off = offsetof(MINIDUMP_THREAD_LIST, Threads);
        size_t stride = sizeof(MINIDUMP_THREAD);
        if (count < 100000 && off + (size_t)count * stride <= data.size()) {
            for (u32 i = 0; i < count; i++) {
                MINIDUMP_THREAD mt;
                memcpy(&mt, data.data() + off + (size_t)i * stride, sizeof(mt));
                ThreadRec t;
                t.tid = mt.ThreadId; t.hasTid = true;
                t.suspendCount = mt.SuspendCount;
                t.priorityClass = mt.PriorityClass;
                t.priority = mt.Priority;
                t.teb = mt.Teb; t.hasTeb = t.teb != 0;
                t.stackStart = mt.Stack.StartOfMemoryRange;
                t.stackSize = mt.Stack.Memory.DataSize;
                t.hasStack = true;
                t.ctxSize = mt.ThreadContext.DataSize;
                t.ctxRva = mt.ThreadContext.Rva;
                t.hasCtx = (mt.ThreadContext.DataSize != 0);
                t.hasStream = true;
                std::map<u32, u32>::iterator it = tidToDbg.find(t.tid);
                if (it != tidToDbg.end()) { t.dbgId = it->second; t.hasDbgId = true; }
                ReadTebFields(c, t);
                c.threads.push_back(t);
            }
            loadedFromStream = true;
        }
    }
    if (!loadedFromStream && ReadDumpStream(c, ST_THREAD_EX_LIST, data) && data.size() >= 4) {
        u32 count = RdU32(data.data());
        size_t off = offsetof(MINIDUMP_THREAD_EX_LIST, Threads);
        size_t stride = sizeof(MINIDUMP_THREAD_EX);
        if (count < 100000 && off + (size_t)count * stride <= data.size()) {
            for (u32 i = 0; i < count; i++) {
                MINIDUMP_THREAD_EX mt;
                memcpy(&mt, data.data() + off + (size_t)i * stride, sizeof(mt));
                ThreadRec t;
                t.tid = mt.ThreadId; t.hasTid = true;
                t.suspendCount = mt.SuspendCount;
                t.priorityClass = mt.PriorityClass;
                t.priority = mt.Priority;
                t.teb = mt.Teb; t.hasTeb = t.teb != 0;
                t.stackStart = mt.Stack.StartOfMemoryRange;
                t.stackSize = mt.Stack.Memory.DataSize;
                t.hasStack = true;
                t.ctxSize = mt.ThreadContext.DataSize;
                t.ctxRva = mt.ThreadContext.Rva;
                t.hasCtx = (mt.ThreadContext.DataSize != 0);
                t.backingStart = mt.BackingStore.StartOfMemoryRange;
                t.backingSize = mt.BackingStore.Memory.DataSize;
                t.hasBacking = true;
                t.hasStream = true;
                std::map<u32, u32>::iterator it = tidToDbg.find(t.tid);
                if (it != tidToDbg.end()) { t.dbgId = it->second; t.hasDbgId = true; }
                ReadTebFields(c, t);
                c.threads.push_back(t);
            }
            loadedFromStream = true;
        }
    }
    if (!loadedFromStream && c.sys) {
        ULONG n = 0;
        ULONG cur = 0;
        c.sys->GetCurrentThreadId(&cur);
        if (SUCCEEDED(c.sys->GetNumberThreads(&n)) && n < 100000) {
            for (ULONG i = 0; i < n; i++) {
                ULONG id = 0, sid = 0;
                if (FAILED(c.sys->GetThreadIdsByIndex(i, 1, &id, &sid))) continue;
                ThreadRec t;
                t.dbgId = id; t.hasDbgId = true;
                t.tid = sid; t.hasTid = true;
                if (SUCCEEDED(c.sys->SetCurrentThreadId(id))) {
                    ULONG64 teb = 0;
                    if (SUCCEEDED(c.sys->GetCurrentThreadDataOffset(&teb)) && teb) {
                        t.teb = teb; t.hasTeb = true;
                    }
                    ReadTebFields(c, t);
                }
                c.threads.push_back(t);
            }
            c.sys->SetCurrentThreadId(cur);
        }
    }

    // Try to derive PEB from any known TEB.
    if (!c.pebTried) {
        for (size_t i = 0; i < c.threads.size(); i++) {
            if (c.threads[i].hasPeb && c.threads[i].peb) {
                c.pebAddr = c.threads[i].peb;
                u8 b = 0;
                if (ReadU8(c, c.pebAddr + 2, &b)) {
                    c.pebOk = true;
                }
                c.pebTried = true;
                if (c.pebOk) break;
            }
        }
    }
}

static u64 GetPebAddress(Ctx& c) {
    if (c.pebTried) return c.pebOk ? c.pebAddr : 0;
    c.pebTried = true;
    c.pebOk = false;
    TebOff to;
    if (!GetTebOffsets(c, to)) return 0;
    u64 teb = 0;
    EnsureThreads(c);
    for (size_t i = 0; i < c.threads.size(); i++) {
        if (c.threads[i].hasPeb && c.threads[i].peb) {
            c.pebAddr = c.threads[i].peb;
            c.pebOk = true;
            return c.pebAddr;
        }
        if (!teb && c.threads[i].hasTeb && c.threads[i].teb) teb = c.threads[i].teb;
    }
    if (!teb && c.sys) {
        ULONG64 x = 0;
        if (SUCCEEDED(c.sys->GetCurrentThreadDataOffset(&x))) teb = x;
    }
    if (!teb) return 0;
    u64 peb = 0;
    if (!ReadPtrAt(c, teb, to.peb, &peb) || !peb) return 0;
    c.pebAddr = peb;
    u8 b = 0;
    if (ReadU8(c, peb + 2, &b)) c.pebOk = true;
    return c.pebOk ? c.pebAddr : 0;
}

// ---------------------------------------------------------------------------
// SystemInfo / MiscInfo / OsVersion helpers

static bool ParseSystemInfo(Ctx& c, MINIDUMP_SYSTEM_INFO& out, bool& ok) {
    ok = false;
    std::vector<BYTE> data;
    if (!ReadDumpStream(c, ST_SYSTEM_INFO, data) || data.size() < 32) return false;
    memset(&out, 0, sizeof(out));
    memcpy(&out, data.data(), data.size() < sizeof(out) ? data.size() : sizeof(out));
    ok = true;
    return true;
}

static bool ParseMiscInfoBytes(Ctx& c, std::vector<BYTE>& data) {
    return ReadDumpStream(c, ST_MISC_INFO, data) && data.size() >= 4;
}

static bool MiscHas(const std::vector<BYTE>& d, size_t off, size_t sz) {
    return off + sz <= d.size();
}

static std::wstring MiscWide(const std::vector<BYTE>& d, size_t off, size_t maxChars) {
    if (off + maxChars * 2 > d.size()) return std::wstring();
    std::wstring out;
    for (size_t i = 0; i < maxChars; i++) {
        u16 ch = RdU16(d.data() + off + i * 2);
        if (!ch) break;
        out.push_back((wchar_t)ch);
    }
    return out;
}

static void GetOsVersion(Ctx& c, u32& major, u32& minor, u32& build,
                         bool& hasMajor, bool& hasMinor, bool& hasBuild) {
    hasMajor = hasMinor = hasBuild = false;
    MINIDUMP_SYSTEM_INFO si;
    bool ok = false;
    if (ParseSystemInfo(c, si, ok)) {
        major = si.MajorVersion; minor = si.MinorVersion; build = si.BuildNumber;
        hasMajor = hasMinor = hasBuild = true;
        return;
    }
    u64 peb = GetPebAddress(c);
    PebOff po;
    if (peb && GetPebOffsets(c, po)) {
        u32 m = 0, n = 0; u16 b = 0;
        if (ReadU32(c, peb + po.osMajor, &m)) { major = m; hasMajor = true; }
        if (ReadU32(c, peb + po.osMinor, &n)) { minor = n; hasMinor = true; }
        if (ReadU16(c, peb + po.osBuild, &b)) { build = b; hasBuild = true; }
        if (hasMajor && hasMinor) return;
    }
    if (c.ctl) {
        ULONG plat = 0, maj = 0, min = 0, spn = 0;
        char sp[128] = {0}, bs[256] = {0};
        ULONG spUsed = 0, bsUsed = 0;
        if (SUCCEEDED(c.ctl->GetSystemVersion(&plat, &maj, &min, sp, sizeof(sp), &spUsed,
                                              &spn, bs, sizeof(bs), &bsUsed))) {
            major = maj; minor = min; hasMajor = hasMinor = true;
            char* endp = NULL;
            unsigned long bv = bs[0] ? strtoul(bs, &endp, 10) : 0;
            if (bv > 0) { build = (u32)bv; hasBuild = true; }
        }
    }
}

// ---------------------------------------------------------------------------
// PE helpers

struct SecRec {
    u32 index;
    std::wstring name;
    u64 start, end;
    u32 vsize, vaddr, rawSize, rawPtr, characteristics;
};

struct ModRec {
    u64 base, end, size;
    u32 timestamp, checksum;
    std::wstring imagePath, moduleName, symbolFile;
    bool hasImagePath, hasModuleName, hasSymbolFile;
    std::string source;
    bool hasVersion;
    std::wstring fileVersion, productVersion;
    u32 fileFlags, fileOs, fileType, fileSubtype;
    bool hasPe;
    u64 entry;
    u16 peMachine, peSubsystem;
    std::string pdbSig, pdbGuid;
    u32 pdbAge, pdbTimestamp;
    bool hasPdbAge, hasPdbTimestamp;
    std::wstring pdbPath;
    bool hasPdbPath;
    std::vector<SecRec> sections;
    ModRec()
        : base(0), end(0), size(0), timestamp(0), checksum(0),
          hasImagePath(false), hasModuleName(false), hasSymbolFile(false),
          hasVersion(false), fileFlags(0), fileOs(0), fileType(0), fileSubtype(0),
          hasPe(false), entry(0), peMachine(0), peSubsystem(0),
          pdbAge(0), pdbTimestamp(0), hasPdbAge(false), hasPdbTimestamp(false),
          hasPdbPath(false) {}
};

static std::wstring FormatVersion(u32 ms, u32 ls) {
    wchar_t buf[64];
    swprintf_s(buf, L"%u.%u.%u.%u",
               (unsigned)(ms >> 16), (unsigned)(ms & 0xffff),
               (unsigned)(ls >> 16), (unsigned)(ls & 0xffff));
    return std::wstring(buf);
}

static std::string FormatGuid(const BYTE* g) {
    char buf[64];
    sprintf_s(buf, "%08x-%04x-%04x-%02x%02x-%02x%02x%02x%02x%02x%02x",
              (unsigned)RdU32(g), (unsigned)RdU16(g + 4), (unsigned)RdU16(g + 6),
              g[8], g[9], g[10], g[11], g[12], g[13], g[14], g[15]);
    return std::string(buf);
}

static void ParseCvRecord(ModRec& m, const BYTE* p, size_t len) {
    if (len >= 4 && memcmp(p, "RSDS", 4) == 0 && len >= 24) {
        m.pdbSig = "rsds";
        m.pdbGuid = FormatGuid(p + 4);
        m.pdbAge = RdU32(p + 20);
        m.hasPdbAge = true;
        std::string path;
        for (size_t i = 24; i < len && p[i]; i++) path.push_back((char)p[i]);
        m.pdbPath = WidenAnsi(path.c_str());
        m.hasPdbPath = true;
    } else if (len >= 16 && memcmp(p, "NB10", 4) == 0) {
        m.pdbSig = "nb10";
        m.pdbTimestamp = RdU32(p + 8);
        m.hasPdbTimestamp = true;
        m.pdbAge = RdU32(p + 12);
        m.hasPdbAge = true;
        std::string path;
        for (size_t i = 16; i < len && p[i]; i++) path.push_back((char)p[i]);
        m.pdbPath = WidenAnsi(path.c_str());
        m.hasPdbPath = true;
    }
}

static void ParsePe(Ctx& c, ModRec& m) {
    m.hasPe = false;
    m.sections.clear();
    u8 dos[0x40];
    if (!ReadMem(c, m.base, dos, sizeof(dos))) return;
    if (dos[0] != 'M' || dos[1] != 'Z') return;
    u32 peOff = RdU32(dos + 0x3c);
    if (peOff == 0 || peOff > 0x1000000) return;
    u8 nt[24];
    if (!ReadMem(c, m.base + peOff, nt, sizeof(nt))) return;
    if (RdU32(nt) != 0x00004550u) return;
    u16 numSec = RdU16(nt + 6);
    u16 optSize = RdU16(nt + 20);
    if (numSec == 0 || numSec > 256 || optSize < 2 || optSize > 4096) return;
    std::vector<BYTE> opt(optSize);
    if (!ReadMem(c, m.base + peOff + 24, opt.data(), optSize)) return;
    u16 magic = RdU16(opt.data());
    bool pe32plus = (magic == 0x20b);
    m.peMachine = RdU16(nt + 4);
    u32 entryRva = RdU32(opt.data() + 16);
    m.entry = m.base + entryRva;
    if (optSize >= 70) m.peSubsystem = RdU16(opt.data() + 68);
    m.hasPe = true;

    // Data directories: Debug directory (index 6)
    u32 ddOff = pe32plus ? 112 : 96;
    if (optSize >= ddOff + 7 * 8) {
        u32 dbgRva = RdU32(opt.data() + ddOff + 6 * 8);
        u32 dbgSize = RdU32(opt.data() + ddOff + 6 * 8 + 4);
        if (dbgRva && dbgSize >= 28) {
            u32 nEnt = dbgSize / 28;
            if (nEnt > 64) nEnt = 64;
            std::vector<BYTE> dbg((size_t)nEnt * 28);
            if (ReadMem(c, m.base + dbgRva, dbg.data(), (ULONG)dbg.size())) {
                for (u32 i = 0; i < nEnt && m.pdbSig.empty(); i++) {
                    const BYTE* de = dbg.data() + (size_t)i * 28;
                    u32 type = RdU32(de + 12);
                    u32 sz = RdU32(de + 16);
                    u32 addr = RdU32(de + 20);
                    if (type == 2 && sz > 4 && sz < 65536 && addr) {
                        std::vector<BYTE> cv(sz);
                        if (ReadMem(c, m.base + addr, cv.data(), sz)) {
                            ParseCvRecord(m, cv.data(), cv.size());
                        }
                    }
                }
            }
        }
    }

    size_t secOff = 24 + (size_t)optSize;
    std::vector<BYTE> secs((size_t)numSec * 40);
    if (!ReadMem(c, m.base + peOff + secOff, secs.data(), (ULONG)secs.size())) return;
    for (u16 i = 0; i < numSec; i++) {
        const BYTE* s = secs.data() + (size_t)i * 40;
        SecRec sr;
        sr.index = i;
        sr.name = WidenAsciiBytes(s, 8);
        sr.vsize = RdU32(s + 8);
        sr.vaddr = RdU32(s + 12);
        sr.rawSize = RdU32(s + 16);
        sr.rawPtr = RdU32(s + 20);
        sr.characteristics = RdU32(s + 36);
        sr.start = m.base + sr.vaddr;
        u32 span = sr.vsize > sr.rawSize ? sr.vsize : sr.rawSize;
        if (span == 0) span = 0x1000;
        sr.end = sr.start + span;
        m.sections.push_back(sr);
    }
}

// ---------------------------------------------------------------------------
// Context registers

static bool ReadRegByName(Ctx& c, const char* name, u64& out) {
    if (!c.regs) return false;
    ULONG idx = 0;
    if (FAILED(c.regs->GetIndexByName(name, &idx))) return false;
    DEBUG_VALUE v;
    memset(&v, 0, sizeof(v));
    if (FAILED(c.regs->GetValue(idx, &v))) return false;
    switch (v.Type) {
        case DEBUG_VALUE_INT8:  out = (u8)v.I8; return true;
        case DEBUG_VALUE_INT16: out = (u16)v.I16; return true;
        case DEBUG_VALUE_INT32: out = (u32)v.I32; return true;
        case DEBUG_VALUE_INT64: out = v.I64; return true;
        default: return false;
    }
}

static std::string RegField(Ctx& c, const char* name) {
    u64 v = 0;
    if (!ReadRegByName(c, name, v)) return "-";
    return HexU64(v);
}

// ---------------------------------------------------------------------------
// Emit CAP / ENV

static void EmitEnv(Ctx& c);

static void EmitCapAndEnv(Ctx& c) {
    // CAP
    u64 streamMask = 0;
    if (c.directoryValid) {
        for (std::map<ULONG, StreamEntry>::iterator it = c.dir.begin(); it != c.dir.end(); ++it) {
            if (it->first < 64) streamMask |= (1ull << it->first);
        }
    } else {
        for (ULONG t = 0; t <= 24; t++) {
            if (StreamPresent(c, t)) streamMask |= (1ull << t);
        }
    }
    ULONG dclass = 0, dqual = 0;
    if (c.ctl) c.ctl->GetDebuggeeType(&dclass, &dqual);

    bool hasThreads = StreamPresent(c, ST_THREAD_LIST) || StreamPresent(c, ST_THREAD_EX_LIST);
    if (!hasThreads && c.sys) {
        ULONG n = 0;
        if (SUCCEEDED(c.sys->GetNumberThreads(&n)) && n > 0) hasThreads = true;
    }
    bool hasModules = StreamPresent(c, ST_MODULE_LIST);
    if (!hasModules && c.sym) {
        ULONG loaded = 0, unloaded = 0;
        if (SUCCEEDED(c.sym->GetNumberModules(&loaded, &unloaded)) && loaded > 0) hasModules = true;
    }
    u64 peb = GetPebAddress(c);
    // GetPebAddress may populate c.pebOk; if PEB was cached by EnsureThreads check again.
    if (!c.pebOk && peb) c.pebOk = true;

    std::vector<std::string> f;
    f.push_back(HexU64(streamMask));
    f.push_back(BoolStr(StreamPresent(c, ST_MEMORY_INFO)));
    f.push_back(BoolStr(StreamPresent(c, ST_MEMORY64_LIST)));
    f.push_back(BoolStr(StreamPresent(c, ST_MEMORY_LIST)));
    f.push_back(BoolStr(hasThreads));
    f.push_back(BoolStr(StreamPresent(c, ST_THREAD_INFO)));
    f.push_back(BoolStr(StreamPresent(c, ST_THREAD_NAMES)));
    f.push_back(BoolStr(hasModules));
    f.push_back(BoolStr(StreamPresent(c, ST_UNLOADED_MODULE)));
    f.push_back(BoolStr(StreamPresent(c, ST_MISC_INFO)));
    f.push_back(BoolStr(StreamPresent(c, ST_SYSTEM_MEMORY)));
    f.push_back(BoolStr(StreamPresent(c, ST_PROCESS_VM)));
    f.push_back(BoolStr(StreamPresent(c, ST_EXCEPTION)));
    f.push_back(BoolStr(StreamPresent(c, ST_HANDLE_DATA)));
    f.push_back(BoolStr(StreamPresent(c, ST_COMMENT_A) || StreamPresent(c, ST_COMMENT_W)));
    f.push_back(BoolStr(StreamPresent(c, ST_FUNCTION_TABLE)));
    f.push_back(BoolStr(c.directoryValid));
    f.push_back(BoolStr(c.pebOk && c.pebAddr != 0));
    f.push_back(BoolStr(StreamPresent(c, ST_SYSTEM_INFO)));
    c.proto->Emit("#CAP", f);

    EmitEnv(c);
}

static void EmitEnv(Ctx& c) {
    ULONG dclass = 0, dqual = 0;
    if (c.ctl) c.ctl->GetDebuggeeType(&dclass, &dqual);
    ULONG page = 0;
    bool hasPage = false;
    std::vector<BYTE> sm;
    if (ReadDumpStream(c, ST_SYSTEM_MEMORY, sm) && sm.size() >= 4 + sizeof(MINIDUMP_SYSTEM_MEMORY_INFO_1)) {
        MINIDUMP_SYSTEM_MEMORY_INFO_1 info;
        memset(&info, 0, sizeof(info));
        memcpy(&info, sm.data(), sm.size() < sizeof(info) ? sm.size() : sizeof(info));
        page = info.BasicInfo.PageSize;
        hasPage = page != 0;
    }
    if (!hasPage && c.ctl) {
        ULONG ps = 0;
        if (SUCCEEDED(c.ctl->GetPageSize(&ps)) && ps) { page = ps; hasPage = true; }
    }
    if (!hasPage) page = 0x1000;

    u32 major = 0, minor = 0, build = 0;
    bool hm = false, hn = false, hb = false;
    GetOsVersion(c, major, minor, build, hm, hn, hb);

    std::vector<std::string> f;
    f.push_back(HexU64(dclass));
    f.push_back(HexU64(dqual));
    f.push_back(HexU64(c.machine));
    f.push_back(HexU64(c.ptrSize));
    f.push_back(HexU64(page));
    f.push_back(BoolStr(dclass == 2));
    f.push_back(BoolStr(c.is64));
    f.push_back(hm ? HexU64(major) : std::string("-"));
    f.push_back(hn ? HexU64(minor) : std::string("-"));
    f.push_back(hb ? HexU64(build) : std::string("-"));
    c.proto->Emit("#ENV", f);
}

// ---------------------------------------------------------------------------
// info section

static void EmitSys(Ctx& c) {
    std::vector<BYTE> data;
    if (!ReadDumpStream(c, ST_SYSTEM_INFO, data) || data.size() < 32) return;
    MINIDUMP_SYSTEM_INFO si;
    memset(&si, 0, sizeof(si));
    memcpy(&si, data.data(), data.size() < sizeof(si) ? data.size() : sizeof(si));
    std::wstring csd;
    bool csdOk = false;
    if (si.CSDVersionRva) ReadRvaString(c, si.CSDVersionRva, csd, csdOk);
    std::vector<std::string> f;
    f.push_back(HexU64(si.ProcessorArchitecture));
    f.push_back(HexU64(si.ProcessorLevel));
    f.push_back(HexU64(si.ProcessorRevision));
    f.push_back(HexU64(si.NumberOfProcessors));
    f.push_back(HexU64(si.ProductType));
    f.push_back(HexU64(si.MajorVersion));
    f.push_back(HexU64(si.MinorVersion));
    f.push_back(HexU64(si.BuildNumber));
    f.push_back(HexU64(si.PlatformId));
    f.push_back(csdOk ? HexWide(csd) : NullWide());
    f.push_back(HexU64(si.SuiteMask));
    size_t cpuLen = data.size() > 32 ? data.size() - 32 : 0;
    if (cpuLen > 32) cpuLen = 32;
    f.push_back(HexBytes(cpuLen ? data.data() + 32 : NULL, cpuLen));
    c.proto->Emit("#SYS", f);
}

static void EmitMisc(Ctx& c) {
    std::vector<BYTE> d;
    if (!ParseMiscInfoBytes(c, d)) return;
    MINIDUMP_MISC_INFO_5 mi;
    memset(&mi, 0, sizeof(mi));
    size_t copy = d.size() < sizeof(mi) ? d.size() : sizeof(mi);
    memcpy(&mi, d.data(), copy);
    size_t sz = d.size();
    std::vector<std::string> f;
    f.push_back(HexU64(mi.SizeOfInfo));
    f.push_back(MiscHas(d, 4, 4) ? HexU64(mi.Flags1) : "-");
    if (sz >= 12) f.push_back(HexU64(mi.ProcessId)); else f.push_back("-");
    f.push_back(MiscHas(d, 12, 4) ? HexU64(mi.ProcessCreateTime) : "-");
    f.push_back(MiscHas(d, 16, 4) ? HexU64(mi.ProcessUserTime) : "-");
    f.push_back(MiscHas(d, 20, 4) ? HexU64(mi.ProcessKernelTime) : "-");
    const size_t p2 = offsetof(MINIDUMP_MISC_INFO_2, ProcessorMaxMhz);
    f.push_back(sz >= p2 + 20 ? HexU64(mi.ProcessorMaxMhz) : "-");
    f.push_back(sz >= p2 + 20 ? HexU64(mi.ProcessorCurrentMhz) : "-");
    f.push_back(sz >= p2 + 20 ? HexU64(mi.ProcessorMhzLimit) : "-");
    f.push_back(sz >= p2 + 20 ? HexU64(mi.ProcessorMaxIdleState) : "-");
    f.push_back(sz >= p2 + 20 ? HexU64(mi.ProcessorCurrentIdleState) : "-");
    const size_t p3 = offsetof(MINIDUMP_MISC_INFO_3, ProcessIntegrityLevel);
    const bool has3 = sz >= p3 + 16;
    f.push_back(has3 ? HexU64(mi.ProcessIntegrityLevel) : "-");
    f.push_back(has3 ? HexU64(mi.ProcessExecuteFlags) : "-");
    f.push_back(has3 ? HexU64(mi.ProtectedProcess) : "-");
    f.push_back(has3 ? HexU64(mi.TimeZoneId) : "-");
    const size_t tzOff = offsetof(MINIDUMP_MISC_INFO_3, TimeZone);
    const bool hasTz = sz >= tzOff + sizeof(TIME_ZONE_INFORMATION);
    f.push_back(hasTz ? HexU64((u32)mi.TimeZone.Bias) : "-");
    f.push_back(hasTz ? HexWide(TrimWide(mi.TimeZone.StandardName, 32)) : "-");
    f.push_back(hasTz ? HexWide(TrimWide(mi.TimeZone.DaylightName, 32)) : "-");
    const size_t b4 = offsetof(MINIDUMP_MISC_INFO_4, BuildString);
    const size_t dbg4 = offsetof(MINIDUMP_MISC_INFO_4, DbgBldStr);
    f.push_back(sz >= b4 + sizeof(mi.BuildString) ? HexWide(TrimWide(mi.BuildString, 260)) : "-");
    f.push_back(sz >= dbg4 + sizeof(mi.DbgBldStr) ? HexWide(TrimWide(mi.DbgBldStr, 40)) : "-");
    const size_t pc = offsetof(MINIDUMP_MISC_INFO_5, ProcessCookie);
    f.push_back(sz >= pc + 4 ? HexU64(mi.ProcessCookie) : "-");
    c.proto->Emit("#MISC", f);
}

static void EmitSysMem(Ctx& c) {
    std::vector<BYTE> d;
    if (!ReadDumpStream(c, ST_SYSTEM_MEMORY, d) || d.size() < 4) return;
    u16 revision = RdU16(d.data());
    u16 flags = RdU16(d.data() + 2);
    std::vector<std::string> h;
    h.push_back(HexU64(revision));
    h.push_back(HexU64(flags));
    h.push_back(HexU64(d.size()));
    c.proto->Emit("#SYSMEM", h);

    if (d.size() >= sizeof(MINIDUMP_SYSTEM_MEMORY_INFO_1)) {
        MINIDUMP_SYSTEM_MEMORY_INFO_1 info;
        memset(&info, 0, sizeof(info));
        memcpy(&info, d.data(), sizeof(info));
        std::vector<std::string> f;
        f.push_back(HexU64(info.BasicInfo.TimerResolution));
        f.push_back(HexU64(info.BasicInfo.PageSize));
        f.push_back(HexU64(info.BasicInfo.NumberOfPhysicalPages));
        f.push_back(HexU64(info.BasicInfo.LowestPhysicalPageNumber));
        f.push_back(HexU64(info.BasicInfo.HighestPhysicalPageNumber));
        f.push_back(HexU64(info.BasicInfo.AllocationGranularity));
        f.push_back(HexU64(info.BasicInfo.MinimumUserModeAddress));
        f.push_back(HexU64(info.BasicInfo.MaximumUserModeAddress));
        f.push_back(HexU64(info.BasicInfo.ActiveProcessorsAffinityMask));
        f.push_back(HexU64(info.BasicInfo.NumberOfProcessors));
        c.proto->Emit("#SYSMEM_BASIC", f);

        f.clear();
        f.push_back(HexU64(info.FileCacheInfo.CurrentSize));
        f.push_back(HexU64(info.FileCacheInfo.PeakSize));
        f.push_back(HexU64(info.FileCacheInfo.PageFaultCount));
        f.push_back(HexU64(info.FileCacheInfo.MinimumWorkingSet));
        f.push_back(HexU64(info.FileCacheInfo.MaximumWorkingSet));
        f.push_back(HexU64(info.FileCacheInfo.CurrentSizeIncludingTransitionInPages));
        f.push_back(HexU64(info.FileCacheInfo.PeakSizeIncludingTransitionInPages));
        f.push_back(HexU64(info.FileCacheInfo.TransitionRePurposeCount));
        f.push_back(HexU64(info.FileCacheInfo.Flags));
        c.proto->Emit("#SYSMEM_FILECACHE", f);

        f.clear();
        f.push_back(HexU64(info.BasicPerfInfo.AvailablePages));
        f.push_back(HexU64(info.BasicPerfInfo.CommittedPages));
        f.push_back(HexU64(info.BasicPerfInfo.CommitLimit));
        f.push_back(HexU64(info.BasicPerfInfo.PeakCommitment));
        c.proto->Emit("#SYSMEM_BASICPERF", f);

        bool has2 = d.size() >= sizeof(MINIDUMP_SYSTEM_MEMORY_INFO_2);
        MINIDUMP_SYSTEM_MEMORY_INFO_2 info2;
        memset(&info2, 0, sizeof(info2));
        if (has2) memcpy(&info2, d.data(), sizeof(info2));
        const MINIDUMP_SYSTEM_PERFORMANCE_INFORMATION& pi = info.PerfInfo;
        const MINIDUMP_SYSTEM_PERFORMANCE_INFORMATION_2& p2 = info2.PerfInfo;
        f.clear();
#define PUSH(var) f.push_back(HexU64((var)))
        PUSH(pi.IdleProcessTime); PUSH(pi.IoReadTransferCount); PUSH(pi.IoWriteTransferCount);
        PUSH(pi.IoOtherTransferCount); PUSH(pi.IoReadOperationCount); PUSH(pi.IoWriteOperationCount);
        PUSH(pi.IoOtherOperationCount); PUSH(pi.AvailablePages); PUSH(pi.CommittedPages);
        PUSH(pi.CommitLimit); PUSH(pi.PeakCommitment); PUSH(pi.PageFaultCount);
        PUSH(pi.CopyOnWriteCount); PUSH(pi.TransitionCount); PUSH(pi.CacheTransitionCount);
        PUSH(pi.DemandZeroCount); PUSH(pi.PageReadCount); PUSH(pi.PageReadIoCount);
        PUSH(pi.CacheReadCount); PUSH(pi.CacheIoCount); PUSH(pi.DirtyPagesWriteCount);
        PUSH(pi.DirtyWriteIoCount); PUSH(pi.MappedPagesWriteCount); PUSH(pi.MappedWriteIoCount);
        PUSH(pi.PagedPoolPages); PUSH(pi.NonPagedPoolPages); PUSH(pi.PagedPoolAllocs);
        PUSH(pi.PagedPoolFrees); PUSH(pi.NonPagedPoolAllocs); PUSH(pi.NonPagedPoolFrees);
        PUSH(pi.FreeSystemPtes); PUSH(pi.ResidentSystemCodePage); PUSH(pi.TotalSystemDriverPages);
        PUSH(pi.TotalSystemCodePages); PUSH(pi.NonPagedPoolLookasideHits);
        PUSH(pi.PagedPoolLookasideHits); PUSH(pi.AvailablePagedPoolPages);
        PUSH(pi.ResidentSystemCachePage); PUSH(pi.ResidentPagedPoolPage);
        PUSH(pi.ResidentSystemDriverPage); PUSH(pi.CcFastReadNoWait); PUSH(pi.CcFastReadWait);
        PUSH(pi.CcFastReadResourceMiss); PUSH(pi.CcFastReadNotPossible);
        PUSH(pi.CcFastMdlReadNoWait); PUSH(pi.CcFastMdlReadWait);
        PUSH(pi.CcFastMdlReadResourceMiss); PUSH(pi.CcFastMdlReadNotPossible);
        PUSH(pi.CcMapDataNoWait); PUSH(pi.CcMapDataWait); PUSH(pi.CcMapDataNoWaitMiss);
        PUSH(pi.CcMapDataWaitMiss); PUSH(pi.CcPinMappedDataCount); PUSH(pi.CcPinReadNoWait);
        PUSH(pi.CcPinReadWait); PUSH(pi.CcPinReadNoWaitMiss); PUSH(pi.CcPinReadWaitMiss);
        PUSH(pi.CcCopyReadNoWait); PUSH(pi.CcCopyReadWait); PUSH(pi.CcCopyReadNoWaitMiss);
        PUSH(pi.CcCopyReadWaitMiss); PUSH(pi.CcMdlReadNoWait); PUSH(pi.CcMdlReadWait);
        PUSH(pi.CcMdlReadNoWaitMiss); PUSH(pi.CcMdlReadWaitMiss); PUSH(pi.CcReadAheadIos);
        PUSH(pi.CcLazyWriteIos); PUSH(pi.CcLazyWritePages); PUSH(pi.CcDataFlushes);
        PUSH(pi.CcDataPages); PUSH(pi.ContextSwitches); PUSH(pi.FirstLevelTbFills);
        PUSH(pi.SecondLevelTbFills); PUSH(pi.SystemCalls); PUSH(pi.CcTotalDirtyPages);
        PUSH(pi.CcDirtyPageThreshold); PUSH(pi.ResidentAvailablePages); PUSH(pi.SharedCommittedPages);
        if (has2) {
            PUSH(p2.MdlPagesAllocated); PUSH(p2.PfnDatabaseCommittedPages);
            PUSH(p2.SystemPageTableCommittedPages); PUSH(p2.ContiguousPagesAllocated);
        } else {
            f.push_back("-"); f.push_back("-"); f.push_back("-"); f.push_back("-");
        }
#undef PUSH
        c.proto->Emit("#SYSMEM_PERF", f);
    }
}

static void EmitVmCnt(Ctx& c) {
    std::vector<BYTE> d;
    if (!ReadDumpStream(c, ST_PROCESS_VM, d) || d.size() < 4) return;
    u16 rev = RdU16(d.data());
    u16 flags = d.size() >= 4 ? RdU16(d.data() + 2) : 0;
    MINIDUMP_PROCESS_VM_COUNTERS_2 v;
    memset(&v, 0, sizeof(v));
    size_t copy = d.size() < sizeof(v) ? d.size() : sizeof(v);
    memcpy(&v, d.data(), copy);
    size_t sz = d.size();

    std::vector<std::string> f;
    f.push_back(HexU64(rev));
    f.push_back(HexU64(flags));
    f.push_back(HexU64(v.PageFaultCount));
    f.push_back(HexU64(v.PeakWorkingSetSize));
    f.push_back(HexU64(v.WorkingSetSize));
    f.push_back(HexU64(v.QuotaPeakPagedPoolUsage));
    f.push_back(HexU64(v.QuotaPagedPoolUsage));
    f.push_back(HexU64(v.QuotaPeakNonPagedPoolUsage));
    f.push_back(HexU64(v.QuotaNonPagedPoolUsage));
    f.push_back(HexU64(v.PagefileUsage));
    f.push_back(HexU64(v.PeakPagefileUsage));
    bool hasVirt = (flags & MINIDUMP_PROCESS_VM_COUNTERS_VIRTUALSIZE) && sz >= offsetof(MINIDUMP_PROCESS_VM_COUNTERS_2, PeakVirtualSize) + 16;
    f.push_back(hasVirt ? HexU64(v.PeakVirtualSize) : "-");
    f.push_back(hasVirt ? HexU64(v.VirtualSize) : "-");
    bool hasEx = (flags & MINIDUMP_PROCESS_VM_COUNTERS_EX) && sz >= offsetof(MINIDUMP_PROCESS_VM_COUNTERS_2, PrivateUsage) + 8;
    f.push_back(hasEx ? HexU64(v.PrivateUsage) : "-");
    bool hasEx2 = (flags & MINIDUMP_PROCESS_VM_COUNTERS_EX2) && sz >= offsetof(MINIDUMP_PROCESS_VM_COUNTERS_2, SharedCommitUsage) + 8;
    f.push_back(hasEx2 ? HexU64(v.PrivateWorkingSetSize) : "-");
    f.push_back(hasEx2 ? HexU64(v.SharedCommitUsage) : "-");
    bool hasJob = (flags & MINIDUMP_PROCESS_VM_COUNTERS_JOB) && sz >= offsetof(MINIDUMP_PROCESS_VM_COUNTERS_2, JobTotalCommitLimit) + 8;
    f.push_back(hasJob ? HexU64(v.JobSharedCommitUsage) : "-");
    f.push_back(hasJob ? HexU64(v.JobPrivateCommitUsage) : "-");
    f.push_back(hasJob ? HexU64(v.JobPeakPrivateCommitUsage) : "-");
    f.push_back(hasJob ? HexU64(v.JobPrivateCommitLimit) : "-");
    f.push_back(hasJob ? HexU64(v.JobTotalCommitLimit) : "-");
    c.proto->Emit("#VMCNT", f);
}

static void EmitProc(Ctx& c) {
    u32 pid = 0;
    bool hasPid = false;
    std::vector<BYTE> d;
    if (ParseMiscInfoBytes(c, d) && d.size() >= 12) {
        pid = RdU32(d.data() + 8);
        hasPid = true;
    }
    u64 peb = GetPebAddress(c);
    if (!peb && c.sys) {
        // derived from current TEB
        peb = GetPebAddress(c);
    }
    ULONG64 handle = 0;
    bool hasHandle = false;
    if (c.sys && SUCCEEDED(c.sys->GetCurrentProcessHandle(&handle))) hasHandle = true;
    std::wstring exe;
    bool hasExe = false;
    if (c.sys) {
        char buf[1024];
        memset(buf, 0, sizeof(buf));
        ULONG sz = 0;
        if (SUCCEEDED(c.sys->GetCurrentProcessExecutableName(buf, sizeof(buf), &sz)) && buf[0]) {
            exe = WidenAnsi(buf);
            hasExe = true;
        }
        if (!hasPid) {
            ULONG id = 0;
            if (SUCCEEDED(c.sys->GetCurrentProcessId(&id))) { pid = id; hasPid = true; }
        }
    }
    if (!hasPid && peb) {
        PebOff po;
        if (GetPebOffsets(c, po)) {
            // PEB has no PID directly; TEB ClientId may; fallback: 0 unknown
        }
    }
    std::vector<std::string> f;
    f.push_back(hasPid ? HexU64(pid) : "-");
    f.push_back(peb ? HexU64(peb) : "-");
    f.push_back(hasHandle ? HexU64(handle) : "-");
    f.push_back(hasExe ? HexWide(exe) : "-");
    c.proto->Emit("#PROC", f);
}

// ---------------------------------------------------------------------------
// process section

static void ReadEnvStrings(Ctx& c, u64 addr, std::vector<std::wstring>& out) {
    out.clear();
    if (!addr) return;
    u64 cur = addr;
    std::wstring current;
    bool any = false;
    const size_t kChunkChars = 512;
    int guard = 0;
    while (guard++ < 4096 && out.size() < 4096) {
        std::vector<BYTE> buf(kChunkChars * 2);
        if (!ReadMem(c, cur, buf.data(), (ULONG)buf.size())) {
            // try a small tail byte-by-byte? stop to keep it fast
            break;
        }
        any = true;
        bool done = false;
        for (size_t i = 0; i < kChunkChars; i++) {
            wchar_t ch = (wchar_t)RdU16(buf.data() + i * 2);
            if (ch == 0) {
                if (current.empty()) { done = true; break; }
                out.push_back(current);
                current.clear();
            } else {
                current.push_back(ch);
            }
        }
        if (done) break;
        cur += (u64)kChunkChars * 2;
        if (!any) break;
    }
    if (!current.empty()) out.push_back(current);
}

static void EmitProcess(Ctx& c) {
    u64 peb = GetPebAddress(c);
    if (!peb) return;
    PebOff po;
    if (!GetPebOffsets(c, po)) return;

    u64 imageBase = 0, ldr = 0, params = 0, heap = 0, apiSet = 0, heapsPtr = 0;
    bool hasImage = ReadPtrAt(c, peb, po.imageBase, &imageBase);
    bool hasLdr = ReadPtrAt(c, peb, po.ldr, &ldr);
    bool hasParams = ReadPtrAt(c, peb, po.processParameters, &params);
    bool hasHeap = ReadPtrAt(c, peb, po.processHeap, &heap);
    bool hasApi = ReadPtrAt(c, peb, po.apiSetMap, &apiSet);
    bool hasHeapsPtr = ReadPtrAt(c, peb, po.processHeaps, &heapsPtr);
    u8 being = 0; bool hasBeing = ReadU8(c, peb + po.beingDebugged, &being);
    u32 ntGlobal = 0; bool hasNtGlobal = ReadU32(c, peb + po.ntGlobalFlag, &ntGlobal);
    u32 osMaj = 0, osMin = 0; u16 osBuild = 0;
    bool hasOsMaj = ReadU32(c, peb + po.osMajor, &osMaj);
    bool hasOsMin = ReadU32(c, peb + po.osMinor, &osMin);
    bool hasOsBuild = ReadU16(c, peb + po.osBuild, &osBuild);
    u32 numHeaps = 0; bool hasNumHeaps = ReadU32(c, peb + po.numberOfHeaps, &numHeaps);

    std::vector<std::string> f;
    f.push_back(HexU64(peb));
    f.push_back(hasImage ? HexU64(imageBase) : "-");
    f.push_back(hasLdr ? HexU64(ldr) : "-");
    f.push_back(hasParams ? HexU64(params) : "-");
    f.push_back(hasHeap ? HexU64(heap) : "-");
    f.push_back(hasApi ? HexU64(apiSet) : "-");
    f.push_back(hasBeing ? BoolStr(being != 0) : "-");
    f.push_back(hasNtGlobal ? HexU64(ntGlobal) : "-");
    f.push_back(hasOsMaj ? HexU64(osMaj) : "-");
    f.push_back(hasOsMin ? HexU64(osMin) : "-");
    f.push_back(hasOsBuild ? HexU64(osBuild) : "-");
    f.push_back(hasNumHeaps ? HexU64(numHeaps) : "-");
    f.push_back(hasHeapsPtr ? HexU64(heapsPtr) : "-");
    c.proto->Emit("#PEB", f);

    if (hasNumHeaps && heapsPtr && numHeaps > 0 && numHeaps <= 4096) {
        for (u32 i = 0; i < numHeaps; i++) {
            u64 h = 0;
            if (!ReadPtrAt(c, heapsPtr, (u64)i * c.ptrSize, &h)) continue;
            if (!h) continue;
            std::vector<std::string> hf;
            hf.push_back(HexU64(i));
            hf.push_back(HexU64(h));
            hf.push_back(BoolStr(hasHeap && h == heap));
            c.proto->Emit("#HEAP", hf);
        }
    }

    if (hasParams && params) {
        ParamOff o;
        if (GetParamOffsets(c, o)) {
            u32 flags = 0, dbgFlags = 0;
            bool hasFlags = ReadU32(c, params + o.flags, &flags);
            bool hasDbgFlags = ReadU32(c, params + o.debugFlags, &dbgFlags);
            u64 consoleH = 0, sinH = 0, soutH = 0, serrH = 0;
            bool hasConsole = ReadPtrAt(c, params, o.consoleHandle, &consoleH);
            bool hasSin = ReadPtrAt(c, params, o.stdinH, &sinH);
            bool hasSout = ReadPtrAt(c, params, o.stdoutH, &soutH);
            bool hasSerr = ReadPtrAt(c, params, o.stderrH, &serrH);

            struct StrField { std::wstring s; bool ok; };
            StrField img, cmd, cwd, dll, title, desk, shell;
            ReadUnicodeStringAt(c, params, o.imagePath, img.s, img.ok);
            ReadUnicodeStringAt(c, params, o.commandLine, cmd.s, cmd.ok);
            ReadUnicodeStringAt(c, params, o.curDirDos, cwd.s, cwd.ok);
            ReadUnicodeStringAt(c, params, o.dllPath, dll.s, dll.ok);
            ReadUnicodeStringAt(c, params, o.windowTitle, title.s, title.ok);
            ReadUnicodeStringAt(c, params, o.desktopInfo, desk.s, desk.ok);
            ReadUnicodeStringAt(c, params, o.shellInfo, shell.s, shell.ok);

            u64 envPtr = 0;
            bool hasEnvPtr = ReadPtrAt(c, params, o.environment, &envPtr);
            std::vector<std::wstring> env;
            if (hasEnvPtr && envPtr) ReadEnvStrings(c, envPtr, env);

            std::vector<std::string> pf;
            pf.push_back(hasFlags ? HexU64(flags) : "-");
            pf.push_back(hasDbgFlags ? HexU64(dbgFlags) : "-");
            pf.push_back(hasConsole ? HexU64(consoleH) : "-");
            pf.push_back(hasSin ? HexU64(sinH) : "-");
            pf.push_back(hasSout ? HexU64(soutH) : "-");
            pf.push_back(hasSerr ? HexU64(serrH) : "-");
            pf.push_back(img.ok ? HexWide(img.s) : "-");
            pf.push_back(cmd.ok ? HexWide(cmd.s) : "-");
            pf.push_back(cwd.ok ? HexWide(cwd.s) : "-");
            pf.push_back(dll.ok ? HexWide(dll.s) : "-");
            pf.push_back(title.ok ? HexWide(title.s) : "-");
            pf.push_back(desk.ok ? HexWide(desk.s) : "-");
            pf.push_back(shell.ok ? HexWide(shell.s) : "-");
            pf.push_back(env.empty() ? "0" : HexU64(env.size()));
            c.proto->Emit("#PARAM", pf);

            for (size_t i = 0; i < env.size(); i++) {
                std::vector<std::string> ef;
                ef.push_back(HexU64(i));
                ef.push_back(HexWide(env[i]));
                c.proto->Emit("#ENVSTR", ef);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// threads section

static void EmitThreads(Ctx& c) {
    EnsureThreads(c);
    for (size_t i = 0; i < c.threads.size(); i++) {
        const ThreadRec& t = c.threads[i];
        std::vector<std::string> f;
        f.push_back(t.hasTid ? HexU64(t.tid) : "-");
        f.push_back(t.hasDbgId ? HexU64(t.dbgId) : "-");
        if (t.hasStream) {
            f.push_back(HexU64(t.suspendCount));
            f.push_back(HexU64(t.priorityClass));
            f.push_back(HexU64(t.priority));
        } else {
            f.push_back("-"); f.push_back("-"); f.push_back("-");
        }
        f.push_back(t.hasTeb ? HexU64(t.teb) : "-");
        f.push_back(t.hasPeb ? HexU64(t.peb) : "-");
        f.push_back(t.hasClient ? HexU64(t.clientPid) : "-");
        f.push_back(t.hasClient ? HexU64(t.clientTid) : "-");
        f.push_back(t.hasStack ? HexU64(t.stackStart) : "-");
        f.push_back(t.hasStack ? HexU64(t.stackSize) : "-");
        f.push_back(t.hasStackTeb ? HexU64(t.stackBase) : "-");
        f.push_back(t.hasStackTeb ? HexU64(t.stackLimit) : "-");
        f.push_back(t.hasStackTeb ? HexU64(t.deallocStack) : "-");
        f.push_back(t.hasLastError ? HexU64(t.lastError) : "-");
        f.push_back(t.hasTls ? HexU64(t.tls) : "-");
        f.push_back(t.hasCtx ? HexU64(t.ctxRva) : "-");
        f.push_back(t.hasCtx ? HexU64(t.ctxSize) : "-");
        f.push_back(t.hasBacking ? HexU64(t.backingStart) : "-");
        f.push_back(t.hasBacking ? HexU64(t.backingSize) : "-");
        c.proto->Emit("#THREAD", f);
    }

    if (!c.regs || !c.sys) return;
    ULONG cur = 0;
    bool haveCur = SUCCEEDED(c.sys->GetCurrentThreadId(&cur));
    for (size_t i = 0; i < c.threads.size(); i++) {
        const ThreadRec& t = c.threads[i];
        if (!t.hasDbgId) continue;
        if (FAILED(c.sys->SetCurrentThreadId(t.dbgId))) continue;
        u64 ip = 0, sp = 0, bp = 0;
        bool hip = SUCCEEDED(c.regs->GetInstructionOffset(&ip));
        bool hsp = SUCCEEDED(c.regs->GetStackOffset(&sp));
        bool hbp = SUCCEEDED(c.regs->GetFrameOffset(&bp));
        std::vector<std::string> f;
        f.push_back(t.hasTid ? HexU64(t.tid) : "-");
        f.push_back(HexU64(c.machine));
        f.push_back(t.hasCtx ? HexU64(t.ctxSize) : "-");
        f.push_back(hip ? HexU64(ip) : "-");
        f.push_back(hsp ? HexU64(sp) : "-");
        f.push_back(hbp ? HexU64(bp) : "-");
        if (c.machine == ARCH_AMD64) {
            { std::string fl = RegField(c, "eflags"); if (fl == "-") fl = RegField(c, "rflags"); if (fl == "-") fl = RegField(c, "efl"); f.push_back(fl); }
            f.push_back(RegField(c, "rax"));
            f.push_back(RegField(c, "rbx"));
            f.push_back(RegField(c, "rcx"));
            f.push_back(RegField(c, "rdx"));
            f.push_back(RegField(c, "rsi"));
            f.push_back(RegField(c, "rdi"));
            f.push_back(RegField(c, "r8"));
            f.push_back(RegField(c, "r9"));
            f.push_back(RegField(c, "r10"));
            f.push_back(RegField(c, "r11"));
            f.push_back(RegField(c, "r12"));
            f.push_back(RegField(c, "r13"));
            f.push_back(RegField(c, "r14"));
            f.push_back(RegField(c, "r15"));
            f.push_back(RegField(c, "fs_base"));
            f.push_back(RegField(c, "gs_base"));
            f.push_back(RegField(c, "dr0"));
            f.push_back(RegField(c, "dr1"));
            f.push_back(RegField(c, "dr2"));
            f.push_back(RegField(c, "dr3"));
            f.push_back(RegField(c, "dr6"));
            f.push_back(RegField(c, "dr7"));
        } else if (c.machine == ARCH_I386) {
            { std::string fl = RegField(c, "eflags"); if (fl == "-") fl = RegField(c, "rflags"); if (fl == "-") fl = RegField(c, "efl"); f.push_back(fl); }
            f.push_back(RegField(c, "eax"));
            f.push_back(RegField(c, "ebx"));
            f.push_back(RegField(c, "ecx"));
            f.push_back(RegField(c, "edx"));
            f.push_back(RegField(c, "esi"));
            f.push_back(RegField(c, "edi"));
            for (int k = 0; k < 8; k++) f.push_back("-"); // r8..r15
            f.push_back("-"); // fs_base
            f.push_back("-"); // gs_base
            f.push_back(RegField(c, "dr0"));
            f.push_back(RegField(c, "dr1"));
            f.push_back(RegField(c, "dr2"));
            f.push_back(RegField(c, "dr3"));
            f.push_back(RegField(c, "dr6"));
            f.push_back(RegField(c, "dr7"));
        } else {
            for (int k = 0; k < 23; k++) f.push_back("-");
        }
        c.proto->Emit("#CTX", f);
    }
    if (haveCur) c.sys->SetCurrentThreadId(cur);
}

// ---------------------------------------------------------------------------
// modules section

struct DbgModuleInfo {
    u64 base, size;
    u32 timestamp, checksum;
    std::wstring image, module, symbol;
};

static void CollectDbgModules(Ctx& c, std::vector<DbgModuleInfo>& out) {
    out.clear();
    if (!c.sym) return;
    ULONG loaded = 0, unloaded = 0;
    if (FAILED(c.sym->GetNumberModules(&loaded, &unloaded))) return;
    for (ULONG i = 0; i < loaded; i++) {
        DEBUG_MODULE_PARAMETERS p;
        memset(&p, 0, sizeof(p));
        if (FAILED(c.sym->GetModuleParameters(1, NULL, i, &p)) || p.Size == 0) continue;
        DbgModuleInfo m;
        m.base = p.Base;
        m.size = p.Size;
        m.timestamp = p.TimeDateStamp;
        m.checksum = p.Checksum;
        WCHAR buf[1024];
        memset(buf, 0, sizeof(buf));
        if (SUCCEEDED(c.sym->GetModuleNameStringWide(DEBUG_MODNAME_IMAGE, i, 0, buf, 1024, NULL)))
            m.image = buf;
        memset(buf, 0, sizeof(buf));
        if (SUCCEEDED(c.sym->GetModuleNameStringWide(DEBUG_MODNAME_MODULE, i, 0, buf, 1024, NULL)))
            m.module = buf;
        memset(buf, 0, sizeof(buf));
        if (SUCCEEDED(c.sym->GetModuleNameStringWide(DEBUG_MODNAME_SYMBOL_FILE, i, 0, buf, 1024, NULL)))
            m.symbol = buf;
        out.push_back(m);
    }
}

static const DbgModuleInfo* FindDbgModule(const std::vector<DbgModuleInfo>& mods, u64 base) {
    for (size_t i = 0; i < mods.size(); i++) {
        if (mods[i].base == base) return &mods[i];
    }
    return NULL;
}

static void EmitModules(Ctx& c) {
    std::vector<DbgModuleInfo> dbgMods;
    CollectDbgModules(c, dbgMods);
    std::vector<ModRec> mods;

    std::vector<BYTE> data;
    bool fromStream = false;
    if (ReadDumpStream(c, ST_MODULE_LIST, data) && data.size() >= 4) {
        u32 count = RdU32(data.data());
        size_t off = offsetof(MINIDUMP_MODULE_LIST, Modules);
        size_t stride = sizeof(MINIDUMP_MODULE);
        if (count < 100000 && off + (size_t)count * stride <= data.size()) {
            for (u32 i = 0; i < count; i++) {
                MINIDUMP_MODULE mm;
                memcpy(&mm, data.data() + off + (size_t)i * stride, sizeof(mm));
                ModRec m;
                m.base = mm.BaseOfImage;
                m.size = mm.SizeOfImage;
                m.end = m.base + m.size;
                m.timestamp = mm.TimeDateStamp;
                m.checksum = mm.CheckSum;
                m.source = "stream4";
                const DbgModuleInfo* dm = FindDbgModule(dbgMods, m.base);
                if (dm) {
                    if (!dm->symbol.empty()) { m.symbolFile = dm->symbol; m.hasSymbolFile = true; }
                }
                bool nameOk = false;
                std::wstring name;
                if (mm.ModuleNameRva && ReadRvaString(c, mm.ModuleNameRva, name, nameOk)) {
                    m.imagePath = name;
                    m.hasImagePath = true;
                } else if (dm && !dm->image.empty()) {
                    m.imagePath = dm->image;
                    m.hasImagePath = true;
                } else if (ReadRvaString(c, mm.ModuleNameRva, name, nameOk)) {
                    m.imagePath = name;
                    m.hasImagePath = true;
                }
                if (dm && !dm->module.empty()) {
                    m.moduleName = dm->module;
                    m.hasModuleName = true;
                } else if (m.hasImagePath) {
                    size_t pos = m.imagePath.find_last_of(L"\\/");
                    m.moduleName = (pos == std::wstring::npos) ? m.imagePath : m.imagePath.substr(pos + 1);
                    m.hasModuleName = true;
                }
                // VS_FIXEDFILEINFO
                const VS_FIXEDFILEINFO& vi = mm.VersionInfo;
                if (vi.dwSignature == 0xFEEF04BDu) {
                    m.hasVersion = true;
                    m.fileVersion = FormatVersion(vi.dwFileVersionMS, vi.dwFileVersionLS);
                    m.productVersion = FormatVersion(vi.dwProductVersionMS, vi.dwProductVersionLS);
                    m.fileFlags = vi.dwFileFlags;
                    m.fileOs = vi.dwFileOS;
                    m.fileType = vi.dwFileType;
                    m.fileSubtype = vi.dwFileSubtype;
                }
                // CvRecord
                if (mm.CvRecord.DataSize > 0 && mm.CvRecord.Rva) {
                    std::vector<BYTE> cv;
                    if (ReadRvaBytes(c, mm.CvRecord.Rva, mm.CvRecord.DataSize, cv)) {
                        ParseCvRecord(m, cv.data(), cv.size());
                    }
                }
                ParsePe(c, m);
                mods.push_back(m);
            }
            fromStream = true;
        }
    }
    if (!fromStream && !dbgMods.empty()) {
        for (size_t i = 0; i < dbgMods.size(); i++) {
            const DbgModuleInfo& dm = dbgMods[i];
            ModRec m;
            m.base = dm.base;
            m.size = dm.size;
            m.end = m.base + m.size;
            m.timestamp = dm.timestamp;
            m.checksum = dm.checksum;
            m.source = "dbgeng";
            m.imagePath = dm.image; m.hasImagePath = !dm.image.empty();
            m.moduleName = dm.module; m.hasModuleName = !dm.module.empty();
            m.symbolFile = dm.symbol; m.hasSymbolFile = !dm.symbol.empty();
            ParsePe(c, m);
            mods.push_back(m);
        }
    }
    if (!fromStream && dbgMods.empty()) {
        // Fallback: PEB.Ldr -> InMemoryOrderModuleList.
        u64 peb = GetPebAddress(c);
        PebOff po;
        if (peb && GetPebOffsets(c, po)) {
            u64 ldr = 0;
            if (ReadPtrAt(c, peb, po.ldr, &ldr) && ldr) {
                u64 listOff = (c.ptrSize == 8) ? 0x20 : 0x14;
                u64 linkOff = (c.ptrSize == 8) ? 0x10 : 0x8;
                u64 dllBaseOff = (c.ptrSize == 8) ? 0x30 : 0x18;
                u64 sizeOff = (c.ptrSize == 8) ? 0x40 : 0x20;
                u64 fullNameOff = (c.ptrSize == 8) ? 0x48 : 0x24;
                u64 baseNameOff = (c.ptrSize == 8) ? 0x58 : 0x2c;
                u64 head = ldr + listOff;
                u64 link = 0;
                if (ReadPtr(c, head, &link)) {
                    for (int guard = 0; guard < 4096 && link && link != head; guard++) {
                        u64 entry = link - linkOff;
                        u64 base = 0;
                        u32 sz = 0;
                        if (ReadPtrAt(c, entry, dllBaseOff, &base) &&
                            ReadU32(c, entry + sizeOff, &sz) && base && sz) {
                            ModRec m;
                            m.base = base; m.size = sz; m.end = base + sz;
                            m.source = "ldr";
                            std::wstring s;
                            bool ok = false;
                            ReadUnicodeStringAt(c, entry, fullNameOff, s, ok);
                            if (ok) { m.imagePath = s; m.hasImagePath = true; }
                            ReadUnicodeStringAt(c, entry, baseNameOff, s, ok);
                            if (ok) { m.moduleName = s; m.hasModuleName = true; }
                            ParsePe(c, m);
                            mods.push_back(m);
                        }
                        u64 next = 0;
                        if (!ReadPtr(c, link, &next) || !next) break;
                        link = next;
                    }
                }
            }
        }
    }

    for (size_t i = 0; i < mods.size(); i++) {
        const ModRec& m = mods[i];
        std::vector<std::string> f;
        f.push_back(HexU64(m.base));
        f.push_back(HexU64(m.end));
        f.push_back(HexU64(m.size));
        f.push_back(HexU64(m.timestamp));
        f.push_back(HexU64(m.checksum));
        f.push_back(m.hasImagePath ? HexWide(m.imagePath) : "-");
        f.push_back(m.hasModuleName ? HexWide(m.moduleName) : "-");
        f.push_back(m.source);
        f.push_back(m.hasSymbolFile ? HexWide(m.symbolFile) : "-");
        f.push_back(m.hasVersion ? HexWide(m.fileVersion) : "-");
        f.push_back(m.hasVersion ? HexWide(m.productVersion) : "-");
        f.push_back(m.hasVersion ? HexU64(m.fileFlags) : "-");
        f.push_back(m.hasVersion ? HexU64(m.fileOs) : "-");
        f.push_back(m.hasVersion ? HexU64(m.fileType) : "-");
        f.push_back(m.hasVersion ? HexU64(m.fileSubtype) : "-");
        f.push_back(m.hasPe ? HexU64(m.entry) : "-");
        f.push_back(m.hasPe ? HexU64(m.peMachine) : "-");
        f.push_back(m.hasPe ? HexU64(m.peSubsystem) : "-");
        f.push_back(m.pdbSig.empty() ? "-" : m.pdbSig);
        f.push_back(m.pdbGuid.empty() ? "-" : m.pdbGuid);
        f.push_back(m.hasPdbAge ? HexU64(m.pdbAge) : "-");
        f.push_back(m.hasPdbTimestamp ? HexU64(m.pdbTimestamp) : "-");
        f.push_back(m.hasPdbPath ? HexWide(m.pdbPath) : "-");
        c.proto->Emit("#MOD", f);

        for (size_t s = 0; s < m.sections.size(); s++) {
            const SecRec& sr = m.sections[s];
            std::vector<std::string> sf;
            sf.push_back(HexU64(m.base));
            sf.push_back(HexU64(sr.index));
            sf.push_back(HexWide(sr.name));
            sf.push_back(HexU64(sr.start));
            sf.push_back(HexU64(sr.end));
            sf.push_back(HexU64(sr.vsize));
            sf.push_back(HexU64(sr.vaddr));
            sf.push_back(HexU64(sr.rawSize));
            sf.push_back(HexU64(sr.rawPtr));
            sf.push_back(HexU64(sr.characteristics));
            c.proto->Emit("#MODSEC", sf);
        }
    }
}

// ---------------------------------------------------------------------------
// map section

struct MemRange { u64 base, end; MemRange() : base(0), end(0) {} MemRange(u64 b, u64 e) : base(b), end(e) {} };
static bool RangeLess(const MemRange& a, const MemRange& b) { return a.base < b.base; }

static std::vector<MemRange> CoalesceRanges(std::vector<MemRange> v) {
    std::sort(v.begin(), v.end(), RangeLess);
    std::vector<MemRange> out;
    for (size_t i = 0; i < v.size(); i++) {
        if (v[i].end <= v[i].base) continue;
        if (!out.empty() && v[i].base <= out.back().end) {
            if (v[i].end > out.back().end) out.back().end = v[i].end;
        } else {
            out.push_back(v[i]);
        }
    }
    return out;
}

struct RegionRec {
    u64 base, end, size;
    bool hasState, hasProtect, hasType, hasAllocBase, hasAllocProtect;
    u32 state, protect, type, allocProtect;
    u64 allocBase;
    u32 flags;
    RegionRec()
        : base(0), end(0), size(0), hasState(false), hasProtect(false), hasType(false),
          hasAllocBase(false), hasAllocProtect(false), state(0), protect(0), type(0),
          allocProtect(0), allocBase(0), flags(0) {}
};

static void EmitMap(Ctx& c) {
    std::vector<RegionRec> regions;
    std::vector<MemRange> saved;
    std::string mode = "none";
    const char* regionsSource = "engine";
    const char* savedSource = "none";

    bool hasMemInfo = StreamPresent(c, ST_MEMORY_INFO);
    bool hasMem64 = StreamPresent(c, ST_MEMORY64_LIST);
    bool hasMemList = StreamPresent(c, ST_MEMORY_LIST);

    // Saved ranges
    std::vector<BYTE> d;
    if (hasMem64 && ReadDumpStream(c, ST_MEMORY64_LIST, d) && d.size() >= 16) {
        u64 n = RdU64(d.data());
        size_t off = 16;
        if (n > 1000000) n = 1000000;
        if (off + (size_t)n * 16 <= d.size()) {
            for (u64 i = 0; i < n; i++) {
                const BYTE* p = d.data() + off + (size_t)i * 16;
                u64 start = RdU64(p);
                u64 sz = RdU64(p + 8);
                saved.push_back(MemRange(start, start + sz));
            }
            savedSource = "mem64";
        }
    } else if (hasMemList && ReadDumpStream(c, ST_MEMORY_LIST, d) && d.size() >= 4) {
        u32 n = RdU32(d.data());
        size_t off = offsetof(MINIDUMP_MEMORY_LIST, MemoryRanges);
        size_t stride = sizeof(MINIDUMP_MEMORY_DESCRIPTOR);
        if (n < 1000000 && off + (size_t)n * stride <= d.size()) {
            for (u32 i = 0; i < n; i++) {
                MINIDUMP_MEMORY_DESCRIPTOR md;
                memcpy(&md, d.data() + off + (size_t)i * stride, sizeof(md));
                saved.push_back(MemRange(md.StartOfMemoryRange,
                                         md.StartOfMemoryRange + md.Memory.DataSize));
            }
            savedSource = "memlist";
        }
    } else if (!hasMemInfo && c.ds) {
        // Engine fallback: enumerate valid regions across user address space.
        u64 limit = c.is64 ? 0x7fffffffffffULL : 0xffffffffULL;
        u64 cur = 0;
        while (cur < limit) {
            ULONG win = (limit - cur > 0xffffffffULL) ? 0xffffffffU : (ULONG)(limit - cur);
            u64 vb = 0; ULONG vs = 0;
            HRESULT hr = c.ds->GetValidRegionVirtual(cur, win, &vb, &vs);
            if (FAILED(hr) || vs == 0) {
                if (win == 0) break;
                cur += win;
                continue;
            }
            saved.push_back(MemRange(vb, vb + vs));
            u64 next = vb + vs;
            if (next <= cur) break;
            cur = next;
        }
        if (!saved.empty()) savedSource = "engine";
    }
    saved = CoalesceRanges(saved);

    // Regions
    if (hasMemInfo && ReadDumpStream(c, ST_MEMORY_INFO, d) && d.size() >= 16) {
        u32 hdrSize = RdU32(d.data());
        u32 entSize = RdU32(d.data() + 4);
        u64 n = RdU64(d.data() + 8);
        if (hdrSize >= 16 && entSize >= 48 && n < 1000000 &&
            (u64)hdrSize + n * entSize <= d.size()) {
            for (u64 i = 0; i < n; i++) {
                MINIDUMP_MEMORY_INFO mi;
                memset(&mi, 0, sizeof(mi));
                memcpy(&mi, d.data() + hdrSize + (size_t)i * entSize,
                       sizeof(mi) < entSize ? sizeof(mi) : entSize);
                RegionRec r;
                r.base = mi.BaseAddress;
                r.end = mi.BaseAddress + mi.RegionSize;
                r.size = mi.RegionSize;
                r.hasState = r.hasProtect = r.hasType = true;
                r.state = mi.State;
                r.protect = mi.Protect;
                r.type = mi.Type;
                r.allocBase = mi.AllocationBase;
                r.allocProtect = mi.AllocationProtect;
                r.hasAllocBase = r.hasAllocProtect = true;
                regions.push_back(r);
            }
            std::sort(regions.begin(), regions.end(),
                      [](const RegionRec& a, const RegionRec& b) { return a.base < b.base; });
            mode = "full";
            regionsSource = "meminfo";
        }
    }
    if (mode == "full") {
        // compute saved/readable flags
        size_t sj = 0;
        for (size_t i = 0; i < regions.size(); i++) {
            RegionRec& r = regions[i];
            while (sj < saved.size() && saved[sj].end <= r.base) sj++;
            bool any = false, all = false;
            if (sj < saved.size() && saved[sj].base < r.end) any = true;
            if (sj < saved.size() && saved[sj].base <= r.base && saved[sj].end >= r.end) all = true;
            // Check overlapping saved ranges starting at sj (only first can start <= base)
            u32 flags = 0;
            if (any) flags |= 1;
            if (all) flags |= 2;
            if (r.state == 0x1000 && !(r.protect & 0x1) && !(r.protect & 0x100)) flags |= 4;
            r.flags = flags;
        }
    } else if (!saved.empty()) {
        mode = (hasMemInfo ? "fallback" : "limited");
        regionsSource = "saved";
        for (size_t i = 0; i < saved.size(); i++) {
            RegionRec r;
            r.base = saved[i].base;
            r.end = saved[i].end;
            r.size = r.end - r.base;
            r.flags = 1 | 2 | 4;
            regions.push_back(r);
        }
    } else if (!saved.empty() && savedSource[0] && strcmp(savedSource, "engine") == 0) {
        mode = "fallback";
        regionsSource = "engine";
        for (size_t i = 0; i < saved.size(); i++) {
            RegionRec r;
            r.base = saved[i].base;
            r.end = saved[i].end;
            r.size = r.end - r.base;
            r.flags = 1 | 2 | 4;
            regions.push_back(r);
        }
    }
    // If no meminfo and engine gave saved via fallback, code above set mode limited? handle:
    if (mode == "limited" && savedSource[0] && strcmp(savedSource, "engine") == 0) {
        mode = "fallback";
        regionsSource = "engine";
    }
    // If mode none but engine fallback gave saved while hasMemInfo false, convert:
    if (mode == "none") {
        // already handled by saved branch unless saved empty
    }

    // MAPMETA
    u64 savedBytes = 0;
    for (size_t i = 0; i < saved.size(); i++) savedBytes += saved[i].end - saved[i].base;
    u64 readableCount = 0, readableBytes = 0;
    for (size_t i = 0; i < regions.size(); i++) {
        if (regions[i].flags & 4) {
            readableCount++;
            readableBytes += regions[i].size;
        }
    }
    u32 metaFlags = 0;
    if (mode == "full") {
        metaFlags = 1 | 2 | 4 | 8 | 16 | 64;
        if (savedSource[0] && strcmp(savedSource, "none") != 0) metaFlags |= 32;
    } else if (mode == "limited" || mode == "fallback") {
        metaFlags = 32 | 64;
    }
    std::vector<std::string> mf;
    mf.push_back(mode);
    mf.push_back(regionsSource);
    mf.push_back(savedSource);
    mf.push_back(HexU64(regions.size()));
    mf.push_back(HexU64(saved.size()));
    mf.push_back(HexU64(savedBytes));
    mf.push_back(HexU64(readableCount));
    mf.push_back(HexU64(readableBytes));
    mf.push_back(HexU64(metaFlags));
    c.proto->Emit("#MAPMETA", mf);

    for (size_t i = 0; i < regions.size(); i++) {
        const RegionRec& r = regions[i];
        std::vector<std::string> f;
        f.push_back(HexU64(r.base));
        f.push_back(HexU64(r.end));
        f.push_back(HexU64(r.size));
        f.push_back(r.hasState ? HexU64(r.state) : "-");
        f.push_back(r.hasProtect ? HexU64(r.protect) : "-");
        f.push_back(r.hasType ? HexU64(r.type) : "-");
        f.push_back(r.hasAllocBase ? HexU64(r.allocBase) : "-");
        f.push_back(r.hasAllocProtect ? HexU64(r.allocProtect) : "-");
        f.push_back(HexU64(r.flags));
        c.proto->Emit("#REGION", f);
    }
    for (size_t i = 0; i < saved.size(); i++) {
        std::vector<std::string> f;
        f.push_back(HexU64(saved[i].base));
        f.push_back(HexU64(saved[i].end));
        f.push_back(HexU64(saved[i].end - saved[i].base));
        c.proto->Emit("#SAVED", f);
    }
}

// ---------------------------------------------------------------------------
// extras section

static void EmitExtras(Ctx& c) {
    std::vector<BYTE> d;
    // Exception stream 6
    if (ReadDumpStream(c, ST_EXCEPTION, d) && d.size() >= sizeof(MINIDUMP_EXCEPTION_STREAM)) {
        MINIDUMP_EXCEPTION_STREAM es;
        memcpy(&es, d.data(), sizeof(es));
        std::vector<std::string> f;
        f.push_back(HexU64(es.ThreadId));
        f.push_back(HexU64(es.ExceptionRecord.ExceptionCode));
        f.push_back(HexU64(es.ExceptionRecord.ExceptionFlags));
        f.push_back(HexU64(es.ExceptionRecord.ExceptionRecord));
        f.push_back(HexU64(es.ExceptionRecord.ExceptionAddress));
        f.push_back(HexU64(es.ExceptionRecord.NumberParameters));
        for (int i = 0; i < 15; i++) f.push_back(HexU64(es.ExceptionRecord.ExceptionInformation[i]));
        f.push_back(HexU64(es.ThreadContext.DataSize));
        f.push_back(HexU64(es.ThreadContext.Rva));
        c.proto->Emit("#EXC", f);
    }

    // Unloaded modules stream 14
    if (ReadDumpStream(c, ST_UNLOADED_MODULE, d) && d.size() >= 12) {
        u32 hdrSize = RdU32(d.data());
        u32 entSize = RdU32(d.data() + 4);
        u32 n = RdU32(d.data() + 8);
        size_t off = hdrSize ? hdrSize : sizeof(MINIDUMP_UNLOADED_MODULE_LIST);
        if (entSize >= 24 && n < 100000 && off + (size_t)n * entSize <= d.size()) {
            for (u32 i = 0; i < n; i++) {
                const BYTE* p = d.data() + off + (size_t)i * entSize;
                u64 base = RdU64(p);
                u32 sz = RdU32(p + 8);
                u32 cs = RdU32(p + 12);
                u32 ts = RdU32(p + 16);
                u32 nameRva = RdU32(p + 20);
                std::wstring name;
                bool nameOk = false;
                if (nameRva) ReadRvaString(c, nameRva, name, nameOk);
                std::vector<std::string> f;
                f.push_back(HexU64(base));
                f.push_back(HexU64(base + sz));
                f.push_back(HexU64(sz));
                f.push_back(HexU64(ts));
                f.push_back(HexU64(cs));
                f.push_back(nameOk ? HexWide(name) : "-");
                c.proto->Emit("#UNLOADED", f);
            }
        }
    }

    // Thread names stream 24
    if (ReadDumpStream(c, ST_THREAD_NAMES, d) && d.size() >= 4) {
        u32 n = RdU32(d.data());
        size_t off = offsetof(MINIDUMP_THREAD_NAME_LIST, ThreadNames);
        size_t stride = sizeof(MINIDUMP_THREAD_NAME);
        if (n < 100000 && off + (size_t)n * stride <= d.size()) {
            for (u32 i = 0; i < n; i++) {
                MINIDUMP_THREAD_NAME tn;
                memcpy(&tn, d.data() + off + (size_t)i * stride, sizeof(tn));
                std::wstring name;
                bool nameOk = false;
                if (tn.RvaOfThreadName) ReadRvaString(c, tn.RvaOfThreadName, name, nameOk);
                std::vector<std::string> f;
                f.push_back(HexU64(tn.ThreadId));
                f.push_back(nameOk ? HexWide(name) : "-");
                c.proto->Emit("#TNAME", f);
            }
        }
    }

    // Thread info stream 17
    if (ReadDumpStream(c, ST_THREAD_INFO, d) && d.size() >= 12) {
        u32 hdrSize = RdU32(d.data());
        u32 entSize = RdU32(d.data() + 4);
        u32 n = RdU32(d.data() + 8);
        size_t off = hdrSize ? hdrSize : sizeof(MINIDUMP_THREAD_INFO_LIST);
        if (entSize >= sizeof(MINIDUMP_THREAD_INFO) && n < 100000 &&
            off + (size_t)n * entSize <= d.size()) {
            for (u32 i = 0; i < n; i++) {
                MINIDUMP_THREAD_INFO ti;
                memcpy(&ti, d.data() + off + (size_t)i * entSize, sizeof(ti));
                std::vector<std::string> f;
                f.push_back(HexU64(ti.ThreadId));
                f.push_back(HexU64(ti.DumpFlags));
                f.push_back(HexU64(ti.DumpError));
                f.push_back(HexU64(ti.ExitStatus));
                f.push_back(HexU64(ti.CreateTime));
                f.push_back(HexU64(ti.ExitTime));
                f.push_back(HexU64(ti.KernelTime));
                f.push_back(HexU64(ti.UserTime));
                f.push_back(HexU64(ti.StartAddress));
                f.push_back(HexU64(ti.Affinity));
                c.proto->Emit("#TINFO", f);
            }
        }
    }

    // Comment streams 10/11
    if (ReadDumpStream(c, ST_COMMENT_A, d) && !d.empty()) {
        std::vector<std::string> f;
        f.push_back("A");
        f.push_back(HexBytes(d.data(), d.size()));
        c.proto->Emit("#COMMENT", f);
    }
    if (ReadDumpStream(c, ST_COMMENT_W, d) && !d.empty()) {
        std::vector<std::string> f;
        f.push_back("W");
        f.push_back(HexBytes(d.data(), d.size()));
        c.proto->Emit("#COMMENT", f);
    }

    // Function tables stream 13
    if (ReadDumpStream(c, ST_FUNCTION_TABLE, d) && d.size() >= sizeof(MINIDUMP_FUNCTION_TABLE_STREAM)) {
        MINIDUMP_FUNCTION_TABLE_STREAM ft;
        memcpy(&ft, d.data(), sizeof(ft));
        std::vector<std::string> hf;
        hf.push_back(HexU64(ft.SizeOfHeader));
        hf.push_back(HexU64(ft.SizeOfDescriptor));
        hf.push_back(HexU64(ft.SizeOfNativeDescriptor));
        hf.push_back(HexU64(ft.SizeOfFunctionEntry));
        hf.push_back(HexU64(ft.NumberOfDescriptors));
        hf.push_back(HexU64(ft.SizeOfAlignPad));
        c.proto->Emit("#FUNCHDR", hf);
        // Stream layout after the 24-byte header:
        //   SizeOfAlignPad bytes, then for each table:
        //   descriptor(SizeOfDescriptor) + native descriptor(SizeOfNativeDescriptor)
        //   + EntryCount*SizeOfFunctionEntry + SizeOfAlignPad.
        // In practice the descriptors are followed by native descriptors and
        // function entries in one variable-sized block per table.
        size_t off = (size_t)ft.SizeOfHeader + (size_t)ft.SizeOfAlignPad;
        if (ft.SizeOfHeader < sizeof(ft) || ft.SizeOfDescriptor < sizeof(MINIDUMP_FUNCTION_TABLE_DESCRIPTOR)) {
            off = sizeof(ft);
        }
        if (off < sizeof(ft)) off = sizeof(ft);
        for (u32 i = 0; i < ft.NumberOfDescriptors && i < 100000; i++) {
            if (off + sizeof(MINIDUMP_FUNCTION_TABLE_DESCRIPTOR) > d.size()) break;
            MINIDUMP_FUNCTION_TABLE_DESCRIPTOR fd;
            memcpy(&fd, d.data() + off, sizeof(fd));
            if (fd.MinimumAddress > fd.MaximumAddress) break;
            std::vector<std::string> f;
            f.push_back(HexU64(i));
            f.push_back(HexU64(fd.MinimumAddress));
            f.push_back(HexU64(fd.MaximumAddress));
            f.push_back(HexU64(fd.BaseAddress));
            f.push_back(HexU64(fd.EntryCount));
            f.push_back(HexU64(fd.SizeOfAlignPad));
            c.proto->Emit("#FUNCDESC", f);
            u64 block = (u64)ft.SizeOfDescriptor + (u64)ft.SizeOfNativeDescriptor +
                        (u64)fd.EntryCount * (u64)ft.SizeOfFunctionEntry + (u64)ft.SizeOfAlignPad;
            if (block == 0 || off + block > d.size()) break;
            off += (size_t)block;
        }
    }
}

// ---------------------------------------------------------------------------
// handles section

static void EmitHandles(Ctx& c) {
    std::vector<BYTE> d;
    if (!ReadDumpStream(c, ST_HANDLE_DATA, d) || d.size() < sizeof(MINIDUMP_HANDLE_DATA_STREAM)) return;
    MINIDUMP_HANDLE_DATA_STREAM hdr;
    memcpy(&hdr, d.data(), sizeof(hdr));
    std::vector<std::string> hf;
    hf.push_back(HexU64(hdr.SizeOfHeader));
    hf.push_back(HexU64(hdr.SizeOfDescriptor));
    hf.push_back(HexU64(hdr.NumberOfDescriptors));
    hf.push_back(HexU64(hdr.Reserved));
    c.proto->Emit("#HANDLEHDR", hf);
    size_t off = hdr.SizeOfHeader ? hdr.SizeOfHeader : sizeof(hdr);
    size_t stride = hdr.SizeOfDescriptor ? hdr.SizeOfDescriptor : sizeof(MINIDUMP_HANDLE_DESCRIPTOR_2);
    if (stride < sizeof(MINIDUMP_HANDLE_DESCRIPTOR) || hdr.NumberOfDescriptors > 1000000) return;
    if (off + (size_t)hdr.NumberOfDescriptors * stride > d.size()) return;
    for (u32 i = 0; i < hdr.NumberOfDescriptors; i++) {
        const BYTE* p = d.data() + off + (size_t)i * stride;
        u64 handle = RdU64(p);
        u32 typeRva = RdU32(p + 8);
        u32 objRva = RdU32(p + 12);
        u32 attrs = RdU32(p + 16);
        u32 access = RdU32(p + 20);
        u32 hcount = RdU32(p + 24);
        u32 pcount = RdU32(p + 28);
        u32 objInfoRva = stride >= 40 ? RdU32(p + 32) : 0;
        u32 reserved0 = stride >= 40 ? RdU32(p + 36) : 0;
        bool hasObj2 = stride >= 40;
        std::wstring typeName, objName;
        bool typeOk = false, objOk = false;
        if (typeRva) ReadRvaString(c, typeRva, typeName, typeOk);
        if (objRva) ReadRvaString(c, objRva, objName, objOk);
        std::vector<std::string> f;
        f.push_back(HexU64(i));
        f.push_back(HexU64(handle));
        f.push_back(typeOk ? HexWide(typeName) : "-");
        f.push_back(objOk ? HexWide(objName) : "-");
        f.push_back(HexU64(attrs));
        f.push_back(HexU64(access));
        f.push_back(HexU64(hcount));
        f.push_back(HexU64(pcount));
        f.push_back(hasObj2 ? HexU64(objInfoRva) : "-");
        f.push_back(hasObj2 ? HexU64(reserved0) : "-");
        c.proto->Emit("#HANDLE", f);
    }
}

// ---------------------------------------------------------------------------
// Command entry

static bool ParseSections(const char* args, std::set<std::string>& secs, std::string& normalized,
                          std::wstring& error) {
    std::string raw = args ? args : "";
    // trim
    size_t a = raw.find_first_not_of(" \t\r\n");
    size_t b = raw.find_last_not_of(" \t\r\n");
    if (a == std::string::npos) raw.clear();
    else raw = raw.substr(a, b - a + 1);
    if (raw.empty()) raw = "info";

    std::vector<std::string> tokens;
    std::string cur;
    for (size_t i = 0; i <= raw.size(); i++) {
        char ch = i < raw.size() ? raw[i] : ',';
        if (ch == ',' || ch == ' ' || ch == '\t') {
            if (!cur.empty()) { tokens.push_back(cur); cur.clear(); }
        } else {
            cur.push_back((char)tolower((unsigned char)ch));
        }
    }
    if (tokens.empty()) { error = L"empty sections"; return false; }
    bool hasAll = false;
    for (size_t i = 0; i < tokens.size(); i++) {
        if (tokens[i] == "all") hasAll = true;
        else secs.insert(tokens[i]);
    }
    static const char* valid[] = {"info","process","threads","modules","map","extras","handles"};
    for (std::set<std::string>::iterator it = secs.begin(); it != secs.end(); ++it) {
        bool ok = false;
        for (size_t k = 0; k < sizeof(valid)/sizeof(valid[0]); k++) {
            if (*it == valid[k]) { ok = true; break; }
        }
        if (!ok) { error = WidenAnsi(it->c_str()); return false; }
    }
    if (hasAll && !secs.empty()) {
        error = L"all cannot be combined with other sections";
        return false;
    }
    if (hasAll) {
        secs.clear();
        for (size_t k = 0; k < sizeof(valid)/sizeof(valid[0]); k++) secs.insert(valid[k]);
        normalized = "all";
    } else {
        normalized.clear();
        for (size_t k = 0; k < sizeof(valid)/sizeof(valid[0]); k++) {
            if (secs.count(valid[k])) {
                if (!normalized.empty()) normalized.push_back(',');
                normalized += valid[k];
            }
        }
    }
    return true;
}

static void RunCommand(PDEBUG_CLIENT Client, PCSTR args) {
    Ctx c;
    c.client = Client;
    Client->QueryInterface(__uuidof(IDebugControl), (void**)&c.ctl);
    Client->QueryInterface(__uuidof(IDebugAdvanced2), (void**)&c.adv);
    Client->QueryInterface(__uuidof(IDebugDataSpaces4), (void**)&c.ds);
    Client->QueryInterface(__uuidof(IDebugSymbols3), (void**)&c.sym);
    Client->QueryInterface(__uuidof(IDebugSystemObjects4), (void**)&c.sys);
    Client->QueryInterface(__uuidof(IDebugRegisters2), (void**)&c.regs);
    Client->QueryInterface(__uuidof(IDebugClient5), (void**)&c.cli5);

    if (!c.ctl) return;
    Proto proto(c.ctl);
    c.proto = &proto;

    std::set<std::string> secs;
    std::string normalized;
    std::wstring err;
    if (!ParseSections(args, secs, normalized, err)) {
        proto.Error("ARGS", err);
        goto cleanup;
    }

    if (c.ctl) {
        ULONG mach = 0;
        if (SUCCEEDED(c.ctl->GetEffectiveProcessorType(&mach))) c.machine = mach;
        else c.machine = 0;
        c.is64 = (c.ctl->IsPointer64Bit() == S_OK);
        c.ptrSize = c.is64 ? 8 : 4;
    }
    OpenDumpFile(c);
    proto.Header(normalized);
    EmitCapAndEnv(c);

    if (secs.count("info")) {
        EmitSys(c);
        EmitMisc(c);
        EmitSysMem(c);
        EmitVmCnt(c);
        EmitProc(c);
    }
    if (secs.count("process")) EmitProcess(c);
    if (secs.count("threads")) EmitThreads(c);
    if (secs.count("modules")) EmitModules(c);
    if (secs.count("map")) EmitMap(c);
    if (secs.count("extras")) EmitExtras(c);
    if (secs.count("handles")) EmitHandles(c);
    proto.End();

cleanup:
    if (c.regs) c.regs->Release();
    if (c.sys) c.sys->Release();
    if (c.sym) c.sym->Release();
    if (c.ds) c.ds->Release();
    if (c.adv) c.adv->Release();
    if (c.cli5) c.cli5->Release();
    if (c.ctl) c.ctl->Release();
}

// ---------------------------------------------------------------------------
// Exports

extern "C" __declspec(dllexport) HRESULT CALLBACK dumpinfo(PDEBUG_CLIENT Client, PCSTR args) {
    RunCommand(Client, args);
    return S_OK;
}

extern "C" __declspec(dllexport) HRESULT CALLBACK DebugExtensionInitialize(PULONG Version, PULONG Flags) {
    *Version = DEBUG_EXTENSION_VERSION(1, 0);
    *Flags = 0;
    return S_OK;
}

extern "C" __declspec(dllexport) void CALLBACK DebugExtensionUninitialize(void) {
}

extern "C" __declspec(dllexport) HRESULT CALLBACK help(PDEBUG_CLIENT Client, PCSTR args) {
    IDebugControl* ctl = NULL;
    if (SUCCEEDED(Client->QueryInterface(__uuidof(IDebugControl), (void**)&ctl))) {
        ctl->Output(DEBUG_OUTPUT_NORMAL,
                    "dumpinfo - dump metadata, memory map, modules, threads, PEB, extras\n"
                    "usage: !dumpinfo [info|process|threads|modules|map|extras|handles|all][,...]\n");
        ctl->Release();
    }
    return S_OK;
}
