# launch-tgws-hidden.ps1
# Creates a hidden desktop and runs TgWsProxy.exe on it, so pystray cannot
# add a tray icon to the user's visible desktop. Outputs "OK:<pid>" on success.
param(
    [Parameter(Mandatory=$true)][string]$ExePath,
    [string]$WorkDir = ""
)

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class HiddenDesktop {

    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    public struct STARTUPINFOW {
        public uint cb;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpReserved;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpDesktop;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpTitle;
        public uint dwX;
        public uint dwY;
        public uint dwXSize;
        public uint dwYSize;
        public uint dwXCountChars;
        public uint dwYCountChars;
        public uint dwFillAttribute;
        public uint dwFlags;
        public ushort wShowWindow;
        public ushort cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    public static extern IntPtr CreateDesktopW(
        string lpName,
        IntPtr lpDefaultAttributes,
        IntPtr hDevMode,
        IntPtr hInstance,
        uint dwFlags
    );

    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    public static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOW lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation
    );
}
'@

$desktopName = "YumeHazeTgWsDesktop"

# Create the hidden desktop (or reuse if it already exists)
$desktop = [HiddenDesktop]::CreateDesktopW($desktopName, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 0)
if ($desktop -eq [IntPtr]::Zero) {
    # Desktop may already exist from a previous run — try with CREATE_ALLOW_ERRORS
    $desktop = [HiddenDesktop]::CreateDesktopW($desktopName, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 0x00000100)
    if ($desktop -eq [IntPtr]::Zero) {
        Write-Error "Failed to create or open hidden desktop: $([System.Runtime.InteropServices.Marshal]::GetLastWin32Error())"
        exit 1
    }
}

$si = New-Object HiddenDesktop+STARTUPINFOW
$si.cb = [System.Runtime.InteropServices.Marshal]::SizeOf($si)
$si.lpReserved = $null
$si.lpDesktop = $desktopName
$si.lpTitle = $null
$si.dwFlags = 0
$si.wShowWindow = 0

$pi = New-Object HiddenDesktop+PROCESS_INFORMATION

$cmdLine = '"' + $ExePath + '"'
if (-not $WorkDir) { $WorkDir = Split-Path -Parent $ExePath }

$result = [HiddenDesktop]::CreateProcessW($null, $cmdLine, [IntPtr]::Zero, [IntPtr]::Zero, $false, 0, $null, $WorkDir, [ref]$si, [ref]$pi)

if ($result) {
    # Close handles — process runs independently
    [System.Runtime.InteropServices.Marshal]::CloseHGlobal($pi.hProcess)
    [System.Runtime.InteropServices.Marshal]::CloseHGlobal($pi.hThread)
    Write-Output "OK:$($pi.dwProcessId)"
    exit 0
} else {
    Write-Error "Failed to create process on hidden desktop: $([System.Runtime.InteropServices.Marshal]::GetLastWin32Error())"
    exit 1
}
