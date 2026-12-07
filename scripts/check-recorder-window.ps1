# Reads standalone Recorder window state. Never starts, moves or closes the app.
$ErrorActionPreference = 'Stop'
try {
    Write-Output 'Understudy Recorder window check'
    $processes = @(Get-Process -Name 'Understudy Recorder' -ErrorAction SilentlyContinue)
    if ($processes.Count -eq 0) {
        Write-Output 'Recorder: no standalone Recorder process found in this session.'
        Write-Output 'Open Understudy Recorder from Start, then run the check again.'
        return
    }
    $session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    $processes = @($processes | Where-Object { $_.SessionId -eq $session })
    if ($processes.Count -eq 0) {
        Write-Output 'Recorder: no standalone Recorder process found in this session.'
        return
    }
    Write-Output 'Recorder: running in this Windows session.'
    $hashFile = Join-Path $PSScriptRoot 'recorder-asar.sha256'
    if (Test-Path -LiteralPath $hashFile -PathType Leaf) {
        try {
            $expected = (Get-Content -LiteralPath $hashFile -Raw).Trim()
            $exes = @($processes | ForEach-Object { $_.Path } | Where-Object { $_ } | Sort-Object -Unique)
            if ($expected -notmatch '^[a-fA-F0-9]{64}$' -or $exes.Count -ne 1) { throw 'No unique comparison' }
            $asar = Join-Path (Split-Path -LiteralPath $exes[0]) 'resources\app.asar'
            $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $asar).Hash
            if ($actual -eq $expected) { Write-Output 'Build: matches the Recorder window-fix package.' }
            else { Write-Output 'Build: differs from the supplied window-fix package.' }
        } catch { Write-Output 'Build: could not compare the running program with the supplied package.' }
    }
    if (-not ('RecorderWindowCheck' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class RecorderWindowCheck {
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct MonitorInfo { public int Size; public Rect Bounds, Work; public int Flags; }
    delegate bool EachWindow(IntPtr window, IntPtr data);
    delegate bool EachMonitor(IntPtr monitor, IntPtr dc, IntPtr rect, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(EachWindow callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, EachMonitor callback, IntPtr data);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] static extern bool GetWindowDisplayAffinity(IntPtr window, out uint flags);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
    [DllImport("dwmapi.dll", EntryPoint="DwmGetWindowAttribute")] static extern int DwmGetFrame(IntPtr window, int attribute, out Rect value, int size);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    public static string[] Read(int[] processes) {
        // Use the same monitor-pixel coordinates for window and work area on mixed-DPI systems.
        IntPtr previous = IntPtr.Zero;
        try { previous = SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
        try { return Inspect(processes); }
        finally { if (previous != IntPtr.Zero) SetThreadDpiAwarenessContext(previous); }
    }
    static string[] Inspect(int[] processes) {
        var ids = new HashSet<int>(processes);
        var output = new List<string>();
        var areas = new List<MonitorInfo>();
        bool monitors = EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr m, IntPtr dc, IntPtr r, IntPtr p) {
            var info = new MonitorInfo { Size = Marshal.SizeOf(typeof(MonitorInfo)) };
            if (GetMonitorInfo(m, ref info)) areas.Add(info);
            return true;
        }, IntPtr.Zero);
        if (monitors && areas.Count > 0) output.Add("Active displays: " + areas.Count + ".");
        int count = 0;
        bool enumerated = EnumWindows(delegate(IntPtr window, IntPtr ignored) {
            int process;
            GetWindowThreadProcessId(window, out process);
            if (!ids.Contains(process)) return true;
            var title = new StringBuilder(100);
            GetWindowText(window, title, title.Capacity);
            if (title.ToString() != "Understudy Recorder") return true;
            count++;
            int cloak;
            bool hasCloak = DwmGetWindowAttribute(window, 14, out cloak, sizeof(int)) == 0;
            Rect b;
            string state;
            if (IsIconic(window)) state = "minimised.";
            else if (!IsWindowVisible(window)) state = "hidden.";
            else if (hasCloak && cloak != 0) state = "hidden by Windows (cloaked), possibly on another virtual desktop.";
            else if (!monitors || areas.Count == 0 || (DwmGetFrame(window, 9, out b, Marshal.SizeOf(typeof(Rect))) != 0 && !GetWindowRect(window, out b))) state = "visible flag set, placement unknown.";
            else {
                uint dpi = 96;
                try { uint value = GetDpiForWindow(window); if (value != 0) dpi = value; } catch (EntryPointNotFoundException) { }
                int edge = (int)Math.Ceiling(8 * dpi / 96.0), titleHeight = (int)Math.Round(32 * dpi / 96.0);
                int best = 0;
                bool primary = false;
                foreach (MonitorInfo area in areas) {
                    Rect a = area.Work;
                    int overlap = Math.Min(b.Right, a.Right) - Math.Max(b.Left, a.Left);
                    // A maximised native window may have an invisible border above the work area.
                    if (overlap >= 100 && overlap > best && b.Top >= a.Top - edge && b.Top + titleHeight <= a.Bottom) {
                        best = overlap;
                        primary = (area.Flags & 1) != 0;
                    }
                }
                state = best > 0 ? "Windows reports a visible window with its title bar on " +
                                   (primary ? "the primary display." : "a secondary display.")
                                 : "the title bar is off-screen or too little of it is reachable.";
                if (!hasCloak) state += " Windows did not report the cloak state.";
            }
            output.Add("Controls: " + state);
            uint flags;
            if (!GetWindowDisplayAffinity(window, out flags)) output.Add("Screen capture protection: Windows did not report it.");
            else if (flags == 0x11) output.Add("Screen capture protection: excluded from capture.");
            else if (flags == 1) output.Add("Screen capture protection: monitor only.");
            else if (flags == 0) output.Add("Screen capture protection: none reported.");
            else output.Add("Screen capture protection: unrecognised setting.");
            return true;
        }, IntPtr.Zero);
        if (!enumerated) output.Add("Controls: Windows could not enumerate all windows on this desktop.");
        else if (count == 0) output.Add("Controls: no window titled Understudy Recorder on this desktop.");
        return output.ToArray();
    }
}
'@
    }
    [RecorderWindowCheck]::Read([int[]]$processes.Id)
} catch {
    Write-Output 'Check incomplete. Windows did not allow the Recorder window details to be read.'
    exit 1
}
