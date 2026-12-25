using System;
using System.Collections.Generic;
using System.ComponentModel.Composition;
using System.Windows;
using System.Windows.Controls;
using DbgX.Interfaces;
using DbgX.Interfaces.Listeners;
using DbgX.Interfaces.Services;
using DbgX.Interfaces.UI;

// Описание окна Memory Viewer и кнопки на ленте для его открытия.
namespace WinDbgMemViewer
{
    // Фабрика окна инструмента; WinDbgX открывает его по имени "MemoryViewerToolWindow".
    // Каждый вызов с новым параметром создаёт отдельную вкладку MemView.
    [Export(typeof(IDbgToolWindow))]
    [NamedPartMetadata("MemoryViewerToolWindow")]
    public sealed class MemoryViewerToolWindow : IDbgToolWindow
    {
        [Import]
        private IDbgThemeService m_themeService;

        [Import]
        private ICompositionService m_compositionService;

        [Import]
        private IDbgToolWindowManager m_toolWindowManager;

        private readonly Dictionary<string, MemoryViewerView> m_views =
            new Dictionary<string, MemoryViewerView>(StringComparer.Ordinal);

        [ClientCommand(Name = ".memview", Description = "Opens a new MemView tab.")]
        public void ShowMemoryViewer()
        {
            string id = Guid.NewGuid().ToString("N");
            m_toolWindowManager.ActivateToolWindow("MemoryViewerToolWindow", id);
        }

        public FrameworkElement GetToolWindowView(object parameter)
        {
            string id = parameter == null ? string.Empty : parameter.ToString();
            MemoryViewerView view;
            if (!m_views.TryGetValue(id, out view))
            {
                var viewModel = new MemoryViewerViewModel();
                m_compositionService.SatisfyImportsOnce(viewModel);
                view = new MemoryViewerView(viewModel, m_themeService, delegate { m_views.Remove(id); });
                ToolWindowView.SetPersistedWindowSettings(view, id);
                m_views[id] = view;
            }
            return view;
        }
    }

    // Группа «Memory Viewer» на вкладке ленты View.
    [Export(typeof(IDbgRibbonTabExtension))]
    [RibbonTabExtensionMetadata("ViewRibbonTab", 95)]
    public sealed class MemoryViewerRibbonExtension : IDbgRibbonTabExtension
    {
        [Import]
        private IDbgReporter m_reporter;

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
                        Header = "MemView",
                        Size = Fluent.RibbonControlSize.Large,
                        // Используем штатную иконку памяти из ресурсов WinDbgX.
                        Icon = "pack://application:,,,/DbgXUI;component/Resources/Ribbon/memory_16.png",
                        LargeIcon = "pack://application:,,,/DbgXUI;component/Resources/Ribbon/memory_32.png"
                    };
                    button.Click += delegate
                    {
                        try { m_commands.ExecuteCommand(".memview"); }
                        catch (Exception ex)
                        {
                            try { m_reporter.Error(false, ex, "Memory Viewer extension"); } catch { }
                        }
                    };
                    group.Items.Add(button);
                    m_group = group;
                }
                return m_group;
            }
        }
    }
}
