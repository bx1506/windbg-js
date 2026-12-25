using System;
using System.ComponentModel.Composition;
using System.Windows;
using System.Windows.Controls;
using DbgX.Interfaces;
using DbgX.Interfaces.Services;
using DbgX.Interfaces.UI;

// Описание окна Memory Viewer и кнопки на ленте для его открытия.
namespace WinDbgMemViewer
{
    // Фабрика окна инструмента; WinDbgX открывает его по имени "MemoryViewerToolWindow".
        [Export(typeof(IDbgToolWindow))]
    [NamedPartMetadata("MemoryViewerToolWindow")]
    public sealed class MemoryViewerToolWindow : IDbgToolWindow
    {
        [Import]
        private MemoryViewerViewModel m_viewModel;

        [Import]
        private IDbgThemeService m_themeService;

        private FrameworkElement m_view;

        public FrameworkElement GetToolWindowView(object parameter)
        {
            if (m_view == null)
                m_view = new MemoryViewerView(m_viewModel, m_themeService);
            return m_view;
        }
    }

    // Группа «Memory Viewer» на вкладке ленты View.
        [Export(typeof(IDbgRibbonTabExtension))]
    [RibbonTabExtensionMetadata("ViewRibbonTab", 95)]
    public sealed class MemoryViewerRibbonExtension : IDbgRibbonTabExtension
    {
        [Import]
        private MemoryViewerViewModel m_viewModel;

        [Import]
        private IDbgClientCommandManager m_commands;

        private Control m_group;

        public Control TabGroup
        {
            get
            {
                if (m_group == null)
                {
                    var group = new Fluent.RibbonGroupBox { Header = "Memory Viewer" };
                    var button = new Fluent.Button
                    {
                        Header = "Memory Viewer",
                        Size = Fluent.RibbonControlSize.Large,
                        // Используем штатную иконку памяти из ресурсов WinDbgX.
                        Icon = "pack://application:,,,/DbgXUI;component/Resources/Ribbon/memory_16.png",
                        LargeIcon = "pack://application:,,,/DbgXUI;component/Resources/Ribbon/memory_32.png"
                    };
                    button.Click += delegate
                    {
                        try { m_commands.ExecuteCommand(".memview"); }
                        catch (Exception ex) { m_viewModel.ReportError(ex); }
                    };
                    group.Items.Add(button);
                    m_group = group;
                }
                return m_group;
            }
        }
    }
}
