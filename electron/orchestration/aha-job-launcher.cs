using System;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

// Standalone Win32 Job Object launcher for Windows child processes.
// Keeps the child and all its descendants inside a kill-on-close job object,
// monitors the owning Electron/Node PID, inherits stdio pipes, and forwards the
// child exit code. Strictly C# 5 compatible so built-in .NET Framework 4.x
// csc.exe compiles it with zero extra toolchain dependencies.
public static class AhaJobLauncher {
  private const uint SYNCHRONIZE = 0x00100000;
  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  private const int JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
  private const int PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x0002000D;
  private const uint STARTF_USESTDHANDLES = 0x00000100;
  private const uint CREATE_NO_WINDOW = 0x08000000;
  private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  private const uint DUPLICATE_SAME_ACCESS = 0x00000002;
  private const uint INFINITE = 0xFFFFFFFF;
  private const uint FORMAT_MESSAGE_IGNORE_INSERTS = 0x00000200;
  private const uint FORMAT_MESSAGE_FROM_SYSTEM = 0x00001000;
  private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

  [StructLayout(LayoutKind.Sequential)]
  private struct BasicLimits {
    public long PerProcessTime, PerJobTime;
    public uint Flags;
    public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JobLimits {
    public BasicLimits Basic;
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct StartupInfo {
    public int Size;
    public IntPtr Reserved, Desktop, Title;
    public uint X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
    public ushort ShowWindow, ReservedSize;
    public IntPtr Reserved2, Input, Output, Error;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct StartupInfoEx {
    public StartupInfo Start;
    public IntPtr Attributes;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct ProcessInfo {
    public IntPtr Process, Thread;
    public uint ProcessId, ThreadId;
  }

  [DllImport("kernel32", SetLastError = true)]
  private static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);

  [DllImport("kernel32", SetLastError = true)]
  private static extern bool SetInformationJobObject(IntPtr job, int type, ref JobLimits limits, uint size);

  [DllImport("kernel32", SetLastError = true)]
  private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);

  [DllImport("kernel32", SetLastError = true)]
  private static extern bool UpdateProcThreadAttribute(
    IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr previousSize);

  [DllImport("kernel32")]
  private static extern void DeleteProcThreadAttributeList(IntPtr list);

  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool CreateProcess(
    string file, StringBuilder args, IntPtr processAttributes, IntPtr threadAttributes,
    bool inheritHandles, uint flags, IntPtr env, string cwd, ref StartupInfoEx startup, out ProcessInfo process);

  [DllImport("kernel32")]
  private static extern IntPtr GetStdHandle(int handle);

  [DllImport("kernel32")]
  private static extern IntPtr GetCurrentProcess();

  [DllImport("kernel32", SetLastError = true)]
  private static extern bool DuplicateHandle(
    IntPtr source, IntPtr handle, IntPtr target, out IntPtr duplicate, uint access, bool inherit, uint flags);

  [DllImport("kernel32", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint access, bool inherit, uint id);

  [DllImport("kernel32", SetLastError = true)]
  private static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds);

  [DllImport("kernel32", SetLastError = true)]
  private static extern bool GetExitCodeProcess(IntPtr process, out uint code);

  [DllImport("kernel32")]
  private static extern bool CloseHandle(IntPtr handle);

  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern uint FormatMessage(
    uint flags, IntPtr source, uint messageId, uint languageId,
    StringBuilder buffer, uint size, IntPtr arguments);

  private static string FormatWin32Message(int errorCode) {
    StringBuilder buffer = new StringBuilder(512);
    uint length = FormatMessage(
      FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
      IntPtr.Zero,
      unchecked((uint) errorCode),
      0,
      buffer,
      (uint) buffer.Capacity,
      IntPtr.Zero);
    if (length > 0) {
      return buffer.ToString().Trim();
    }
    return "Win32 error " + errorCode.ToString(CultureInfo.InvariantCulture);
  }

  private static void Check(bool success) {
    if (!success) {
      throw new InvalidOperationException(FormatWin32Message(Marshal.GetLastWin32Error()));
    }
  }

  private static IntPtr Inherit(int handle) {
    IntPtr raw = GetStdHandle(handle);
    // INVALID_HANDLE_VALUE (-1) equals the GetCurrentProcess() pseudo-handle; never duplicate it.
    if (raw == IntPtr.Zero || raw == INVALID_HANDLE_VALUE) {
      return IntPtr.Zero;
    }
    IntPtr result;
    IntPtr self = GetCurrentProcess();
    Check(DuplicateHandle(self, raw, self, out result, 0, true, DUPLICATE_SAME_ACCESS));
    return result;
  }

  private static void WriteErrorLine(string message) {
    try {
      using (Stream stderr = Console.OpenStandardError()) {
        byte[] bytes = new UTF8Encoding(false).GetBytes(message + Environment.NewLine);
        stderr.Write(bytes, 0, bytes.Length);
        stderr.Flush();
      }
    } catch {
      Console.Error.WriteLine(message);
    }
  }

  private static int Run(string file, string commandLine, uint ownerId) {
    IntPtr job = IntPtr.Zero;
    IntPtr owner = IntPtr.Zero;
    IntPtr jobSlot = IntPtr.Zero;
    IntPtr list = IntPtr.Zero;
    IntPtr input = IntPtr.Zero;
    IntPtr output = IntPtr.Zero;
    IntPtr error = IntPtr.Zero;
    bool initialized = false;
    ProcessInfo process = new ProcessInfo();
    try {
      owner = OpenProcess(SYNCHRONIZE, false, ownerId);
      Check(owner != IntPtr.Zero);

      job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
      Check(job != IntPtr.Zero);

      JobLimits limits = new JobLimits();
      limits.Basic.Flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      Check(SetInformationJobObject(
        job,
        JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
        ref limits,
        (uint) Marshal.SizeOf(typeof(JobLimits))));

      IntPtr size = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      Check(size != IntPtr.Zero);

      list = Marshal.AllocHGlobal(size);
      Check(InitializeProcThreadAttributeList(list, 1, 0, ref size));
      initialized = true;

      jobSlot = Marshal.AllocHGlobal(IntPtr.Size);
      Marshal.WriteIntPtr(jobSlot, job);
      // PROC_THREAD_ATTRIBUTE_JOB_LIST assigns the child before it executes.
      Check(UpdateProcThreadAttribute(
        list,
        0,
        new IntPtr(PROC_THREAD_ATTRIBUTE_JOB_LIST),
        jobSlot,
        new IntPtr(IntPtr.Size),
        IntPtr.Zero,
        IntPtr.Zero));

      input = Inherit(-10);
      output = Inherit(-11);
      error = Inherit(-12);

      bool hasStdHandles = input != IntPtr.Zero || output != IntPtr.Zero || error != IntPtr.Zero;
      StartupInfoEx startup = new StartupInfoEx();
      startup.Start.Size = Marshal.SizeOf(typeof(StartupInfoEx));
      if (hasStdHandles) {
        startup.Start.Flags = STARTF_USESTDHANDLES;
        startup.Start.Input = input;
        startup.Start.Output = output;
        startup.Start.Error = error;
      }
      startup.Attributes = list;

      Check(CreateProcess(
        file,
        new StringBuilder(commandLine),
        IntPtr.Zero,
        IntPtr.Zero,
        hasStdHandles,
        CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
        IntPtr.Zero,
        null,
        ref startup,
        out process));

      uint completed = WaitForMultipleObjects(2, new IntPtr[] { process.Process, owner }, false, INFINITE);
      if (completed == 1) {
        return 1;
      }
      Check(completed == 0);

      uint code;
      Check(GetExitCodeProcess(process.Process, out code));
      return unchecked((int) code);
    } finally {
      if (job != IntPtr.Zero) CloseHandle(job);
      IntPtr[] handles = new IntPtr[] { process.Thread, process.Process, input, output, error, owner };
      for (int i = 0; i < handles.Length; i++) {
        if (handles[i] != IntPtr.Zero) CloseHandle(handles[i]);
      }
      if (initialized) DeleteProcThreadAttributeList(list);
      if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
      if (jobSlot != IntPtr.Zero) Marshal.FreeHGlobal(jobSlot);
    }
  }

  public static int Main() {
    try {
      string file = Environment.GetEnvironmentVariable("AHA_PILOT_JOB_FILE");
      string commandLine = Environment.GetEnvironmentVariable("AHA_PILOT_JOB_ARGS");
      string ownerRaw = Environment.GetEnvironmentVariable("AHA_PILOT_JOB_OWNER");

      // Clear launcher plumbing variables before CreateProcess so they never leak to children.
      Environment.SetEnvironmentVariable("AHA_PILOT_JOB_FILE", null);
      Environment.SetEnvironmentVariable("AHA_PILOT_JOB_ARGS", null);
      Environment.SetEnvironmentVariable("AHA_PILOT_JOB_OWNER", null);

      if (string.IsNullOrEmpty(file)) {
        throw new ArgumentException("Missing AHA_PILOT_JOB_FILE");
      }
      if (string.IsNullOrEmpty(ownerRaw)) {
        throw new ArgumentException("Missing AHA_PILOT_JOB_OWNER");
      }

      uint ownerId = uint.Parse(ownerRaw, CultureInfo.InvariantCulture);
      return Run(file, commandLine ?? string.Empty, ownerId);
    } catch (Exception ex) {
      WriteErrorLine(ex.GetBaseException().Message);
      return 1;
    }
  }
}
