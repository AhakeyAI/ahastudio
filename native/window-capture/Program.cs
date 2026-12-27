using System.Text;
using System.Text.Json;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

namespace WindowCapture;

internal static class Program
{
    [MTAThread]
    public static int Main(string[] args)
    {
        if (args.Length != 1 || !uint.TryParse(args[0], out uint host) || host == 0) return 5;
        Console.OutputEncoding = new UTF8Encoding(false);
        if (WindowsApi.RoInitialize(1) < 0) return 1;
        try
        {
            if (!GraphicsCaptureSession.IsSupported()) return 1;
            var catalog = WindowsApi.Enumerate(host);
            Console.WriteLine("windows:" + JsonSerializer.Serialize(catalog.Seal()));
            var command = Console.ReadLine();
            if (command?.StartsWith("select:", StringComparison.Ordinal) != true) return 2;
            var token = command[7..];
            int status = 5;
            bool granted = catalog.Authorize(token, () => {
                Console.WriteLine("selected:" + token);
                if (Console.ReadLine() != "start") return false;
                return true;
            }, (item, title) => status = Stream(item, title));
            return granted ? status : 5;
        }
        catch (UnauthorizedAccessException) { return 3; }
        catch (Exception) { return 8; }
        finally { WindowsApi.RoUninitialize(); }
    }

    private static int Stream(GraphicsCaptureItem item, string title)
    {
        // A closure notification only stops the original object. It never triggers a lookup.
        using var closed = new CancellationTokenSource();
        void End(GraphicsCaptureItem _, object args)
        {
            try { closed.Cancel(); } catch (ObjectDisposedException) { }
        }
        item.Closed += End;
        try
        {
            var size = item.Size;
            if (item.DisplayName != title || closed.IsCancellationRequested) return 4;
            if (!WindowsApi.ValidSize(size)) return 7;
            using var device = WindowsApi.Device();
            using var pool = Direct3D11CaptureFramePool.CreateFreeThreaded(device,
                DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, size);
            using var session = pool.CreateCaptureSession(item);
            using var available = new AutoResetEvent(false);
            void Signal(Direct3D11CaptureFramePool _, object args)
            {
                try { available.Set(); } catch (ObjectDisposedException) { }
            }
            pool.FrameArrived += Signal;
            try
            {
                session.IsCursorCaptureEnabled = false;
                if (closed.IsCancellationRequested) return 4;
                session.StartCapture();
                var first = true;
                while (!closed.IsCancellationRequested)
                {
                    if (item.DisplayName != title || item.Size.Width != size.Width || item.Size.Height != size.Height) return 4;
                    var signaled = WaitHandle.WaitAny([closed.Token.WaitHandle, available], 600);
                    if (signaled == 0) return 4;
                    if (signaled == WaitHandle.WaitTimeout)
                    {
                        if (!first) Console.WriteLine("idle");
                        continue;
                    }
                    using var frame = pool.TryGetNextFrame();
                    if (frame == null) continue;
                    // Never copy undefined padding from a resized surface.
                    if (frame.ContentSize.Width != size.Width || frame.ContentSize.Height != size.Height)
                        return 7;
                    if (closed.IsCancellationRequested || item.DisplayName != title) return 4;
                    var png = Encode(frame).GetAwaiter().GetResult();
                    if (closed.IsCancellationRequested || item.DisplayName != title) return 4;
                    if (png.Length == 0 || png.Length > 8500000) return 9;
                    Console.WriteLine(Convert.ToBase64String(png));
                    first = false;
                    // Keep monitoring the original capture item while the UI holds a frame.
                    // An outstanding pipe read is on a background thread and cannot delay exit.
                    while (true)
                    {
                        var request = Task.Run(() => Console.ReadLine());
                        do
                        {
                            if (closed.IsCancellationRequested || item.DisplayName != title) return 4;
                            if (item.Size.Width != size.Width || item.Size.Height != size.Height) return 7;
                        } while (!request.Wait(200));
                        if (request.Result == "next") break;
                        if (request.Result != "check") return 0;
                        if (closed.IsCancellationRequested || item.DisplayName != title) return 4;
                        if (item.Size.Width != size.Width || item.Size.Height != size.Height) return 7;
                        Console.WriteLine("valid");
                    }
                    Thread.Sleep(160);
                }
                return 4;
            }
            finally { pool.FrameArrived -= Signal; }
        }
        finally { item.Closed -= End; }
    }

    private static async Task<byte[]> Encode(Direct3D11CaptureFrame frame)
    {
        using var bitmap = await SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface, BitmapAlphaMode.Ignore);
        if (bitmap.PixelWidth != frame.ContentSize.Width || bitmap.PixelHeight != frame.ContentSize.Height)
            return [];
        using var stream = new InMemoryRandomAccessStream();
        var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, stream);
        encoder.SetSoftwareBitmap(bitmap);
        var scale = Math.Min(1d, Math.Min(1600d / bitmap.PixelWidth, 1200d / bitmap.PixelHeight));
        encoder.BitmapTransform.ScaledWidth = Math.Max(1u, (uint)(bitmap.PixelWidth * scale));
        encoder.BitmapTransform.ScaledHeight = Math.Max(1u, (uint)(bitmap.PixelHeight * scale));
        await encoder.FlushAsync();
        if (stream.Size == 0 || stream.Size > 8500000) return [];
        using var reader = new DataReader(stream.GetInputStreamAt(0));
        var bytes = new byte[checked((int)stream.Size)];
        if (await reader.LoadAsync((uint)bytes.Length) != bytes.Length) return [];
        reader.ReadBytes(bytes);
        return bytes;
    }
}
