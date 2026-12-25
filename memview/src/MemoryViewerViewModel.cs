using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.ComponentModel.Composition;
using System.Globalization;
using System.Text;
using System.Threading.Tasks;
using System.Windows;
using DbgX.Interfaces;
using DbgX.Interfaces.Events;
using DbgX.Interfaces.Listeners;
using DbgX.Interfaces.Services;
using DbgX.Interfaces.Structs;

namespace WinDbgMemViewer
{
    /// <summary>Режим дополнительного вывода после колонок значений.</summary>
    public enum MemoryOutputMode
    {
        /// <summary>Без дополнительного вывода.</summary>
        None = 0,
        /// <summary>Символ для значения последней колонки.</summary>
        Symbols = 1,
        /// <summary>Unicode-строка (UTF-16LE) по адресу из значения последней колонки.</summary>
        Unicode = 2,
        /// <summary>8 dword (32 байта) в hex по адресу из значения последней колонки.</summary>
        Dwords = 3,
        /// <summary>24 байта в hex через пробел по адресу из значения последней колонки.</summary>
        Bytes = 4,
        /// <summary>ANSI-строка по адресу из значения последней колонки.</summary>
        Ansi = 5,
        /// <summary>4 qword (32 байта) в hex по адресу из значения последней колонки.</summary>
        Qwords = 6
    }

    [Export]
    public sealed class MemoryViewerViewModel : INotifyPropertyChanged
    {
        /// <summary>Максимальное количество отображаемых строк.</summary>
        public const int MaxRowCount = 256;
        /// <summary>Сколько байт памяти читать для строки ANSI/Unicode.</summary>
        public const int MaxStringBytes = 256;
        /// <summary>Максимальное количество символов в отображаемой строке.</summary>
        public const int MaxStringChars = 120;

        [Import]
        private IDbgConsole m_console;

        [Import]
        private IDbgTargetControl m_targetControl;

        [Import]
        private IDbgMemoryControl m_memoryControl;

        [Import]
        private IDbgTargetState m_targetState;

        [Import]
        private IDbgTargetQuery m_targetQuery;

        [Import]
        private IDbgEventBus m_eventBus;

        [Import]
        private IDbgToolWindowManager m_toolWindowManager;

        [Import]
        private IDbgReporter m_reporter;

        private struct HistoryEntry
        {
            public ulong BaseAddress;
            public int CursorRow;

            public HistoryEntry(ulong baseAddress, int cursorRow)
            {
                BaseAddress = baseAddress;
                CursorRow = cursorRow;
            }
        }

        private string m_addressExpression = "@$scopeip";
        private bool m_isX64 = true;
        private int m_derefDepth;
        private MemoryOutputMode m_mode = MemoryOutputMode.None;
        private int m_rowCount = 24;
        private ulong m_baseAddress;
        private bool m_hasBase;
        private bool m_initializing;
        private bool m_eventSubscribed;
        private int m_selectedRowIndex;
        private bool m_isUpdatingRows;
        private int m_renderGeneration;
        private string m_statusText = "Memory Viewer";
        private bool[] m_lastPrimaryValid = new bool[0];
        private ulong[] m_lastPrimaryValues = new ulong[0];
        private readonly Stack<HistoryEntry> m_history = new Stack<HistoryEntry>();
        private static Encoding s_ansiEncoding;

        public event PropertyChangedEventHandler PropertyChanged;

        public ObservableCollection<string> Rows { get; private set; }

        static MemoryViewerViewModel()
        {
            try
            {
                Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
            }
            catch
            {
            }
        }

        public MemoryViewerViewModel()
        {
            Rows = new ObservableCollection<string>();
        }

        public string AddressExpression
        {
            get { return m_addressExpression; }
            set
            {
                value = value ?? string.Empty;
                if (m_addressExpression != value)
                {
                    m_addressExpression = value;
                    Raise("AddressExpression");
                }
            }
        }

        public bool IsX64
        {
            get { return m_isX64; }
            set
            {
                if (m_isX64 != value)
                {
                    m_isX64 = value;
                    Raise("IsX64");
                }
            }
        }

        public int DerefDepth
        {
            get { return m_derefDepth; }
        }

        public MemoryOutputMode Mode
        {
            get { return m_mode; }
            set
            {
                if (m_mode != value)
                {
                    m_mode = value;
                    Raise("Mode");
                }
            }
        }

        public int RowCount
        {
            get { return m_rowCount; }
        }

        public bool IsUpdatingRows
        {
            get { return m_isUpdatingRows; }
        }

        public int SelectedRowIndex
        {
            get { return m_selectedRowIndex; }
            set
            {
                if (value < 0)
                    return;
                if (value >= m_rowCount)
                    value = m_rowCount - 1;
                if (m_selectedRowIndex != value)
                {
                    m_selectedRowIndex = value;
                    Raise("SelectedRowIndex");
                }
            }
        }

        public string StatusText
        {
            get { return m_statusText; }
            private set
            {
                value = value ?? string.Empty;
                if (m_statusText != value)
                {
                    m_statusText = value;
                    Raise("StatusText");
                }
            }
        }

        public void ReportError(Exception ex)
        {
            try { m_reporter.Error(false, ex, "Memory Viewer extension"); } catch { }
        }

        public void ShowWindow()
        {
            m_toolWindowManager.ActivateToolWindow("MemoryViewerToolWindow");
        }

        [ClientCommand(Name = ".memview", Description = "Opens the Memory Viewer tab.")]
        public void ShowMemoryViewer()
        {
            ShowWindow();
        }

        /// <summary>
        /// Инициализация при первом показе окна: запоминаем количество строк по размеру окна,
        /// подписываемся на события цели, определяем разрядность и строим вывод.
        /// </summary>
        public async Task EnsureInitializedAsync(int initialRowCount)
        {
            m_rowCount = ClampRowCount(initialRowCount);
            if (m_selectedRowIndex >= m_rowCount)
            {
                m_selectedRowIndex = m_rowCount - 1;
                Raise("SelectedRowIndex");
            }
            if (!m_eventSubscribed)
            {
                try
                {
                    m_eventBus.Subscribe<TargetStatePropertyChangedEventArgs>(OnTargetStatePropertyChanged);
                }
                catch
                {
                }
                m_eventSubscribed = true;
            }
            if (m_targetState.RunningState != RunningState.Stopped)
                return;
            await AutoDetectX64Async();
            if (m_hasBase || m_initializing)
                return;
            m_initializing = true;
            try
            {
                await RenderAsync();
            }
            finally
            {
                m_initializing = false;
            }
        }

        /// <summary>Обновляет количество отображаемых строк при изменении размера окна.</summary>
        public async Task SetRowCountAsync(int rowCount)
        {
            int clamped = ClampRowCount(rowCount);
            if (clamped == m_rowCount)
                return;
            m_rowCount = clamped;
            if (m_selectedRowIndex >= m_rowCount)
            {
                m_selectedRowIndex = m_rowCount - 1;
                Raise("SelectedRowIndex");
            }
            if (!m_hasBase)
            {
                if (m_eventSubscribed && m_targetState.RunningState == RunningState.Stopped)
                    await RenderAsync();
                return;
            }
            if (m_targetState.RunningState == RunningState.Stopped)
                await RenderCurrentAsync(false);
        }

        public async Task<bool> ApplyAddressAsync()
        {
            try
            {
                ulong address = await EvaluateAddressAsync(AddressExpression);
                m_baseAddress = address;
                m_hasBase = true;
                m_history.Clear();
                m_selectedRowIndex = 0;
                Raise("SelectedRowIndex");
                await RenderCurrentAsync(true);
                return true;
            }
            catch (Exception ex)
            {
                StatusText = "Address error: " + ex.Message;
                return false;
            }
        }

        public async Task RenderAsync()
        {
            if (m_targetState.RunningState == RunningState.NoTarget)
            {
                StatusText = "No target is being debugged.";
                return;
            }
            if (m_targetState.RunningState != RunningState.Stopped)
            {
                StatusText = "Target is not stopped. Break in first.";
                return;
            }
            if (!m_hasBase)
            {
                try
                {
                    m_baseAddress = await EvaluateAddressAsync(AddressExpression);
                    m_hasBase = true;
                }
                catch (Exception ex)
                {
                    StatusText = "Address error: " + ex.Message;
                    return;
                }
            }
            await RenderCurrentAsync(false);
        }

        public async Task SetDerefDepthAsync(int depth)
        {
            if (depth < 0) depth = 0;
            if (m_derefDepth != depth)
            {
                m_derefDepth = depth;
                Raise("DerefDepth");
            }
            await RenderAsync();
        }

        /// <summary>Перемещение курсора вверх/вниз; при достижении края окна прокручиваем адреса.</summary>
        public async Task MoveCursorAsync(int direction)
        {
            if (direction == 0)
                return;
            if (!m_hasBase)
            {
                if (!await TryEstablishBaseAsync())
                    return;
                await RenderCurrentAsync(true);
                return;
            }
            if (direction > 0)
            {
                if (m_selectedRowIndex < m_rowCount - 1)
                {
                    SelectedRowIndex = m_selectedRowIndex + 1;
                    return;
                }
                AdjustBaseByRows(1);
                await RenderCurrentAsync(false);
            }
            else
            {
                if (m_selectedRowIndex > 0)
                {
                    SelectedRowIndex = m_selectedRowIndex - 1;
                    return;
                }
                AdjustBaseByRows(-1);
                await RenderCurrentAsync(false);
            }
        }

        /// <summary>Постраничная прокрутка (страница = количество видимых строк).</summary>
        public async Task PageAsync(int direction)
        {
            if (direction == 0)
                return;
            if (!m_hasBase)
            {
                if (!await TryEstablishBaseAsync())
                    return;
                await RenderCurrentAsync(true);
                return;
            }
            AdjustBaseByRows((long)direction * m_rowCount);
            await RenderCurrentAsync(false);
        }

        /// <summary>Прокрутка базового адреса на заданное число строк (например, колесом мыши).</summary>
        public async Task ScrollRowsAsync(long rowsDelta)
        {
            if (rowsDelta == 0)
                return;
            if (!m_hasBase)
            {
                if (!await TryEstablishBaseAsync())
                    return;
                await RenderCurrentAsync(true);
                return;
            }
            AdjustBaseByRows(rowsDelta);
            await RenderCurrentAsync(false);
        }

        public async Task JumpToSelectedValueAsync()
        {
            if (!m_hasBase)
                return;
            int row = m_selectedRowIndex;
            if (row < 0 || row >= m_rowCount)
                row = 0;
            if (row >= m_lastPrimaryValid.Length || !m_lastPrimaryValid[row])
                return;

            ulong target = m_isX64 ? m_lastPrimaryValues[row] : (m_lastPrimaryValues[row] & 0xFFFFFFFFUL);
            int size = m_isX64 ? 8 : 4;
            ulong offset = (ulong)row * (ulong)size;
            // При переходе на адрес рядом с нулём вычитаем со сдвигом по разрядности:
            // предшествующие строки показывают максимальные адреса, а не начинают страницу с 0.
            ulong newBase = unchecked(target - offset);
            m_history.Push(new HistoryEntry(m_baseAddress, m_selectedRowIndex));
            m_baseAddress = m_isX64 ? newBase : (newBase & 0xFFFFFFFFUL);
            m_selectedRowIndex = row;
            Raise("SelectedRowIndex");
            await RenderCurrentAsync(false);
        }

        public async Task GoBackAsync()
        {
            if (m_history.Count == 0)
                return;
            HistoryEntry previous = m_history.Pop();
            m_baseAddress = previous.BaseAddress;
            if (!m_isX64)
                m_baseAddress &= 0xFFFFFFFFUL;
            m_selectedRowIndex = previous.CursorRow;
            if (m_selectedRowIndex < 0) m_selectedRowIndex = 0;
            if (m_selectedRowIndex >= m_rowCount) m_selectedRowIndex = m_rowCount - 1;
            Raise("SelectedRowIndex");
            await RenderCurrentAsync(false);
        }

        private static int ClampRowCount(int rowCount)
        {
            if (rowCount < 1) return 1;
            if (rowCount > MaxRowCount) return MaxRowCount;
            return rowCount;
        }

        private async Task AutoDetectX64Async()
        {
            try
            {
                bool is64 = await m_targetQuery.IsPointer64BitAsync();
                IsX64 = is64;
            }
            catch
            {
            }
        }

        private void OnTargetStatePropertyChanged(object sender, TargetStatePropertyChangedEventArgs e)
        {
            if (e.PropertyName != "RunningState" && e.PropertyName != "TargetType")
                return;
            Application app = Application.Current;
            if (app == null)
                return;
            app.Dispatcher.BeginInvoke(new Action(delegate
            {
                var unused = HandleTargetStateChangedAsync();
            }));
        }

        private async Task HandleTargetStateChangedAsync()
        {
            try
            {
                if (m_targetState.RunningState != RunningState.Stopped)
                    return;
                await AutoDetectX64Async();
                m_hasBase = false;
                m_history.Clear();
                m_selectedRowIndex = 0;
                Raise("SelectedRowIndex");
                await RenderAsync();
            }
            catch (Exception ex)
            {
                ReportError(ex);
            }
        }

        private async Task<bool> TryEstablishBaseAsync()
        {
            try
            {
                m_baseAddress = await EvaluateAddressAsync(AddressExpression);
                m_hasBase = true;
                return true;
            }
            catch (Exception ex)
            {
                StatusText = "Address error: " + ex.Message;
                return false;
            }
        }

        private async Task<ulong> EvaluateAddressAsync(string expression)
        {
            if (m_targetState.RunningState == RunningState.NoTarget)
                throw new InvalidOperationException("No target is being debugged.");
            if (m_targetState.RunningState != RunningState.Stopped)
                throw new InvalidOperationException("Target is not stopped. Break in first.");

            string text = (expression ?? string.Empty).Trim();
            if (text.Length == 0)
                text = "@$scopeip";
            object result = await m_targetControl.EvaluateAsync(text, typeof(ulong));
            return (ulong)result;
        }

        private ulong EffectiveBase
        {
            get { return m_isX64 ? m_baseAddress : (m_baseAddress & 0xFFFFFFFFUL); }
        }

        private ulong RowAddress(ulong baseAddress, int row, int size)
        {
            ulong address = unchecked(baseAddress + (ulong)row * (ulong)size);
            if (!m_isX64)
                address &= 0xFFFFFFFFUL;
            return address;
        }

        private void AdjustBaseByRows(long rowsDelta)
        {
            int size = m_isX64 ? 8 : 4;
            long delta = rowsDelta * size;
            if (m_isX64)
            {
                m_baseAddress = unchecked((ulong)((long)m_baseAddress + delta));
            }
            else
            {
                ulong low = m_baseAddress & 0xFFFFFFFFUL;
                m_baseAddress = unchecked((ulong)((long)low + delta)) & 0xFFFFFFFFUL;
            }
        }

        private async Task RenderCurrentAsync(bool resetSelection)
        {
            int generation = ++m_renderGeneration;
            try
            {
                if (m_targetState.RunningState == RunningState.NoTarget)
                {
                    StatusText = "No target is being debugged.";
                    return;
                }
                if (m_targetState.RunningState != RunningState.Stopped)
                {
                    StatusText = "Target is not stopped. Break in first.";
                    return;
                }

                int rows = m_rowCount;
                int size = m_isX64 ? 8 : 4;
                int width = m_isX64 ? 16 : 8;
                int depth = m_derefDepth;
                ulong baseAddress = EffectiveBase;
                ulong endAddress = baseAddress + (ulong)(rows * size - 1);
                if (!m_isX64)
                    endAddress &= 0xFFFFFFFFUL;

                MemoryReadResult mainResult = await TryReadAsync(baseAddress, rows * size);
                if (generation != m_renderGeneration)
                    return;

                ulong[][] values = new ulong[rows][];
                bool[][] valid = new bool[rows][];
                for (int i = 0; i < rows; i++)
                {
                    values[i] = new ulong[depth + 1];
                    valid[i] = new bool[depth + 1];
                    ulong v;
                    if (TryGetValue(mainResult, i * size, size, out v))
                    {
                        values[i][0] = v;
                        valid[i][0] = true;
                    }
                }

                if (depth > 0)
                {
                    var cache = new Dictionary<ulong, ulong?>();
                    for (int d = 1; d <= depth; d++)
                    {
                        for (int i = 0; i < rows; i++)
                        {
                            if (!valid[i][d - 1])
                                continue;
                            ulong target = values[i][d - 1];
                            ulong? derefValue = await ReadCachedValueAsync(target, size, cache);
                            if (generation != m_renderGeneration)
                                return;
                            if (derefValue.HasValue)
                            {
                                values[i][d] = derefValue.Value;
                                valid[i][d] = true;
                            }
                        }
                    }
                }

                string[] suffixes = null;
                if (m_mode == MemoryOutputMode.Symbols)
                {
                    suffixes = await ResolveSymbolsAsync(values, valid, depth, generation);
                    if (generation != m_renderGeneration)
                        return;
                }
                else if (m_mode == MemoryOutputMode.Ansi || m_mode == MemoryOutputMode.Unicode)
                {
                    suffixes = await ResolveStringsAsync(values, valid, depth, m_mode == MemoryOutputMode.Unicode, generation);
                    if (generation != m_renderGeneration)
                        return;
                }
                else if (m_mode == MemoryOutputMode.Dwords || m_mode == MemoryOutputMode.Qwords || m_mode == MemoryOutputMode.Bytes)
                {
                    suffixes = await ResolveDataAsync(values, valid, depth, m_mode, generation);
                    if (generation != m_renderGeneration)
                        return;
                }

                var lines = new List<string>(rows);
                for (int i = 0; i < rows; i++)
                {
                    ulong rowAddress = RowAddress(baseAddress, i, size);
                    var sb = new StringBuilder();
                    sb.Append(FormatHex(rowAddress, width));
                    for (int d = 0; d <= depth; d++)
                    {
                        sb.Append(' ');
                        sb.Append(valid[i][d] ? FormatHex(values[i][d], width) : new string('?', width));
                    }
                    if (suffixes != null && suffixes[i] != null)
                    {
                        sb.Append(" → ");
                        sb.Append(suffixes[i]);
                    }
                    lines.Add(sb.ToString());
                }

                m_lastPrimaryValid = new bool[rows];
                m_lastPrimaryValues = new ulong[rows];
                for (int i = 0; i < rows; i++)
                {
                    m_lastPrimaryValid[i] = valid[i][0];
                    m_lastPrimaryValues[i] = values[i][0];
                }

                UpdateRows(lines, resetSelection);
                StatusText = string.Format(CultureInfo.InvariantCulture,
                    "address: 0x{0:x}  |  {1}  |  deref: {2}  |  {3}  |  rows: {4}",
                    baseAddress, m_isX64 ? "x64 (8 bytes)" : "x86 (4 bytes)", depth,
                    ModeDisplayName(m_mode), rows);
            }
            catch (Exception ex)
            {
                if (generation == m_renderGeneration)
                    StatusText = "Render error: " + ex.Message;
                ReportError(ex);
            }
        }

        /// <summary>
        /// Собирает данные для всплывающей подсказки по значению (адресу).
        /// Если память по адресу не читается, возвращает сообщение об этом.
        /// </summary>
        public async Task<string> BuildHoverInfoAsync(ulong address)
        {
            MemoryReadResult probe = await TryReadAsync(address, 1);
            if (probe == null || probe.Valid == null || probe.Valid.Length == 0 || !probe.Valid[0])
                return "Memory at this address is not available for reading.";

            string symbol = await ResolveHoverSymbolAsync(address);
            string unicode = await ReadStringAsync(address, true);
            string ansi = await ReadStringAsync(address, false);

            string uintText = string.Empty;
            MemoryReadResult uintResult = await TryReadAsync(address, 4);
            ulong uintValue;
            if (uintResult != null && TryGetValue(uintResult, 0, 4, out uintValue))
                uintText = ((uint)uintValue).ToString(CultureInfo.InvariantCulture);

            string qwordsText = string.Empty;
            string dwordsText = string.Empty;
            MemoryReadResult wideResult = await TryReadAsync(address, 24);
            if (wideResult != null)
            {
                var dwordParts = new List<string>(6);
                for (int i = 0; i < 6; i++)
                {
                    ulong dwordValue;
                    if (TryGetValue(wideResult, i * 4, 4, out dwordValue))
                        dwordParts.Add(FormatHex(dwordValue, 8));
                }
                dwordsText = string.Join(" ", dwordParts);

                var qwordParts = new List<string>(3);
                for (int i = 0; i < 3; i++)
                {
                    ulong qwordValue;
                    if (TryGetValue(wideResult, i * 8, 8, out qwordValue))
                        qwordParts.Add(FormatHex(qwordValue, 16));
                }
                qwordsText = string.Join(" ", qwordParts);
            }

            var disasmLines = new List<string>();
            try
            {
                IEnumerable<DisassemblyLine> lines = await m_targetQuery.GetDisassemblyAsync(address, 0, 7);
                if (lines != null)
                {
                    foreach (DisassemblyLine line in lines)
                    {
                        string text = (line.Text ?? string.Empty).Replace("\r", string.Empty).Trim();
                        if (text.Length == 0)
                            continue;
                        disasmLines.Add(text);
                        if (disasmLines.Count >= 8)
                            break;
                    }
                }
            }
            catch
            {
            }

            var sb = new StringBuilder();
            sb.Append("   uint: ").Append(uintText);
            sb.Append("\n dwords: ").Append(dwordsText);
            sb.Append("\n qwords: ").Append(qwordsText);
            sb.Append("\n\nunicode: ").Append(unicode ?? string.Empty);
            sb.Append("\n   ansi: ").Append(ansi ?? string.Empty);
            sb.Append("\n\n symbol: ").Append(symbol ?? string.Empty);
            sb.Append("\n disasm:");
            foreach (string line in disasmLines)
                sb.Append("\n").Append(line);
            return sb.ToString();
        }

        private async Task<string> ResolveHoverSymbolAsync(ulong address)
        {
            try
            {
                string command = string.Format(CultureInfo.InvariantCulture,
                    ".printf \"@<<<0:%y>>>\", 0x{0:x}", address);
                string text = await m_console.ExecuteCommandAndCaptureOutputAsync(command);
                var unique = new List<ulong> { address };
                var resolved = new Dictionary<ulong, string>();
                ParsePrintfSymbols(text, unique, 0, 1, resolved);
                string symbol;
                if (resolved.TryGetValue(address, out symbol) && !string.IsNullOrEmpty(symbol))
                    return symbol;
            }
            catch
            {
            }
            return null;
        }

        /// <summary>Резолвит символы для значений последней колонки через .printf "%y".</summary>
        private async Task<string[]> ResolveSymbolsAsync(ulong[][] values, bool[][] valid, int depth, int generation)
        {
            var unique = new List<ulong>();
            var seen = new HashSet<ulong>();
            for (int i = 0; i < values.GetLength(0); i++)
            {
                if (!valid[i][depth])
                    continue;
                ulong value = values[i][depth];
                if (seen.Add(value))
                    unique.Add(value);
            }

            var resolved = new Dictionary<ulong, string>();
            const int chunkSize = 32;
            for (int start = 0; start < unique.Count; start += chunkSize)
            {
                int count = Math.Min(chunkSize, unique.Count - start);
                var format = new StringBuilder();
                var arguments = new StringBuilder();
                for (int j = 0; j < count; j++)
                {
                    format.Append("@<<<");
                    format.Append(j.ToString(CultureInfo.InvariantCulture));
                    format.Append(":%y>>>\\n");
                    arguments.AppendFormat(CultureInfo.InvariantCulture, ", 0x{0:x}", unique[start + j]);
                }
                string command = ".printf \"" + format.ToString() + "\"" + arguments.ToString();
                string text;
                try
                {
                    text = await m_console.ExecuteCommandAndCaptureOutputAsync(command);
                }
                catch
                {
                    continue;
                }
                if (generation != m_renderGeneration)
                    return null;
                ParsePrintfSymbols(text, unique, start, count, resolved);
            }

            var result = new string[values.GetLength(0)];
            for (int i = 0; i < values.GetLength(0); i++)
            {
                if (!valid[i][depth])
                    continue;
                string symbol;
                if (resolved.TryGetValue(values[i][depth], out symbol))
                    result[i] = symbol;
            }
            return result;
        }

        private static void ParsePrintfSymbols(string text, List<ulong> unique, int start, int count, Dictionary<ulong, string> resolved)
        {
            if (string.IsNullOrEmpty(text))
                return;
            string normalized = text.Replace("\r\n", "\n").Replace('\r', '\n');
            foreach (string rawLine in normalized.Split('\n'))
            {
                string line = rawLine.Trim();
                const string prefix = "@<<<";
                int p = line.IndexOf(prefix, StringComparison.Ordinal);
                if (p < 0)
                    continue;
                int colon = line.IndexOf(':', p + prefix.Length);
                if (colon < 0)
                    continue;
                int end = line.IndexOf(">>>", colon + 1, StringComparison.Ordinal);
                if (end < 0)
                    continue;
                string indexText = line.Substring(p + prefix.Length, colon - (p + prefix.Length));
                int index;
                if (!int.TryParse(indexText, NumberStyles.Integer, CultureInfo.InvariantCulture, out index))
                    continue;
                if (index < 0 || index >= count)
                    continue;
                string symbol = line.Substring(colon + 1, end - colon - 1).Trim();
                // %y в WinDbg выводит "module!symbol+0xoffset (адрес)" — отрезаем адрес в скобках.
                int parenthesis = symbol.LastIndexOf(" (", StringComparison.Ordinal);
                if (parenthesis > 0 && symbol.EndsWith(")", StringComparison.Ordinal))
                {
                    string inside = symbol.Substring(parenthesis + 2, symbol.Length - parenthesis - 3).Replace("`", string.Empty);
                    ulong unusedAddress;
                    if (inside.Length > 0 && ulong.TryParse(inside, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out unusedAddress))
                        symbol = symbol.Substring(0, parenthesis).Trim();
                }
                if (symbol.Length == 0 || symbol.IndexOf('!') <= 0)
                    continue;
                if (symbol.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
                    continue;
                resolved[unique[start + index]] = symbol;
            }
        }

        /// <summary>Читает dwords/qwords/bytes по адресам из последней колонки.</summary>
        private async Task<string[]> ResolveDataAsync(ulong[][] values, bool[][] valid, int depth, MemoryOutputMode mode, int generation)
        {
            int rows = values.GetLength(0);
            var result = new string[rows];
            var cache = new Dictionary<ulong, string>();
            for (int i = 0; i < rows; i++)
            {
                if (!valid[i][depth])
                    continue;
                ulong address = values[i][depth];
                string text;
                if (!cache.TryGetValue(address, out text))
                {
                    text = await ReadDataAsync(address, mode);
                    if (generation != m_renderGeneration)
                        return null;
                    cache[address] = text;
                }
                result[i] = text;
            }
            return result;
        }

        private async Task<string> ReadDataAsync(ulong address, MemoryOutputMode mode)
        {
            int count;
            switch (mode)
            {
                case MemoryOutputMode.Dwords: count = 32; break;
                case MemoryOutputMode.Qwords: count = 32; break;
                case MemoryOutputMode.Bytes: count = 24; break;
                default: return null;
            }

            MemoryReadResult result = await TryReadAsync(address, count);
            if (result == null || result.Data == null || result.Valid == null)
                return null;

            var parts = new List<string>();
            if (mode == MemoryOutputMode.Bytes)
            {
                int n = Math.Min(count, Math.Min(result.Data.Length, result.Valid.Length));
                for (int i = 0; i < n; i++)
                {
                    if (!result.Valid[i])
                        continue;
                    parts.Add(result.Data[i].ToString("x2", CultureInfo.InvariantCulture));
                }
                return parts.Count == 0 ? null : string.Join(" ", parts);
            }

            int wordSize = mode == MemoryOutputMode.Dwords ? 4 : 8;
            int wordFormatWidth = mode == MemoryOutputMode.Dwords ? 8 : 16;
            int wordCount = count / wordSize;
            for (int i = 0; i < wordCount; i++)
            {
                ulong value;
                if (TryGetValue(result, i * wordSize, wordSize, out value))
                    parts.Add(FormatHex(value, wordFormatWidth));
            }
            return parts.Count == 0 ? null : string.Join(" ", parts);
        }

        /// <summary>Читает ANSI/Unicode-строки по адресам из последней колонки.</summary>
        private async Task<string[]> ResolveStringsAsync(ulong[][] values, bool[][] valid, int depth, bool unicode, int generation)
        {
            int rows = values.GetLength(0);
            var result = new string[rows];
            var cache = new Dictionary<ulong, string>();
            for (int i = 0; i < rows; i++)
            {
                if (!valid[i][depth])
                    continue;
                ulong address = values[i][depth];
                string text;
                if (!cache.TryGetValue(address, out text))
                {
                    text = await ReadStringAsync(address, unicode);
                    if (generation != m_renderGeneration)
                        return null;
                    cache[address] = text;
                }
                result[i] = text;
            }
            return result;
        }

        private async Task<string> ReadStringAsync(ulong address, bool unicode)
        {
            MemoryReadResult result = await TryReadAsync(address, MaxStringBytes);
            if (result == null || result.Data == null || result.Valid == null)
                return null;
            if (result.Valid.Length == 0 || result.Data.Length == 0 || !result.Valid[0])
                return null;

            if (unicode)
            {
                if (result.Data.Length < 2 || result.Valid.Length < 2)
                    return null;
                var bytes = new List<byte>();
                bool terminated = false;
                bool truncated = false;
                int off = 0;
                while (off + 1 < result.Data.Length && off + 1 < result.Valid.Length)
                {
                    if (!result.Valid[off] || !result.Valid[off + 1])
                    {
                        truncated = true;
                        break;
                    }
                    ushort ch = (ushort)(result.Data[off] | (result.Data[off + 1] << 8));
                    if (ch == 0)
                    {
                        terminated = true;
                        break;
                    }
                    bytes.Add(result.Data[off]);
                    bytes.Add(result.Data[off + 1]);
                    off += 2;
                    if (bytes.Count / 2 >= MaxStringChars)
                    {
                        truncated = true;
                        break;
                    }
                }
                if (bytes.Count == 0 && !terminated)
                    return null;
                if (!terminated && off + 1 >= result.Data.Length)
                    truncated = true;
                string value = Encoding.Unicode.GetString(bytes.ToArray());
                if (truncated)
                    value += "...";
                return "\"" + EscapeDisplayString(value) + "\"";
            }
            else
            {
                var bytes = new List<byte>();
                bool terminated = false;
                bool truncated = false;
                int off = 0;
                while (off < result.Data.Length && off < result.Valid.Length)
                {
                    if (!result.Valid[off])
                    {
                        truncated = true;
                        break;
                    }
                    byte b = result.Data[off];
                    if (b == 0)
                    {
                        terminated = true;
                        break;
                    }
                    bytes.Add(b);
                    off++;
                    if (bytes.Count >= MaxStringChars)
                    {
                        truncated = true;
                        break;
                    }
                }
                if (bytes.Count == 0 && !terminated)
                    return null;
                if (!terminated && off >= result.Data.Length)
                    truncated = true;
                Encoding encoding = GetAnsiEncoding();
                string value = encoding.GetString(bytes.ToArray());
                if (truncated)
                    value += "...";
                return "\"" + EscapeDisplayString(value) + "\"";
            }
        }

        private static Encoding GetAnsiEncoding()
        {
            if (s_ansiEncoding != null)
                return s_ansiEncoding;
            try
            {
                int codePage = CultureInfo.CurrentCulture.TextInfo.ANSICodePage;
                s_ansiEncoding = Encoding.GetEncoding(codePage);
            }
            catch
            {
                try { s_ansiEncoding = Encoding.Latin1; }
                catch { s_ansiEncoding = Encoding.ASCII; }
            }
            return s_ansiEncoding;
        }

        private static string EscapeDisplayString(string value)
        {
            var sb = new StringBuilder(value.Length + 8);
            foreach (char c in value)
            {
                switch (c)
                {
                    case '\\': sb.Append("\\\\"); break;
                    case '"': sb.Append("\\\""); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (char.IsControl(c))
                            sb.AppendFormat(CultureInfo.InvariantCulture, "\\u{0:x4}", (int)c);
                        else
                            sb.Append(c);
                        break;
                }
            }
            return sb.ToString();
        }

        private static string ModeDisplayName(MemoryOutputMode mode)
        {
            switch (mode)
            {
                case MemoryOutputMode.Symbols: return "Symbols";
                case MemoryOutputMode.Dwords: return "Dwords";
                case MemoryOutputMode.Qwords: return "Qwords";
                case MemoryOutputMode.Bytes: return "Bytes";
                case MemoryOutputMode.Ansi: return "ANSI";
                case MemoryOutputMode.Unicode: return "Unicode";
                default: return "no output";
            }
        }

        private void UpdateRows(List<string> lines, bool resetSelection)
        {
            int savedSelection = resetSelection ? 0 : m_selectedRowIndex;
            if (savedSelection < 0) savedSelection = 0;
            if (savedSelection >= m_rowCount) savedSelection = m_rowCount - 1;

            m_isUpdatingRows = true;
            try
            {
                Rows.Clear();
                foreach (string line in lines)
                    Rows.Add(line);
            }
            finally
            {
                m_isUpdatingRows = false;
            }

            m_selectedRowIndex = savedSelection;
            Raise("SelectedRowIndex");
        }

        private static bool TryGetValue(MemoryReadResult result, int offset, int size, out ulong value)
        {
            value = 0;
            if (result == null || result.Data == null || result.Valid == null)
                return false;
            if (offset < 0 || offset + size > result.Data.Length || offset + size > result.Valid.Length)
                return false;
            for (int i = 0; i < size; i++)
            {
                if (!result.Valid[offset + i])
                    return false;
            }
            ulong v = 0;
            for (int i = 0; i < size; i++)
                v |= (ulong)result.Data[offset + i] << (8 * i);
            value = v;
            return true;
        }

        private async Task<MemoryReadResult> TryReadAsync(ulong address, int count)
        {
            try
            {
                return await m_memoryControl.ReadVirtualMemoryAsync(address, (ulong)count);
            }
            catch
            {
                return null;
            }
        }

        private async Task<ulong?> ReadCachedValueAsync(ulong address, int size, Dictionary<ulong, ulong?> cache)
        {
            ulong? cached;
            if (cache.TryGetValue(address, out cached))
                return cached;
            MemoryReadResult result = await TryReadAsync(address, size);
            ulong value;
            ulong? parsed = TryGetValue(result, 0, size, out value) ? (ulong?)value : null;
            cache[address] = parsed;
            return parsed;
        }

        private static string FormatHex(ulong value, int width)
        {
            return value.ToString(width == 16 ? "x16" : "x8", CultureInfo.InvariantCulture);
        }

        private void Raise(string name)
        {
            PropertyChangedEventHandler handler = PropertyChanged;
            if (handler != null)
                handler(this, new PropertyChangedEventArgs(name));
        }
    }
}
