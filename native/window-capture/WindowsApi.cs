using System.Runtime.InteropServices;
using System.Text;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX.Direct3D11;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace WindowCapture;

internal static class WindowsApi
{
    private delegate bool EnumProc(nint hwnd, nint data);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc visit, nint data);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(nint hwnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(nint hwnd);
    [DllImport("user32.dll")] private static extern nint GetDesktopWindow();
    [DllImport("user32.dll")] private static extern nint GetShellWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(nint hwnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(nint hwnd, StringBuilder name, int size);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(nint hwnd, uint property, out uint value, uint size);
    [DllImport("combase.dll")] internal static extern int RoInitialize(uint apartment);
    [DllImport("combase.dll")] internal static extern void RoUninitialize();
    [DllImport("combase.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern int WindowsCreateString(string value, int length, out nint result);
    [DllImport("combase.dll")] private static extern int WindowsDeleteString(nint value);
    [DllImport("combase.dll")] private static extern int RoGetActivationFactory(nint name, in Guid iid, out nint factory);
    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(nint adapter, int driver, nint software, uint flags,
        nint levels, uint levelCount, uint sdk, out nint device, out uint level, out nint context);
    [DllImport("d3d11.dll")]
    private static extern int CreateDirect3D11DeviceFromDXGIDevice(nint dxgi, out nint device);

    // IGraphicsCaptureItemInterop inherits IUnknown. Its first method accepts a window only.
    private static unsafe GraphicsCaptureItem CreateForWindow(nint factory, nint hwnd)
    {
        var iid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
        nint item = 0;
        var method = (delegate* unmanaged[Stdcall]<nint,nint,Guid*,nint*,int>)(*(nint**)factory)[3];
        Marshal.ThrowExceptionForHR(method(factory, hwnd, &iid, &item));
        if (item == 0) throw new InvalidOperationException();
        try { return WinRT.MarshalInspectable<GraphicsCaptureItem>.FromAbi(item); }
        finally { Marshal.Release(item); }
    }

    internal static WindowCatalog<GraphicsCaptureItem> Enumerate(uint host)
    {
        const string type = "Windows.Graphics.Capture.GraphicsCaptureItem";
        var iid = new Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356");
        Marshal.ThrowExceptionForHR(WindowsCreateString(type, type.Length, out var name));
        nint factory;
        try { Marshal.ThrowExceptionForHR(RoGetActivationFactory(name, in iid, out factory)); }
        finally { WindowsDeleteString(name); }
        var result = new WindowCatalog<GraphicsCaptureItem>();
        var count = 0;
        try
        {
            // All Win32 checks are eligibility filters before binding. HWND and PID are
            // discarded before the options reach the person authorizing the capture.
            var complete = EnumWindows((hwnd, _) =>
            {
                try
                {
                    if (hwnd == 0 || hwnd == GetDesktopWindow() || hwnd == GetShellWindow() ||
                        !IsWindowVisible(hwnd) || IsIconic(hwnd) ||
                        GetWindowThreadProcessId(hwnd, out uint pid) == 0 || pid == 0 ||
                        pid == host || pid == Environment.ProcessId ||
                        DwmGetWindowAttribute(hwnd, 14, out var cloaked, 4) != 0 || cloaked != 0)
                        return true;
                    var cls = new StringBuilder(256);
                    if (GetClassName(hwnd, cls, cls.Capacity) == 0 ||
                        cls.ToString() is "Progman" or "WorkerW" or "Shell_TrayWnd" or "Shell_SecondaryTrayWnd")
                        return true;
                    var item = CreateForWindow(factory, hwnd);
                    var title = item.DisplayName;
                    if (!string.IsNullOrWhiteSpace(title) && !System.Text.RegularExpressions.Regex.IsMatch(title, @"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]") && title.Length <= 200 && ValidSize(item.Size))
                    {
                        result.Bind(item, title);
                        count++;
                    }
                }
                catch (Exception) { /* Inaccessible or vanished candidates cannot be offered. */ }
                return count < 128;
            }, 0);
            if (!complete && count < 128) throw new InvalidOperationException();
            return result;
        }
        finally { Marshal.Release(factory); }
    }

    internal static bool ValidSize(Windows.Graphics.SizeInt32 size) =>
        size.Width is > 0 and <= 8192 && size.Height is > 0 and <= 8192 && (long)size.Width * size.Height <= 16777216;

    internal static IDirect3DDevice Device()
    {
        var dxgiIid = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
        nint device = 0, context = 0, dxgi = 0, projected = 0;
        try
        {
            // D3D_DRIVER_TYPE_HARDWARE, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION.
            Marshal.ThrowExceptionForHR(D3D11CreateDevice(0, 1, 0, 32, 0, 0, 7, out device, out _, out context));
            Marshal.ThrowExceptionForHR(Marshal.QueryInterface(device, in dxgiIid, out dxgi));
            Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out projected));
            return WinRT.MarshalInterface<IDirect3DDevice>.FromAbi(projected);
        }
        finally
        {
            foreach (var ptr in new[] { projected, dxgi, context, device }) if (ptr != 0) Marshal.Release(ptr);
        }
    }
}
