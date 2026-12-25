using System;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: AssemblyTitle("NearRemote")]
[assembly: AssemblyDescription("NearRemote portable Windows launcher")]
[assembly: AssemblyProduct("NearRemote")]
[assembly: AssemblyVersion("@@ASSEMBLY_VERSION@@")]
[assembly: AssemblyFileVersion("@@ASSEMBLY_VERSION@@")]

internal static class NearRemoteLauncher
{
    private const string PayloadHash = "@@PAYLOAD_SHA256@@";
    private const string AppVersion = "@@APP_VERSION@@";
    private const string NodeVersion = "@@NODE_VERSION@@";
    private static bool noDialog;

    [STAThread]
    private static int Main(string[] args)
    {
        // A WinExe can have redirected handles without an attached console.
        // SetOutputCP may fail there, so set the writers' encoding explicitly.
        try
        {
            StreamWriter output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
            output.AutoFlush = true;
            Console.SetOut(output);
            StreamWriter errors = new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false));
            errors.AutoFlush = true;
            Console.SetError(errors);
        }
        catch (IOException) { }
        noDialog = Array.Exists(args, delegate(string arg) { return arg == "--no-dialog"; });
        try
        {
            bool stop = false, browser = true, tray = true, extractOnly = false, repairNetwork = false, checkNetwork = false;
            foreach (string arg in args)
            {
                switch (arg)
                {
                    case "--stop": stop = true; break;
                    case "--no-browser": browser = false; break;
                    case "--no-tray": tray = false; break;
                    case "--no-dialog": break;
                    case "--extract-only": extractOnly = true; break;
                    case "--repair-network": repairNetwork = true; break;
                    case "--check-network": checkNetwork = true; break;
                    case "--version":
                        Console.WriteLine("NearRemote " + AppVersion + " (Windows x64; Node.js " + NodeVersion + ")");
                        return 0;
                    case "--help":
                        string help = "NearRemote " + AppVersion + "\r\n\r\n"
                            + "Double-click to start and open the local management page.\r\n"
                            + "Right-click the NearRemote notification-area icon to quit.\r\n"
                            + "--stop          Stop this user's verified NearRemote instance.\r\n"
                            + "--no-browser    Start without opening a browser.\r\n"
                            + "--no-tray       Start without a notification-area icon.\r\n"
                            + "--no-dialog     Write errors to stderr instead of a dialog.\r\n"
                            + "--extract-only  Prepare the bundled runtime without starting.\r\n"
                            + "--repair-network Allow this service's TCP port from the local subnet.\r\n"
                            + "--check-network  Read the firewall configuration without changing it.\r\n"
                            + "--version       Print the bundled application/runtime version.\r\n\r\n"
                            + "REMOTE_PORT and REMOTE_DATA_DIR override the port and authorization directory.";
                        Console.WriteLine(help);
                        if (!noDialog) MessageBox.Show(help, "NearRemote", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        return 0;
                    default: throw new ArgumentException("Unknown argument: " + arg + " (use --help).");
                }
            }
            int operations = (stop ? 1 : 0) + (extractOnly ? 1 : 0) + (repairNetwork ? 1 : 0) + (checkNetwork ? 1 : 0);
            if (operations > 1) throw new ArgumentException("Select only one of --stop, --extract-only, --repair-network or --check-network.");
            if (stop) return StopFromEmbeddedScripts();
            string runtime = PrepareRuntime();
            if (extractOnly) { Console.WriteLine(runtime); return 0; }
            if (repairNetwork || checkNetwork) return RunNetworkRepair(runtime, checkNetwork);
            bool offerNetworkRepair = browser && !noDialog;
            string extra = " -NodePath " + Quote(Path.Combine(runtime, "runtime", "node.exe"))
                + (browser ? " -OpenBrowser" : "");
            if (!tray)
            {
                RunPowerShell(runtime, "start-background.ps1", extra);
                if (offerNetworkRepair) OfferNetworkRepair(runtime);
                return 0;
            }
            string processIdFile = Path.GetTempFileName();
            int serviceId;
            try
            {
                RunPowerShell(runtime, "start-background.ps1", extra + " -ProcessIdFile " + Quote(processIdFile));
                serviceId = Int32.Parse(File.ReadAllText(processIdFile), CultureInfo.InvariantCulture);
            }
            finally { File.Delete(processIdFile); }
            RunTray(serviceId, runtime, offerNetworkRepair);
            return 0;
        }
        catch (Exception error)
        {
            ReportFailure(error);
            return 1;
        }
    }

    private static void RunTray(int serviceId, string runtime, bool offerNetworkRepair)
    {
        Process service;
        try { service = Process.GetProcessById(serviceId); }
        catch (ArgumentException) { return; }
        using (service)
        using (Mutex owner = new Mutex(false, "Local\\NearRemoteTray-" + serviceId.ToString(CultureInfo.InvariantCulture)))
        {
            bool owns;
            try { owns = owner.WaitOne(0); }
            catch (AbandonedMutexException) { owns = true; }
            if (!owns) return;
            try
            {
                if (offerNetworkRepair) OfferNetworkRepair(runtime);
                if (service.HasExited) return;
                Application.EnableVisualStyles();
                using (ApplicationContext context = new ApplicationContext())
                using (Icon icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
                using (ContextMenuStrip menu = new ContextMenuStrip())
                using (NotifyIcon tray = new NotifyIcon())
                using (System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer())
                {
                    ToolStripItem quit = menu.Items.Add("退出 NearRemote");
                    quit.Click += async delegate
                    {
                        quit.Enabled = false;
                        try
                        {
                            await Task.Run(new Action(delegate { StopFromEmbeddedScripts(); }));
                            context.ExitThread();
                        }
                        catch (Exception error)
                        {
                            ReportFailure(error);
                            quit.Enabled = true;
                        }
                    };
                    tray.Icon = icon;
                    tray.Text = "NearRemote";
                    tray.ContextMenuStrip = menu;
                    tray.Visible = true;
                    timer.Interval = 1000;
                    timer.Tick += delegate { if (quit.Enabled && service.HasExited) context.ExitThread(); };
                    timer.Start();
                    Application.Run(context);
                }
            }
            finally { owner.ReleaseMutex(); }
        }
    }

    private static void ReportFailure(Exception error)
    {
        string log = WriteFailure(error.ToString());
        string message = "NearRemote 未能完成操作。\r\n\r\n" + error.Message + "\r\n\r\n日志：" + log;
        Console.Error.WriteLine(message);
        if (!noDialog) MessageBox.Show(message, "NearRemote", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }

    private static int RunNetworkRepair(string runtime, bool checkOnly)
    {
        bool elevated;
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            elevated = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
        if (!checkOnly && !elevated)
        {
            // Elevate only the explicit firewall repair; keep the desktop service in its normal user context.
            string portText = Environment.GetEnvironmentVariable("REMOTE_PORT");
            int port = 3211;
            if (!String.IsNullOrWhiteSpace(portText) && (!Int32.TryParse(portText, out port) || port < 1 || port > 65535))
                throw new ArgumentException("REMOTE_PORT must be an integer from 1 to 65535.");
            string data = Environment.GetEnvironmentVariable("REMOTE_DATA_DIR");
            if (String.IsNullOrWhiteSpace(data)) data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "NearRemote");
            data = Path.GetFullPath(data);
            string shell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
            string arguments = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "
                + Quote(Path.Combine(runtime, "scripts", "repair-network.ps1"))
                + " -NodePath " + Quote(Path.Combine(runtime, "runtime", "node.exe"))
                + " -Port " + port.ToString(CultureInfo.InvariantCulture) + " -DataDirectory " + Quote(data);
            ProcessStartInfo info = new ProcessStartInfo(shell, arguments);
            info.UseShellExecute = true;
            info.Verb = "runas";
            info.WindowStyle = ProcessWindowStyle.Hidden;
            info.WorkingDirectory = runtime;
            using (Process process = Process.Start(info))
            {
                process.WaitForExit();
                if (process.ExitCode != 0) throw new IOException("The firewall repair did not complete. Check exe-launcher.log in the authorization directory.");
            }
            return 0;
        }
        string output = RunPowerShell(runtime, "repair-network.ps1", " -NodePath " + Quote(Path.Combine(runtime, "runtime", "node.exe")) + (checkOnly ? " -CheckOnly" : ""));
        if (!String.IsNullOrWhiteSpace(output)) Console.WriteLine(output.Trim());
        return 0;
    }

    private static void OfferNetworkRepair(string runtime)
    {
        try
        {
            string status = RunPowerShell(runtime, "repair-network.ps1", " -NodePath " + Quote(Path.Combine(runtime, "runtime", "node.exe")) + " -CheckOnly");
            if (!Regex.IsMatch(status, "\"needsRepair\"\\s*:\\s*true", RegexOptions.IgnoreCase)) return;
            DialogResult choice = MessageBox.Show(
                "Windows \u9632\u706b\u5899\u5c1a\u672a\u5141\u8bb8 NearRemote \u7684\u5c40\u57df\u7f51\u8fde\u63a5\uff0c\u624b\u673a\u53ef\u80fd\u65e0\u6cd5\u6253\u5f00\u7f51\u9875\u3002\r\n\r\n"
                + "\u662f\u5426\u4fee\u590d\u672c\u5730\u7f51\u7edc\u8bbf\u95ee\uff1f\u4ec5\u653e\u884c NearRemote \u7a0b\u5e8f\u7684 TCP \u7aef\u53e3\uff0c\u8fde\u63a5\u8303\u56f4\u9650\u4e8e\u672c\u5730\u5b50\u7f51\u3002\u9700\u8981\u65f6 Windows \u4f1a\u8bf7\u6c42\u7ba1\u7406\u5458\u786e\u8ba4\u3002",
                "NearRemote", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (choice == DialogResult.Yes) RunNetworkRepair(runtime, false);
        }
        catch (Exception error)
        {
            string log = WriteFailure(error.ToString());
            MessageBox.Show("\u670d\u52a1\u5df2\u542f\u52a8\uff0c\u4f46\u7f51\u7edc\u68c0\u67e5\u6216\u4fee\u590d\u672a\u5b8c\u6210\u3002\r\n\r\n" + error.Message + "\r\n\r\n" + log,
                "NearRemote", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
    }

    private static int StopFromEmbeddedScripts()
    {
        // Stopping must still work when the running instance's cache is damaged or moved.
        string temporaryRoot = Path.GetFullPath(Path.GetTempPath());
        RejectReparsePoints(temporaryRoot);
        string temporary = Path.Combine(temporaryRoot, "NearRemote-stop-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temporary);
        try
        {
            using (Stream payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("NearRemote.Payload.zip"))
            {
                if (payload == null || Hash(payload) != PayloadHash) throw new InvalidDataException("The embedded NearRemote payload is damaged. Please copy the EXE again.");
                payload.Position = 0;
                using (ZipArchive archive = new ZipArchive(payload, ZipArchiveMode.Read))
                using (Stream manifest = Assembly.GetExecutingAssembly().GetManifestResourceStream("NearRemote.Manifest.txt"))
                using (StreamReader reader = new StreamReader(manifest, Encoding.UTF8))
                {
                    string[] lines = reader.ReadToEnd().Split(new char[] { '\n' }, StringSplitOptions.RemoveEmptyEntries);
                    foreach (string relative in new string[] { "scripts/launcher-common.ps1", "scripts/stop-background.ps1" })
                    {
                        string expectedHash = null;
                        foreach (string line in lines)
                        {
                            string[] parts = line.TrimEnd('\r').Split('\t');
                            if (parts.Length == 3 && parts[2] == relative) { expectedHash = parts[0]; break; }
                        }
                        ZipArchiveEntry entry = archive.GetEntry(relative);
                        if (entry == null || expectedHash == null) throw new InvalidDataException("A bundled shutdown script is missing.");
                        string output = SafeChild(temporary, relative);
                        Directory.CreateDirectory(Path.GetDirectoryName(output));
                        using (Stream input = entry.Open())
                        using (FileStream file = new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.None)) input.CopyTo(file);
                        using (FileStream file = File.OpenRead(output))
                            if (Hash(file) != expectedHash) throw new InvalidDataException("A bundled shutdown script failed verification.");
                    }
                }
            }
            string status = RunPowerShell(temporary, "stop-background.ps1", "");
            if (!String.IsNullOrWhiteSpace(status)) Console.WriteLine(status.Trim());
            return 0;
        }
        finally
        {
            if (Directory.Exists(temporary)) Directory.Delete(temporary, true);
        }
    }

    private static string PrepareRuntime()
    {
        string root = Environment.GetEnvironmentVariable("NEARREMOTE_RUNTIME_DIR");
        if (String.IsNullOrWhiteSpace(root))
            root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NearRemote", "Runtime");
        root = Path.GetFullPath(root);
        Directory.CreateDirectory(root);
        RejectReparsePoints(root);
        string destination = Path.Combine(root, PayloadHash.Substring(0, 24));
        using (Mutex mutex = new Mutex(false, "Local\\NearRemoteExtract-" + PayloadHash))
        {
            bool owns = false;
            try
            {
                try { owns = mutex.WaitOne(90000); }
                catch (AbandonedMutexException) { owns = true; }
                if (!owns) throw new IOException("Another NearRemote copy is still preparing its runtime. Please retry shortly.");
                if (VerifyRuntime(destination)) return destination;
                if (Directory.Exists(destination))
                {
                    RejectReparsePoints(destination);
                    // Keep a damaged cache for inspection rather than deleting user files.
                    Directory.Move(destination, destination + ".invalid-" + Guid.NewGuid().ToString("N"));
                }
                string staging = destination + ".tmp-" + Guid.NewGuid().ToString("N");
                Directory.CreateDirectory(staging);
                try
                {
                    using (Stream payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("NearRemote.Payload.zip"))
                    {
                        if (payload == null || Hash(payload) != PayloadHash) throw new InvalidDataException("The embedded NearRemote payload is damaged. Please rebuild or copy the EXE again.");
                        payload.Position = 0;
                        using (ZipArchive archive = new ZipArchive(payload, ZipArchiveMode.Read))
                        {
                            foreach (ZipArchiveEntry entry in archive.Entries)
                            {
                                string output = SafeChild(staging, entry.FullName);
                                if (entry.FullName.EndsWith("/", StringComparison.Ordinal)) { Directory.CreateDirectory(output); continue; }
                                Directory.CreateDirectory(Path.GetDirectoryName(output));
                                using (Stream input = entry.Open())
                                using (FileStream file = new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.None)) input.CopyTo(file);
                            }
                        }
                    }
                    if (!VerifyRuntime(staging)) throw new InvalidDataException("The extracted NearRemote files failed verification.");
                    Directory.Move(staging, destination);
                }
                finally
                {
                    if (Directory.Exists(staging)) Directory.Delete(staging, true);
                }
                return destination;
            }
            finally { if (owns) mutex.ReleaseMutex(); }
        }
    }

    private static bool VerifyRuntime(string directory)
    {
        if (!Directory.Exists(directory)) return false;
        RejectReparsePoints(directory);
        string manifestPath = Path.Combine(directory, "bundle-manifest.txt");
        if (!File.Exists(manifestPath)) return false;
        // The expected manifest is a separate compiled resource, never trusted from the cache.
        using (Stream embedded = Assembly.GetExecutingAssembly().GetManifestResourceStream("NearRemote.Manifest.txt"))
        using (StreamReader reader = new StreamReader(embedded, Encoding.UTF8))
        {
            string expected = reader.ReadToEnd();
            if (!String.Equals(File.ReadAllText(manifestPath, Encoding.UTF8), expected, StringComparison.Ordinal)) return false;
            foreach (string line in expected.Split(new char[] { '\n' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string[] parts = line.TrimEnd('\r').Split('\t');
                if (parts.Length != 3) throw new InvalidDataException("The bundled manifest is invalid.");
                string file = SafeChild(directory, parts[2]);
                if (!File.Exists(file)) return false;
                RejectReparsePoints(file);
                if (new FileInfo(file).Length != Int64.Parse(parts[1], CultureInfo.InvariantCulture)) return false;
                using (FileStream stream = File.OpenRead(file)) if (Hash(stream) != parts[0]) return false;
            }
        }
        return true;
    }

    private static string SafeChild(string root, string relative)
    {
        if (String.IsNullOrWhiteSpace(relative) || Path.IsPathRooted(relative) || relative.IndexOf(':') >= 0 || relative.IndexOf('\\') >= 0)
            throw new InvalidDataException("Unsafe path in the bundled runtime.");
        string result = Path.GetFullPath(Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar)));
        if (!result.StartsWith(Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("The bundled runtime path escapes its directory.");
        return result;
    }

    private static void RejectReparsePoints(string path)
    {
        for (string current = Path.GetFullPath(path); !String.IsNullOrEmpty(current); current = Path.GetDirectoryName(current))
            if ((File.Exists(current) || Directory.Exists(current)) && (File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("The NearRemote runtime path cannot contain a symbolic link or junction: " + current);
    }

    private static string Hash(Stream stream)
    {
        using (SHA256 hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    private static string RunPowerShell(string runtime, string scriptName, string extraArguments)
    {
        string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        string shellDirectory = Path.Combine(windows, "System32", "WindowsPowerShell", "v1.0");
        string shell = Path.Combine(shellDirectory, "powershell.exe");
        if (!File.Exists(shell)) throw new FileNotFoundException("Windows PowerShell 5.1 was not found.", shell);
        string script = Path.Combine(runtime, "scripts", scriptName);
        string arguments = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File " + Quote(script) + extraArguments;
        ProcessStartInfo info = new ProcessStartInfo(shell, arguments);
        info.WorkingDirectory = runtime;
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.WindowStyle = ProcessWindowStyle.Hidden;
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        if (scriptName == "repair-network.ps1")
        {
            info.StandardOutputEncoding = new UTF8Encoding(false);
            info.StandardErrorEncoding = new UTF8Encoding(false);
        }
        // Child Windows bridges must also resolve with a PATH containing no installed Node.js.
        info.EnvironmentVariables["PATH"] = Path.Combine(runtime, "runtime") + ";" + shellDirectory + ";" + Path.Combine(windows, "System32") + ";" + (Environment.GetEnvironmentVariable("PATH") ?? "");
        using (Process process = Process.Start(info))
        {
            var output = process.StandardOutput.ReadToEndAsync();
            var errors = process.StandardError.ReadToEndAsync();
            if (!process.WaitForExit(45000))
            {
                try { process.Kill(); } catch { }
                throw new TimeoutException("NearRemote startup/shutdown timed out. Check startup-output.log and startup-error.log in the authorization directory.");
            }
            // A detached descendant may inherit a pipe writer after PowerShell exits.
            // Never wait for its lifetime just to collect the launcher's diagnostics.
            try { System.Threading.Tasks.Task.WaitAll(new System.Threading.Tasks.Task[] { output, errors }, 500); } catch (AggregateException) { }
            string stdout = output.Status == System.Threading.Tasks.TaskStatus.RanToCompletion ? output.Result : "";
            string stderr = errors.Status == System.Threading.Tasks.TaskStatus.RanToCompletion ? errors.Result : "";
            if (process.ExitCode != 0)
            {
                string detail = (stderr + "\r\n" + stdout).Trim();
                if (detail.Length > 4000) detail = detail.Substring(detail.Length - 4000);
                throw new IOException(String.IsNullOrWhiteSpace(detail) ? "The NearRemote launcher exited with code " + process.ExitCode + "." : detail);
            }
            return stdout;
        }
    }

    // Windows CommandLineToArgvW quoting; do not interpolate paths into shell code.
    private static string Quote(string value)
    {
        StringBuilder result = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char character in value)
        {
            if (character == '\\') { backslashes++; continue; }
            if (character == '"') result.Append('\\', backslashes * 2 + 1);
            else result.Append('\\', backslashes);
            backslashes = 0;
            result.Append(character);
        }
        result.Append('\\', backslashes * 2);
        return result.Append('"').ToString();
    }

    private static string WriteFailure(string message)
    {
        try
        {
            string data = Environment.GetEnvironmentVariable("REMOTE_DATA_DIR");
            if (String.IsNullOrWhiteSpace(data)) data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "NearRemote");
            Directory.CreateDirectory(data);
            string file = Path.Combine(data, "exe-launcher.log");
            File.AppendAllText(file, "[" + DateTimeOffset.Now.ToString("o") + "] " + message + Environment.NewLine, Encoding.UTF8);
            return file;
        }
        catch { return "Unable to write the launcher log."; }
    }
}
