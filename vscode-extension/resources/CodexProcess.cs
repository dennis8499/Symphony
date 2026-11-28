using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class SymphonyCodexProcess
{
    private sealed class KernelHandle : SafeHandleZeroOrMinusOneIsInvalid
    {
        public KernelHandle() : base(true) { }
        public KernelHandle(IntPtr value) : this() { SetHandle(value); }
        protected override bool ReleaseHandle() { return CloseHandle(handle) != 0; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimitInformation
    {
        public long ProcessTime, JobTime;
        public uint LimitFlags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimitInformation
    {
        public BasicLimitInformation Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public ushort ShowWindow, Reserved2Count;
        public IntPtr Reserved2, Stdin, Stdout, Stderr;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        public StartupInfo Startup;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern KernelHandle OpenProcess(uint access, int inherit, uint processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern KernelHandle CreateJobObjectW(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int SetInformationJobObject(KernelHandle job, int kind, ref ExtendedLimitInformation limits, uint size);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int kind);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess,
        out KernelHandle target, uint access, int inherit, uint options);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref UIntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int UpdateProcThreadAttribute(IntPtr list, uint flags, UIntPtr key, IntPtr value,
        UIntPtr size, IntPtr previous, IntPtr returnSize);

    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern int CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes,
        IntPtr threadAttributes, int inherit, uint flags, IntPtr environment, string directory,
        ref StartupInfoEx startupInfo, out ProcessInformation processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(KernelHandle handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForMultipleObjects(uint count, [In] IntPtr[] handles, int waitAll, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int GetExitCodeProcess(KernelHandle process, out uint code);

    private static Win32Exception Error() { return new Win32Exception(Marshal.GetLastWin32Error()); }

    private static KernelHandle DuplicatePipe(int kind)
    {
        IntPtr process = GetCurrentProcess();
        KernelHandle copy;
        if (DuplicateHandle(process, GetStdHandle(kind), process, out copy, 0, 1, 2) == 0) throw Error();
        return copy;
    }

    private static void SetAttribute(IntPtr list, uint key, IntPtr data, int count)
    {
        if (UpdateProcThreadAttribute(list, 0, new UIntPtr(key), data, new UIntPtr((uint)(IntPtr.Size * count)),
            IntPtr.Zero, IntPtr.Zero) == 0) throw Error();
    }

    private static void AppendArgument(StringBuilder commandLine, string argument)
    {
        commandLine.Append('"');
        int slashes = 0;
        foreach (char character in argument)
        {
            if (character == '\\') { slashes++; continue; }
            // The Windows argv parser treats backslashes specially only before quotes.
            commandLine.Append('\\', character == '"' ? slashes * 2 + 1 : slashes);
            commandLine.Append(character);
            slashes = 0;
        }
        commandLine.Append('\\', slashes * 2);
        commandLine.Append('"');
    }

    private static KernelHandle Start(string executable, string[] arguments, KernelHandle job)
    {
        const uint handleList = 0x00020002, jobList = 0x0002000D;
        const uint extendedStartupInfo = 0x00080000, createNoWindow = 0x08000000;
        using (var input = DuplicatePipe(-10))
        using (var output = DuplicatePipe(-11))
        using (var error = DuplicatePipe(-12))
        {
            UIntPtr size = UIntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
            if (size == UIntPtr.Zero) throw Error();
            IntPtr list = Marshal.AllocHGlobal(new IntPtr(checked((long)size.ToUInt64())));
            IntPtr handles = IntPtr.Zero, jobs = IntPtr.Zero;
            bool initialized = false;
            try
            {
                if (InitializeProcThreadAttributeList(list, 2, 0, ref size) == 0) throw Error();
                initialized = true;
                handles = Marshal.AllocHGlobal(IntPtr.Size * 3);
                jobs = Marshal.AllocHGlobal(IntPtr.Size);
                Marshal.WriteIntPtr(handles, 0, input.DangerousGetHandle());
                Marshal.WriteIntPtr(handles, IntPtr.Size, output.DangerousGetHandle());
                Marshal.WriteIntPtr(handles, IntPtr.Size * 2, error.DangerousGetHandle());
                Marshal.WriteIntPtr(jobs, job.DangerousGetHandle());
                SetAttribute(list, handleList, handles, 3);
                SetAttribute(list, jobList, jobs, 1);

                var info = new StartupInfoEx
                {
                    Startup = new StartupInfo
                    {
                        Size = (uint)Marshal.SizeOf(typeof(StartupInfoEx)), Flags = 0x00000100,
                        Stdin = input.DangerousGetHandle(), Stdout = output.DangerousGetHandle(),
                        Stderr = error.DangerousGetHandle()
                    },
                    Attributes = list
                };
                var commandLine = new StringBuilder();
                AppendArgument(commandLine, executable);
                foreach (string argument in arguments)
                {
                    commandLine.Append(' ');
                    AppendArgument(commandLine, argument);
                }
                ProcessInformation child;
                if (CreateProcessW(executable, commandLine, IntPtr.Zero, IntPtr.Zero, 1, extendedStartupInfo | createNoWindow,
                    IntPtr.Zero, null, ref info, out child) == 0) throw Error();
                using (var thread = new KernelHandle(child.Thread))
                    return new KernelHandle(child.Process);
            }
            finally
            {
                // The attribute list retains pointers to both value buffers until deletion.
                if (initialized) DeleteProcThreadAttributeList(list);
                Marshal.FreeHGlobal(jobs);
                Marshal.FreeHGlobal(handles);
                Marshal.FreeHGlobal(list);
            }
        }
    }

    public static int Run(string executable, string[] arguments, uint ownerId)
    {
        const uint synchronize = 0x00100000, infinite = 0xFFFFFFFF, waitTimeout = 0x00000102;
        using (var owner = OpenProcess(synchronize, 0, ownerId))
        using (var job = CreateJobObjectW(IntPtr.Zero, null))
        {
            if (owner.IsInvalid) return 1;
            if (job.IsInvalid) throw Error();
            if (WaitForSingleObject(owner, 0) != waitTimeout) return 1;
            var limits = new ExtendedLimitInformation();
            limits.Basic.LimitFlags = 0x00002000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimitInformation))) == 0)
                throw Error();

            // No process can execute before it belongs to the job. The job handle stays with this supervisor.
            using (var child = Start(executable, arguments, job))
            {
                uint result = WaitForMultipleObjects(2,
                    new[] { owner.DangerousGetHandle(), child.DangerousGetHandle() }, 0, infinite);
                if (result == 0) return 1;
                if (result != 1) throw Error();
                uint code;
                if (GetExitCodeProcess(child, out code) == 0) throw Error();
                return unchecked((int)code);
            }
        }
    }
}
