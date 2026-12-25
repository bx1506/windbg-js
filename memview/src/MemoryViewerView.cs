using System;
using System.ComponentModel;
using System.Globalization;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Data;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;
using DbgX.Interfaces;
using DbgX.Interfaces.Services;
using DbgX.Interfaces.UI;

namespace WinDbgMemViewer
{
    public sealed class MemoryViewerView : ToolWindowView, IDbgNotifyTabClosed
    {
        private readonly MemoryViewerViewModel m_viewModel;
        private readonly IDbgThemeService m_themeService;
        private readonly Action m_onClosed;
        private bool m_tabClosed;
        private readonly Grid m_root;
        private readonly TextBox m_addressBox;
        private readonly CheckBox m_x64Box;
        private readonly ComboBox m_modeCombo;
        private readonly ListBox m_rowsList;
        private readonly Canvas m_editOverlay;
        private TextBox m_rowEditor;
        private readonly Popup m_valuePopup;
        private readonly TextBlock m_hoverTextBlock;
        private double m_charWidth;
        private ulong? m_lastHoverValue;
        private Point m_lastHoverPoint;
        private int m_hoverGeneration;
        private ScrollViewer m_listScrollViewer;
        private double m_rowHeight = 18.0;
        private bool m_initializedControls;
        private bool m_isLoaded;
        private bool m_syncingSelection;
        private bool m_syncingX64;
        private bool m_syncingMode;
        private bool m_refreshingRowCount;
        private bool m_inputHooked;
        private bool m_rowCountRefreshPending;
        private int m_lastRowCount;

        public MemoryViewerView(MemoryViewerViewModel viewModel, IDbgThemeService themeService, Action onClosed)
        {
            m_viewModel = viewModel;
            m_themeService = themeService;
            m_onClosed = onClosed;
            DataContext = viewModel;

            ToolWindowView.SetTabTitle(this, new ToolWindowTitle("MemView"));
            ToolWindowView.SetIsWindowPersisted(this, true);
            ToolWindowView.SetIsDocument(this, true);

            m_root = new Grid();
            m_root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            m_root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            m_root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

            var panel = new WrapPanel
            {
                Orientation = Orientation.Horizontal,
                Margin = new Thickness(6, 6, 6, 4),
                VerticalAlignment = VerticalAlignment.Center
            };

            m_x64Box = new CheckBox
            {
                Content = "x64",
                IsChecked = viewModel.IsX64,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 12, 0),
                ToolTip = "Checked: 8-byte addresses and values (x64). Unchecked: 4-byte (x86)"
            };
            AutomationProperties.SetAutomationId(m_x64Box, "MemViewer.X64CheckBox");
            AutomationProperties.SetName(m_x64Box, "x64");
            panel.Children.Add(m_x64Box);

            // Лейбл и поле ввода адреса — одна группа, чтобы переносились вместе.
            var addressGroup = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 12, 0)
            };
            var addressLabel = new TextBlock
            {
                Text = "address:",
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 4, 0)
            };
            addressGroup.Children.Add(addressLabel);

            // Поле ввода адреса сделано компактным.
            m_addressBox = new TextBox
            {
                Width = 150,
                Text = viewModel.AddressExpression,
                VerticalAlignment = VerticalAlignment.Center,
                VerticalContentAlignment = VerticalAlignment.Center,
                ToolTip = "WinDbg address expression (e.g. @$scopeip, @rsp, 0x12345678, module!symbol)"
            };
            AutomationProperties.SetAutomationId(m_addressBox, "MemViewer.AddressBox");
            AutomationProperties.SetName(m_addressBox, "address");
            addressGroup.Children.Add(m_addressBox);
            panel.Children.Add(addressGroup);

            // Лейбл и выпадающий список output — одна группа для совместного переноса.
            var outputGroup = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center
            };
            var modeLabel = new TextBlock
            {
                Text = "output:",
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 4, 0)
            };
            outputGroup.Children.Add(modeLabel);

            m_modeCombo = new ComboBox
            {
                Width = 120,
                VerticalAlignment = VerticalAlignment.Center,
                Items = { string.Empty, "Symbols", "Unicode", "Dwords", "Bytes", "ANSI", "Qwords" },
                SelectedIndex = ModeToIndex(viewModel.Mode)
            };
            AutomationProperties.SetAutomationId(m_modeCombo, "MemViewer.SymbolsCombo");
            AutomationProperties.SetName(m_modeCombo, "output mode");
            outputGroup.Children.Add(m_modeCombo);
            panel.Children.Add(outputGroup);

            Grid.SetRow(panel, 0);
            m_root.Children.Add(panel);

            m_rowsList = new ListBox
            {
                ItemsSource = viewModel.Rows,
                SelectionMode = SelectionMode.Single,
                HorizontalContentAlignment = HorizontalAlignment.Left,
                Margin = new Thickness(0),
                Padding = new Thickness(0),
                BorderThickness = new Thickness(0),
                IsTextSearchEnabled = false
            };
            // Горизонтальный скролл появляется, когда строки шире окна;
            // CanContentScroll=false нужен, чтобы ListBox измерялся по ширине содержимого.
            ScrollViewer.SetVerticalScrollBarVisibility(m_rowsList, ScrollBarVisibility.Disabled);
            // Полоса всегда зарезервирована, чтобы её появление/исчезновение не меняло
            // ViewportHeight и число строк (иначе последняя широкая строка вызывает мерцание).
            ScrollViewer.SetHorizontalScrollBarVisibility(m_rowsList, ScrollBarVisibility.Visible);
            ScrollViewer.SetCanContentScroll(m_rowsList, false);
            AutomationProperties.SetAutomationId(m_rowsList, "MemViewer.RowsList");
            AutomationProperties.SetName(m_rowsList, "memory rows");

            m_editOverlay = new Canvas { ClipToBounds = true };

            var listHost = new Grid { Margin = new Thickness(6, 0, 6, 4) };
            listHost.Children.Add(m_rowsList);
            listHost.Children.Add(m_editOverlay);
            Grid.SetRow(listHost, 1);
            m_root.Children.Add(listHost);

            var statusText = new TextBlock
            {
                Margin = new Thickness(6, 0, 6, 4),
                TextTrimming = TextTrimming.CharacterEllipsis
            };
            statusText.SetBinding(TextBlock.TextProperty, new Binding("StatusText") { Mode = BindingMode.OneWay });
            AutomationProperties.SetAutomationId(statusText, "MemViewer.StatusText");
            Grid.SetRow(statusText, 2);
            m_root.Children.Add(statusText);

            m_hoverTextBlock = new TextBlock
            {
                FontFamily = m_rowsList.FontFamily,
                FontSize = m_rowsList.FontSize,
                TextWrapping = TextWrapping.NoWrap
            };
            AutomationProperties.SetAutomationId(m_hoverTextBlock, "MemViewer.HoverToolTipText");
            m_hoverTextBlock.Foreground = SystemColors.InfoTextBrush;
            var tipBorder = new Border
            {
                Background = SystemColors.InfoBrush,
                BorderBrush = SystemColors.InfoTextBrush,
                BorderThickness = new Thickness(1),
                Padding = new Thickness(6, 4, 6, 4),
                Child = m_hoverTextBlock
            };
            m_valuePopup = new Popup
            {
                Placement = PlacementMode.Absolute,
                StaysOpen = true,
                AllowsTransparency = true,
                IsHitTestVisible = false,
                Child = tipBorder
            };

            Content = m_root;

            ApplyThemeFonts();

            m_addressBox.KeyDown += OnAddressKeyDown;
            m_x64Box.Checked += OnX64Changed;
            m_x64Box.Unchecked += OnX64Changed;
            m_modeCombo.SelectionChanged += OnModeSelectionChanged;
            m_rowsList.PreviewKeyDown += OnRowsPreviewKeyDown;
            m_rowsList.PreviewMouseWheel += OnRowsPreviewMouseWheel;
            m_rowsList.MouseDoubleClick += OnRowsMouseDoubleClick;
            m_rowsList.MouseMove += OnRowsMouseMove;
            m_rowsList.MouseLeave += OnRowsMouseLeave;
            m_rowsList.SelectionChanged += OnRowsSelectionChanged;
            m_rowsList.PreviewMouseRightButtonDown += OnRowsPreviewMouseRightButtonDown;
            m_rowsList.MouseRightButtonUp += OnRowsMouseRightButtonUp;
            m_rowsList.SizeChanged += OnRowsSizeChanged;
            m_viewModel.PropertyChanged += OnViewModelPropertyChanged;
            Loaded += OnLoaded;
            Unloaded += OnUnloaded;
            IsVisibleChanged += OnIsVisibleChanged;

            INotifyPropertyChanged themeNotify = m_themeService as INotifyPropertyChanged;
            if (themeNotify != null)
                themeNotify.PropertyChanged += OnThemePropertyChanged;
            if (m_themeService != null)
            {
                try
                {
                    m_themeService.TextScaleFactorChanged.Subscribe<MemoryViewerView>(this,
                        vm => (sender, args) => vm.OnTextScaleFactorChanged());
                }
                catch
                {
                }
            }

            m_initializedControls = true;
        }

        private static int ModeToIndex(MemoryOutputMode mode)
        {
            switch (mode)
            {
                case MemoryOutputMode.Symbols: return 1;
                case MemoryOutputMode.Unicode: return 2;
                case MemoryOutputMode.Dwords: return 3;
                case MemoryOutputMode.Bytes: return 4;
                case MemoryOutputMode.Ansi: return 5;
                case MemoryOutputMode.Qwords: return 6;
                default: return 0;
            }
        }

        private static MemoryOutputMode IndexToMode(int index)
        {
            switch (index)
            {
                case 1: return MemoryOutputMode.Symbols;
                case 2: return MemoryOutputMode.Unicode;
                case 3: return MemoryOutputMode.Dwords;
                case 4: return MemoryOutputMode.Bytes;
                case 5: return MemoryOutputMode.Ansi;
                case 6: return MemoryOutputMode.Qwords;
                default: return MemoryOutputMode.None;
            }
        }

        private void OnThemePropertyChanged(object sender, PropertyChangedEventArgs e)
        {
            if (e.PropertyName == "ConsoleFontFamily" ||
                e.PropertyName == "ConsoleFontSize" ||
                e.PropertyName == "ToolWindowFontFamily" ||
                e.PropertyName == "ToolWindowFontSize" ||
                e.PropertyName == "TextScaleFactor")
            {
                ScheduleApplyThemeFonts();
            }
        }

        private void OnTextScaleFactorChanged()
        {
            ScheduleApplyThemeFonts();
        }

        private void ScheduleApplyThemeFonts()
        {
            if (!Dispatcher.CheckAccess())
            {
                Dispatcher.BeginInvoke(new Action(ApplyThemeFonts));
                return;
            }
            ApplyThemeFonts();
        }

        // Применяет выбранные в WinDbg шрифты: консольный — для строк памяти,
        // шрифт окон инструментов — для элементов панели.
        private void ApplyThemeFonts()
        {
            FontFamily consoleFamily = null;
            FontFamily uiFamily = null;
            double consoleSize = 14.0;
            double uiSize = 12.0;
            double scale = 1.0;
            if (m_themeService != null)
            {
                try
                {
                    consoleFamily = m_themeService.ConsoleFontFamily;
                    consoleSize = m_themeService.ConsoleFontSize;
                    uiFamily = m_themeService.ToolWindowFontFamily;
                    uiSize = m_themeService.ToolWindowFontSize;
                    scale = m_themeService.TextScaleFactor;
                }
                catch
                {
                }
            }
            if (consoleFamily == null)
                consoleFamily = new FontFamily("Consolas");
            if (uiFamily == null)
                uiFamily = new FontFamily("Segoe UI");
            if (double.IsNaN(scale) || scale <= 0)
                scale = 1.0;
            if (double.IsNaN(consoleSize) || consoleSize <= 0)
                consoleSize = 14.0;
            if (double.IsNaN(uiSize) || uiSize <= 0)
                uiSize = 12.0;

            double effectiveConsoleSize = consoleSize * scale;
            double effectiveUiSize = uiSize * scale;

            TextElement.SetFontFamily(m_root, uiFamily);
            TextElement.SetFontSize(m_root, effectiveUiSize);

            m_rowsList.FontFamily = consoleFamily;
            m_rowsList.FontSize = effectiveConsoleSize;
            m_charWidth = MeasureCharWidth(16);
            if (m_hoverTextBlock != null)
            {
                m_hoverTextBlock.FontFamily = consoleFamily;
                m_hoverTextBlock.FontSize = effectiveConsoleSize;
            }

            double newRowHeight = CalculateRowHeight(consoleFamily, effectiveConsoleSize);
            if (m_rowsList.ItemContainerStyle == null || Math.Abs(newRowHeight - m_rowHeight) > 0.01)
            {
                m_rowHeight = newRowHeight;
                m_rowsList.ItemContainerStyle = CreateRowStyle(m_rowHeight);
            }
            ScheduleRowCountRefresh();
        }

        private static double CalculateRowHeight(FontFamily family, double fontSize)
        {
            double height;
            try
            {
                var probe = new TextBlock { Text = "Ag", FontFamily = family, FontSize = fontSize };
                probe.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
                height = Math.Ceiling(probe.DesiredSize.Height) + 2.0;
            }
            catch
            {
                height = Math.Ceiling(fontSize * 1.4) + 2.0;
            }
            if (height < 8.0)
                height = 8.0;
            return height;
        }

        private static Style CreateRowStyle(double rowHeight)
        {
            var style = new Style(typeof(ListBoxItem));
            style.Setters.Add(new Setter(FrameworkElement.HeightProperty, rowHeight));
            style.Setters.Add(new Setter(Control.PaddingProperty, new Thickness(0)));
            style.Setters.Add(new Setter(Control.BorderThicknessProperty, new Thickness(0)));
            style.Setters.Add(new Setter(Control.MarginProperty, new Thickness(0)));
            style.Setters.Add(new Setter(Control.VerticalContentAlignmentProperty, VerticalAlignment.Center));
            return style;
        }

        private static T FindVisualChild<T>(DependencyObject parent) where T : DependencyObject
        {
            if (parent == null)
                return null;
            int count = VisualTreeHelper.GetChildrenCount(parent);
            for (int i = 0; i < count; i++)
            {
                DependencyObject child = VisualTreeHelper.GetChild(parent, i);
                T match = child as T;
                if (match != null)
                    return match;
                T nested = FindVisualChild<T>(child);
                if (nested != null)
                    return nested;
            }
            return null;
        }

        private void HookListScrollViewer()
        {
            if (m_listScrollViewer != null)
                return;
            m_rowsList.ApplyTemplate();
            m_listScrollViewer = FindVisualChild<ScrollViewer>(m_rowsList);
            if (m_listScrollViewer != null)
                m_listScrollViewer.ScrollChanged += OnListScrollChanged;
        }

        private void OnListScrollChanged(object sender, ScrollChangedEventArgs e)
        {
            if (e.ViewportHeightChange != 0 || e.ExtentWidthChange != 0 || e.ViewportWidthChange != 0)
                ScheduleRowCountRefresh();
        }

        private int ComputeVisibleRows()
        {
            double availableHeight = m_rowsList.ActualHeight;
            if (m_listScrollViewer != null && m_listScrollViewer.ViewportHeight > 0)
                availableHeight = m_listScrollViewer.ViewportHeight;
            int rows = (int)Math.Floor(availableHeight / m_rowHeight);
            if (rows < 1) rows = 1;
            if (rows > MemoryViewerViewModel.MaxRowCount) rows = MemoryViewerViewModel.MaxRowCount;
            return rows;
        }

        private void ScheduleRowCountRefresh()
        {
            Dispatcher.BeginInvoke(new Action(async delegate
            {
                try
                {
                    await RefreshRowCountAsync();
                }
                catch (Exception ex)
                {
                    m_viewModel.ReportError(ex);
                }
            }), DispatcherPriority.Loaded);
        }

        private async Task RefreshRowCountAsync()
        {
            if (!m_isLoaded)
                return;
            if (m_refreshingRowCount)
            {
                m_rowCountRefreshPending = true;
                return;
            }
            m_refreshingRowCount = true;
            try
            {
                do
                {
                    m_rowCountRefreshPending = false;
                    HookListScrollViewer();
                    int rows = ComputeVisibleRows();
                    if (rows != m_lastRowCount)
                    {
                        m_lastRowCount = rows;
                        CloseHoverTooltip();
                        HideRowEditor();
                        await m_viewModel.SetRowCountAsync(rows);
                    }
                }
                while (m_rowCountRefreshPending);
            }
            finally
            {
                m_refreshingRowCount = false;
            }
        }

        private async void OnLoaded(object sender, RoutedEventArgs e)
        {
            try
            {
                m_isLoaded = true;
                HookListScrollViewer();
                HookInputManager();
                int rows = ComputeVisibleRows();
                m_lastRowCount = rows;
                await m_viewModel.EnsureInitializedAsync(rows);
                m_rowsList.Focus();
                ScheduleRowCountRefresh();
            }
            catch (Exception ex)
            {
                m_viewModel.ReportError(ex);
            }
        }

        private async void OnRowsSizeChanged(object sender, SizeChangedEventArgs e)
        {
            if (!m_isLoaded)
                return;
            try
            {
                await RefreshRowCountAsync();
            }
            catch (Exception ex)
            {
                m_viewModel.ReportError(ex);
            }
        }

        private async void OnIsVisibleChanged(object sender, DependencyPropertyChangedEventArgs e)
        {
            if (!IsVisible || !m_isLoaded)
                return;
            try
            {
                HookListScrollViewer();
                int rows = ComputeVisibleRows();
                if (rows != m_lastRowCount)
                {
                    m_lastRowCount = rows;
                    HideRowEditor();
                    await m_viewModel.SetRowCountAsync(rows);
                }
                await m_viewModel.EnsureInitializedAsync(rows);
            }
            catch (Exception ex)
            {
                m_viewModel.ReportError(ex);
            }
        }

        private async void OnAddressKeyDown(object sender, KeyEventArgs e)
        {
            if (e.Key != Key.Enter)
                return;
            e.Handled = true;
            try
            {
                HideRowEditor();
                m_viewModel.AddressExpression = m_addressBox.Text;
                if (await m_viewModel.ApplyAddressAsync())
                    m_rowsList.Focus();
            }
            catch (Exception ex)
            {
                m_viewModel.ReportError(ex);
            }
        }

        private async void OnX64Changed(object sender, RoutedEventArgs e)
        {
            if (m_syncingX64)
                return;
            try
            {
                CloseHoverTooltip();
                HideRowEditor();
                bool isX64 = m_x64Box.IsChecked == true;
                bool changed = m_viewModel.IsX64 != isX64;
                m_viewModel.IsX64 = isX64;
                if (changed)
                    await m_viewModel.RenderAsync();
            }
            catch (Exception ex)
            {
                m_viewModel.ReportError(ex);
            }
        }

        // Переключение режима вывода применяется сразу, без Enter.
        private async void OnModeSelectionChanged(object sender, SelectionChangedEventArgs e)
        {
            if (!m_initializedControls || m_syncingMode)
                return;
            try
            {
                CloseHoverTooltip();
                HideRowEditor();
                MemoryOutputMode mode = IndexToMode(m_modeCombo.SelectedIndex);
                if (m_viewModel.Mode != mode)
                {
                    m_viewModel.Mode = mode;
                    await m_viewModel.RenderAsync();
                }
            }
            catch (Exception ex)
            {
                m_viewModel.ReportError(ex);
            }
        }

        private async Task CycleOutputModeAsync(int direction)
        {
            int count = m_modeCombo.Items.Count;
            int current = ModeToIndex(m_viewModel.Mode);
            int next = (current + direction) % count;
            if (next < 0)
                next += count;
            MemoryOutputMode mode = IndexToMode(next);
            HideRowEditor();
            if (m_viewModel.Mode != mode)
            {
                m_viewModel.Mode = mode;
                await m_viewModel.RenderAsync();
            }
        }

        private void HookInputManager()
        {
            if (m_inputHooked)
                return;
            InputManager.Current.PreProcessInput += OnPreProcessInput;
            m_inputHooked = true;
        }

        private void OnUnloaded(object sender, RoutedEventArgs e)
        {
            if (m_inputHooked)
            {
                InputManager.Current.PreProcessInput -= OnPreProcessInput;
                m_inputHooked = false;
            }
        }

        public bool OnTabClosed()
        {
            if (m_tabClosed)
                return true;
            m_tabClosed = true;
            try { CloseHoverTooltip(); } catch { }
            OnUnloaded(this, null);
            INotifyPropertyChanged themeNotify = m_themeService as INotifyPropertyChanged;
            if (themeNotify != null)
                themeNotify.PropertyChanged -= OnThemePropertyChanged;
            m_viewModel.PropertyChanged -= OnViewModelPropertyChanged;
            m_viewModel.Dispose();
            if (m_onClosed != null)
                m_onClosed();
            return true;
        }

        // WinDbg глобально перехватывает Ctrl+Up/Down (переход по кадрам стека) на уровне окна
        // раньше списка строк, поэтому обрабатываем сочетание до маршрутизации события,
        // но только когда активен основной список со строками.
        private void OnPreProcessInput(object sender, PreProcessInputEventArgs e)
        {
            KeyEventArgs keyArgs = e.StagingItem.Input as KeyEventArgs;
            if (keyArgs == null)
                return;
            if (keyArgs.RoutedEvent != Keyboard.PreviewKeyDownEvent && keyArgs.RoutedEvent != Keyboard.KeyDownEvent)
                return;
            if (!m_rowsList.IsKeyboardFocusWithin)
                return;
            bool ctrl = (keyArgs.KeyboardDevice.Modifiers & ModifierKeys.Control) != 0;
            if (!ctrl || (keyArgs.Key != Key.Up && keyArgs.Key != Key.Down))
                return;
            keyArgs.Handled = true;
            if (keyArgs.RoutedEvent == Keyboard.PreviewKeyDownEvent)
            {
                int direction = keyArgs.Key == Key.Down ? 1 : -1;
                Dispatcher.BeginInvoke(new Action(async delegate
                {
                    try
                    {
                        await CycleOutputModeAsync(direction);
                    }
                    catch (Exception ex)
                    {
                        m_viewModel.ReportError(ex);
                    }
                }));
            }
        }

        private async void OnRowsPreviewKeyDown(object sender, KeyEventArgs e)
        {
            try
            {
                CloseHoverTooltip();
                bool ctrl = (Keyboard.Modifiers & ModifierKeys.Control) != 0;
                if (ctrl && (e.Key == Key.Up || e.Key == Key.Down))
                {
                    e.Handled = true;
                    await CycleOutputModeAsync(e.Key == Key.Down ? 1 : -1);
                }
                else if (e.Key == Key.Down)
                {
                    e.Handled = true;
                    HideRowEditor();
                    await m_viewModel.MoveCursorAsync(1);
                }
                else if (e.Key == Key.Up)
                {
                    e.Handled = true;
                    HideRowEditor();
                    await m_viewModel.MoveCursorAsync(-1);
                }
                else if (e.Key == Key.PageDown)
                {
                    e.Handled = true;
                    HideRowEditor();
                    await m_viewModel.PageAsync(1);
                }
                else if (e.Key == Key.PageUp)
                {
                    e.Handled = true;
                    HideRowEditor();
                    await m_viewModel.PageAsync(-1);
                }
                else if (e.Key == Key.Right)
                {
                    e.Handled = true;
                    HideRowEditor();
                    if (ctrl)
                        await m_viewModel.SetDerefDepthAsync(m_viewModel.DerefDepth + 1);
                    else
                        await m_viewModel.JumpToSelectedValueAsync();
                }
                else if (e.Key == Key.Left)
                {
                    e.Handled = true;
                    HideRowEditor();
                    if (ctrl)
                        await m_viewModel.SetDerefDepthAsync(m_viewModel.DerefDepth - 1);
                    else
                        await m_viewModel.GoBackAsync();
                }
            }
            catch (Exception ex)
            {
                m_viewModel.ReportError(ex);
            }
        }

        // Вертикальный скролл колесом мыши: прокручивает адреса, сохраняя курсор.
        private async void OnRowsPreviewMouseWheel(object sender, MouseWheelEventArgs e)
        {
            e.Handled = true;
            try
            {
                CloseHoverTooltip();
                HideRowEditor();
                int notches = Math.Max(1, Math.Abs(e.Delta) / 120);
                int linesPerNotch = SystemParameters.WheelScrollLines;
                long rows;
                if (linesPerNotch < 0)
                    rows = (long)notches * m_viewModel.RowCount;
                else
                {
                    if (linesPerNotch == 0)
                        linesPerNotch = 1;
                    rows = (long)notches * linesPerNotch;
                }
                if (e.Delta > 0)
                    rows = -rows;
                if (rows == 0)
                    return;
                await m_viewModel.ScrollRowsAsync(rows);
            }
            catch (Exception ex)
            {
                m_viewModel.ReportError(ex);
            }
        }

        // Двойной клик по строке: поверх строки показываем TextBox с полным текстом,
        // текст сразу выделяется; при потере фокуса TextBox убирается.
        private void OnRowsMouseDoubleClick(object sender, MouseButtonEventArgs e)
        {
            if (e.ChangedButton != MouseButton.Left)
                return;
            try
            {
                ListBoxItem item = FindListBoxItem(e.OriginalSource);
                if (item == null)
                    return;
                int index = m_rowsList.ItemContainerGenerator.IndexFromContainer(item);
                if (index < 0)
                    return;
                CloseHoverTooltip();
                m_rowsList.SelectedIndex = index;
                m_viewModel.SelectedRowIndex = index;
                ShowRowEditor(item, index);
                e.Handled = true;
            }
            catch (Exception ex)
            {
                m_viewModel.ReportError(ex);
            }
        }

        private string GetHoverCell(ListBoxItem item, MouseEventArgs e)
        {
            int width = m_viewModel.IsX64 ? 16 : 8;
            int columns = m_viewModel.DerefDepth + 2;
            int totalChars = columns * (width + 1) - 1;
            TextBlock textBlock = FindVisualChild<TextBlock>(item);
            Point point = textBlock != null ? e.GetPosition(textBlock) : e.GetPosition(item);
            double charWidth = m_charWidth > 0 ? m_charWidth : MeasureCharWidth(width);
            if (charWidth <= 0 || point.X < 0)
                return null;
            int charIndex = (int)Math.Floor(point.X / charWidth);
            if (charIndex < 0 || charIndex >= totalChars)
                return null;
            int posInColumn = charIndex % (width + 1);
            if (posInColumn >= width)
                return null;
            int column = charIndex / (width + 1);
            int index = m_rowsList.ItemContainerGenerator.IndexFromContainer(item);
            if (index < 0 || index >= m_rowsList.Items.Count)
                return null;
            string row = m_rowsList.Items[index] as string;
            if (string.IsNullOrEmpty(row))
                return null;
            int start = column * (width + 1);
            if (start + width > row.Length)
                return null;
            return row.Substring(start, width);
        }

        // Наведение на значение в любой колонке: формируем подсказку с символом,
        // строками Unicode/ANSI и дизассемблированием по этому адресу.
        private void OnRowsMouseMove(object sender, MouseEventArgs e)
        {
            try
            {
                m_lastHoverPoint = e.GetPosition(m_rowsList);
                ListBoxItem item = FindListBoxItem(e.OriginalSource);
                if (item == null)
                {
                    CloseHoverTooltip();
                    return;
                }
                string cell = GetHoverCell(item, e);
                ulong value;
                if (string.IsNullOrEmpty(cell) || cell.IndexOf('?') >= 0 ||
                    !ulong.TryParse(cell, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out value))
                {
                    CloseHoverTooltip();
                    return;
                }
                if (m_lastHoverValue.HasValue && m_lastHoverValue.Value == value)
                {
                    if (m_valuePopup.IsOpen)
                        PositionHoverTooltip(m_lastHoverPoint);
                    return;
                }
                m_lastHoverValue = value;
                int generation = ++m_hoverGeneration;
                var unused = UpdateHoverTooltipAsync(value, generation);
            }
            catch (Exception ex)
            {
                m_viewModel.ReportError(ex);
            }
        }

        private void OnRowsMouseLeave(object sender, MouseEventArgs e)
        {
            CloseHoverTooltip();
        }

        private async Task UpdateHoverTooltipAsync(ulong value, int generation)
        {
            string info;
            try
            {
                info = await m_viewModel.BuildHoverInfoAsync(value);
            }
            catch (Exception ex)
            {
                m_viewModel.ReportError(ex);
                return;
            }
            if (generation != m_hoverGeneration)
                return;
            if (string.IsNullOrEmpty(info))
            {
                m_valuePopup.IsOpen = false;
                m_hoverTextBlock.Text = string.Empty;
                return;
            }
            m_hoverTextBlock.Text = info;
            m_hoverTextBlock.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
            PositionHoverTooltip(m_lastHoverPoint);
            if (!m_valuePopup.IsOpen)
                m_valuePopup.IsOpen = true;
            _ = Dispatcher.BeginInvoke(new Action(delegate
            {
                if (m_valuePopup.IsOpen)
                    PositionHoverTooltip(m_lastHoverPoint);
            }), DispatcherPriority.Loaded);
        }

        // Размещает подсказку рядом с курсором, не давая ей уйти за пределы списка.
        private void PositionHoverTooltip(Point hoverPoint)
        {
            double width = m_hoverTextBlock.DesiredSize.Width;
            if (width <= 0)
                width = m_hoverTextBlock.ActualWidth;
            double height = m_hoverTextBlock.DesiredSize.Height;
            if (height <= 0)
                height = m_hoverTextBlock.ActualHeight;
            double tipWidth = width + 24;
            double tipHeight = height + 18;
            Point screenPoint = m_rowsList.PointToScreen(hoverPoint);
            PresentationSource source = PresentationSource.FromVisual(m_rowsList);
            if (source != null && source.CompositionTarget != null)
                screenPoint = source.CompositionTarget.TransformFromDevice.Transform(screenPoint);
            double x = screenPoint.X + 14;
            double y = screenPoint.Y + 18;
            double virtualLeft = SystemParameters.VirtualScreenLeft;
            double virtualTop = SystemParameters.VirtualScreenTop;
            double virtualRight = virtualLeft + SystemParameters.VirtualScreenWidth;
            double virtualBottom = virtualTop + SystemParameters.VirtualScreenHeight;
            if (x + tipWidth > virtualRight)
                x = screenPoint.X - tipWidth - 10;
            if (y + tipHeight > virtualBottom)
                y = screenPoint.Y - tipHeight - 10;
            if (x < virtualLeft) x = virtualLeft;
            if (y < virtualTop) y = virtualTop;
            m_valuePopup.HorizontalOffset = x;
            m_valuePopup.VerticalOffset = y;
        }

        private void CloseHoverTooltip()
        {
            m_hoverGeneration++;
            m_lastHoverValue = null;
            if (m_valuePopup != null)
                m_valuePopup.IsOpen = false;
        }

        private void ShowRowEditor(ListBoxItem item, int index)
        {
            HideRowEditor();
            if (item == null || index < 0 || index >= m_rowsList.Items.Count)
                return;
            string text = m_rowsList.Items[index] as string;
            if (text == null)
                return;

            Point position = item.TranslatePoint(new Point(0, 0), m_editOverlay);
            double width = item.ActualWidth;
            if (width <= 0)
                width = m_rowsList.ActualWidth;
            double height = item.ActualHeight;
            if (height <= 0)
                height = m_rowHeight;

            var editor = new TextBox
            {
                Text = text,
                IsReadOnly = true,
                FontFamily = m_rowsList.FontFamily,
                FontSize = m_rowsList.FontSize,
                Padding = new Thickness(0),
                Margin = new Thickness(0),
                BorderThickness = new Thickness(1),
                VerticalContentAlignment = VerticalAlignment.Center,
                HorizontalContentAlignment = HorizontalAlignment.Left,
                TextWrapping = TextWrapping.NoWrap,
                AcceptsReturn = false,
                Width = width,
                Height = height
            };
            AutomationProperties.SetAutomationId(editor, "MemViewer.RowEditor");
            AutomationProperties.SetName(editor, "row editor");
            Canvas.SetLeft(editor, position.X);
            Canvas.SetTop(editor, position.Y);
            editor.LostFocus += OnRowEditorLostFocus;
            editor.KeyDown += OnRowEditorKeyDown;
            m_rowEditor = editor;
            m_editOverlay.Children.Add(editor);
            editor.Focus();
            editor.SelectAll();
            editor.Dispatcher.BeginInvoke(new Action(delegate
            {
                if (m_rowEditor == editor)
                {
                    if (!editor.IsKeyboardFocusWithin)
                        editor.Focus();
                    editor.SelectAll();
                }
            }), DispatcherPriority.Input);
        }

        private void HideRowEditor()
        {
            TextBox editor = m_rowEditor;
            if (editor == null)
                return;
            m_rowEditor = null;
            editor.LostFocus -= OnRowEditorLostFocus;
            editor.KeyDown -= OnRowEditorKeyDown;
            if (m_editOverlay.Children.Contains(editor))
                m_editOverlay.Children.Remove(editor);
        }

        private void OnRowEditorLostFocus(object sender, RoutedEventArgs e)
        {
            if (ReferenceEquals(sender, m_rowEditor))
                HideRowEditor();
        }

        private void OnRowEditorKeyDown(object sender, KeyEventArgs e)
        {
            if (e.Key == Key.Escape)
            {
                e.Handled = true;
                HideRowEditor();
                m_rowsList.Focus();
            }
        }

        private void OnRowsSelectionChanged(object sender, SelectionChangedEventArgs e)
        {
            if (m_syncingSelection || m_viewModel.IsUpdatingRows)
                return;
            if (m_rowsList.SelectedIndex >= 0)
                m_viewModel.SelectedRowIndex = m_rowsList.SelectedIndex;
        }

        // Правый клик по строке: выделяем строку и копируем значение колонки под указателем мыши.
        private void OnRowsPreviewMouseRightButtonDown(object sender, MouseButtonEventArgs e)
        {
            ListBoxItem item = FindListBoxItem(e.OriginalSource);
            if (item == null)
                return;
            int index = m_rowsList.ItemContainerGenerator.IndexFromContainer(item);
            if (index >= 0)
            {
                CloseHoverTooltip();
                m_rowsList.SelectedIndex = index;
                m_viewModel.SelectedRowIndex = index;
                m_rowsList.Focus();
            }
        }

        private void OnRowsMouseRightButtonUp(object sender, MouseButtonEventArgs e)
        {
            ListBoxItem item = FindListBoxItem(e.OriginalSource);
            if (item == null)
                return;
            int index = m_rowsList.ItemContainerGenerator.IndexFromContainer(item);
            if (index < 0 || index >= m_rowsList.Items.Count)
                return;
            string row = m_rowsList.Items[index] as string;
            if (string.IsNullOrEmpty(row))
                return;
            try
            {
                string cell = GetCellUnderPointer(row, item, e);
                if (!string.IsNullOrEmpty(cell))
                {
                    Clipboard.SetText(cell);
                    e.Handled = true;
                }
            }
            catch (Exception ex)
            {
                m_viewModel.ReportError(ex);
            }
        }

        // Возвращает текст колонки (адрес, значение или deref-колонка) под указателем мыши.
        private string GetCellUnderPointer(string row, ListBoxItem item, MouseEventArgs e)
        {
            int width = m_viewModel.IsX64 ? 16 : 8;
            int maxColumn = m_viewModel.DerefDepth + 1;
            TextBlock textBlock = FindVisualChild<TextBlock>(item);
            Point point = textBlock != null ? e.GetPosition(textBlock) : e.GetPosition(item);
            double charWidth = m_charWidth > 0 ? m_charWidth : MeasureCharWidth(width);
            int charIndex = charWidth > 0 ? (int)Math.Floor(point.X / charWidth) : 0;
            if (charIndex < 0)
                charIndex = 0;
            int column = charIndex / (width + 1);
            if (column < 0)
                column = 0;
            if (column > maxColumn)
                column = maxColumn;
            int start = column * (width + 1);
            if (start + width <= row.Length)
                return row.Substring(start, width);
            string[] parts = row.Split(' ');
            if (column < parts.Length)
                return parts[column];
            return null;
        }

        private double MeasureCharWidth(int sampleLength)
        {
            try
            {
                var probe = new TextBlock
                {
                    Text = new string('0', sampleLength),
                    FontFamily = m_rowsList.FontFamily,
                    FontSize = m_rowsList.FontSize
                };
                probe.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
                if (probe.DesiredSize.Width > 0)
                    return probe.DesiredSize.Width / sampleLength;
            }
            catch
            {
            }
            return 0;
        }

        private ListBoxItem FindListBoxItem(object originalSource)
        {
            DependencyObject source = originalSource as DependencyObject;
            if (source == null)
                return null;
            return ItemsControl.ContainerFromElement(m_rowsList, source) as ListBoxItem;
        }

        private void OnViewModelPropertyChanged(object sender, PropertyChangedEventArgs e)
        {
            if (e.PropertyName == "SelectedRowIndex")
            {
                SyncSelectionFromViewModel();
            }
            else if (e.PropertyName == "IsX64")
            {
                bool isX64 = m_viewModel.IsX64;
                if (m_x64Box.IsChecked != isX64)
                {
                    m_syncingX64 = true;
                    try
                    {
                        m_x64Box.IsChecked = isX64;
                    }
                    finally
                    {
                        m_syncingX64 = false;
                    }
                }
            }
            else if (e.PropertyName == "Mode")
            {
                int index = ModeToIndex(m_viewModel.Mode);
                if (m_modeCombo.SelectedIndex != index)
                {
                    m_syncingMode = true;
                    try
                    {
                        m_modeCombo.SelectedIndex = index;
                    }
                    finally
                    {
                        m_syncingMode = false;
                    }
                }
            }
        }

        private void SyncSelectionFromViewModel()
        {
            int index = m_viewModel.SelectedRowIndex;
            if (index < 0)
                index = 0;
            if (m_rowsList.Items.Count == 0)
                return;
            if (index >= m_rowsList.Items.Count)
                index = m_rowsList.Items.Count - 1;
            if (m_rowsList.SelectedIndex != index)
            {
                m_syncingSelection = true;
                try
                {
                    m_rowsList.SelectedIndex = index;
                }
                finally
                {
                    m_syncingSelection = false;
                }
            }
            object item = m_rowsList.Items[index];
            if (item != null)
                m_rowsList.ScrollIntoView(item);
        }
    }
}
