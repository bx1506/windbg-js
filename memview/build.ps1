# Сборка WinDbgMemViewer.dll — UI-расширения WinDbgX «Memory Viewer».
# Используется компилятор Roslyn из установленного .NET SDK (dotnet берётся из PATH);
# ссылки берутся из сборок .NET 10 установленного пакета WinDbg, чтобы версии совпадали во время работы.
$ErrorActionPreference = 'Stop'

$pkg = Get-AppxPackage Microsoft.WinDbg | Sort-Object Version -Descending | Select-Object -First 1
if (-not $pkg) { throw 'Пакет Microsoft.WinDbg не найден.' }
$dir = $pkg.InstallLocation
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $root
$outDir = Join-Path $repo '.tmp\memview'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

# Ищем csc.dll в самом новом .NET SDK, путь к которому сообщает dotnet --list-sdks.
$csc = $null
$sdkCandidates = @()
foreach ($line in (& dotnet --list-sdks 2>$null)) {
    if ($line -match '^\s*(\d+(?:\.\d+)+)\S*\s+\[(.+)\]\s*$') {
        $sdkCandidates += New-Object PSObject -Property @{
            Version = [version]($Matches[1])
            Name = $Matches[1]
            Root = $Matches[2]
        }
    }
}
foreach ($sdk in ($sdkCandidates | Sort-Object Version -Descending)) {
    $candidate = Join-Path (Join-Path $sdk.Root $sdk.Name) 'Roslyn\bincore\csc.dll'
    if (Test-Path $candidate) { $csc = $candidate; break }
}
if (-not $csc) { throw 'csc.dll не найден (установите .NET SDK).' }

$refNames = @(
    'System.Private.CoreLib.dll', 'System.Runtime.dll', 'netstandard.dll',
    'System.Collections.dll', 'System.ObjectModel.dll', 'System.Linq.dll',
    'System.ComponentModel.dll', 'System.ComponentModel.Composition.dll', 'System.ComponentModel.Primitives.dll',
    'System.ComponentModel.TypeConverter.dll', 'System.Text.Encoding.Extensions.dll',
    'System.Text.Encoding.CodePages.dll',
    'PresentationFramework.dll', 'PresentationCore.dll', 'WindowsBase.dll',
    'System.Xaml.dll', 'System.Runtime.Extensions.dll', 'System.Threading.dll',
    'System.Runtime.InteropServices.dll',
    'DbgX.Interfaces.dll', 'DbgX.Interfaces.Internal.dll', 'Fluent.dll'
)

$argsList = @(
    '-nologo', '-target:library', '-langversion:9.0', '-nostdlib+', '-noconfig', '-optimize+',
    '-nowarn:1701,1702,0649', '-codepage:65001',
    "-out:$outDir\WinDbgMemViewer.dll"
)
foreach ($name in $refNames) {
    $path = Join-Path $dir $name
    if (-not (Test-Path $path)) { throw "Не найдена сборка для ссылки: $path" }
    $argsList += "-r:$path"
}
foreach ($source in Get-ChildItem (Join-Path $root 'src') -Filter '*.cs' | Sort-Object Name) {
    $argsList += $source.FullName
}

& dotnet exec $csc @argsList
if ($LASTEXITCODE -ne 0) { throw "Ошибка компиляции csc, код выхода $LASTEXITCODE" }
$binDir = Join-Path $root 'bin'
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
Copy-Item (Join-Path $outDir 'WinDbgMemViewer.dll') (Join-Path $binDir 'WinDbgMemViewer.dll') -Force
Write-Host "Собрано: $outDir\WinDbgMemViewer.dll"
Write-Host "Скопировано: $binDir\WinDbgMemViewer.dll"
