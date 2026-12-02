// The Windows corners the setup touches - the registry, the Start Menu, the
// embedded agent payload, LAN discovery - kept out of the install steps so that
// the steps themselves read like the checklist a technician follows.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using Microsoft.Win32;

namespace AirCoinsSetup
{
    public static class Paths
    {
        public const string ProductName = "AirCoins Cafe Client";
        public const string Publisher = "AirCoins";
        public const string ExeName = "Aircoins_cafeclient.exe";
        public const string UninstallName = "Uninstall.exe";
        public const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        public const string RunValue = "AirCoinsCafeClient";
        public const string UninstallKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\AirCoinsCafeClient";
        public const string DataName = "AirCoinsCafeClient";
        public const string LegacyAgent = "JuanFiCafe";

        /// %ProgramFiles% even when this exe happens to run as a 32-bit process,
        /// so the agent is never installed into "Program Files (x86)" by accident.
        public static string DefaultFolder
        {
            get
            {
                string wide = Environment.GetEnvironmentVariable("ProgramW6432");
                if (!string.IsNullOrEmpty(wide)) return Path.Combine(wide, ProductName);
                return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), ProductName);
            }
        }

        public static string LegacyFolder
        {
            get
            {
                string wide = Environment.GetEnvironmentVariable("ProgramW6432");
                string root = string.IsNullOrEmpty(wide)
                    ? Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles)
                    : wide;
                return Path.Combine(root, LegacyAgent);
            }
        }

        public static string CommonData
        {
            get { return Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData); }
        }

        public static string DataFolder { get { return Path.Combine(CommonData, DataName); } }
        public static string DataConfig { get { return Path.Combine(DataFolder, "config.ini"); } }
        public static string SalesFile { get { return Path.Combine(DataFolder, "sales.csv"); } }

        public static string LegacyDataFolder { get { return Path.Combine(CommonData, LegacyAgent); } }
        public static string LegacyConfig { get { return Path.Combine(LegacyDataFolder, "config.ini"); } }

        public static string OwnFolder
        {
            get
            {
                try { return Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location); }
                catch { return Directory.GetCurrentDirectory(); }
            }
        }
    }

    /// The agent and version.txt are compiled into this exe, so one setup.exe is
    /// everything a cafe PC needs - no download, no cab file, no SDK.
    public static class Payload
    {
        static string version;

        public static byte[] Bytes(string name)
        {
            using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
            {
                if (stream == null) throw new InvalidOperationException("This setup is missing its " + name + " payload; rebuild it with cafe-client\\build.ps1.");
                using (MemoryStream buffer = new MemoryStream())
                {
                    stream.CopyTo(buffer);
                    return buffer.ToArray();
                }
            }
        }

        public static string Text(string name)
        {
            return Encoding.UTF8.GetString(Bytes(name));
        }

        /// "1.1.0", straight from the version.txt the agent's build wrote.
        public static string Version
        {
            get
            {
                if (version != null) return version;
                version = "";
                try
                {
                    foreach (string line in Text("Version.txt").Split('\n'))
                    {
                        string text = line.Trim();
                        if (text.StartsWith("version=")) { version = text.Substring(8).Trim(); break; }
                    }
                }
                catch { }
                if (version.Length == 0) version = "1.0.0";
                return version;
            }
        }
    }

    public static class Processes
    {
        /// Both the current name and the 1.0 one: an in-place upgrade has to stop
        /// the old agent too, or the file it is running from cannot be replaced.
        public static void StopAgents()
        {
            foreach (string name in new string[] { "Aircoins_cafeclient", Paths.LegacyAgent })
            {
                foreach (Process running in Process.GetProcessesByName(name))
                {
                    try
                    {
                        running.Kill();
                        running.WaitForExit(5000);
                    }
                    catch { }
                }
            }
        }

        public static string Launch(string exe)
        {
            return Launch(exe, "");
        }

        /// The setup starts the agent itself, and it starts it locked: --lock is
        /// how the desktop is blocked from the second the technician presses Done.
        /// Returns null on success, or why Windows refused - a setup that quietly
        /// fails to start the meter is the worst outcome for a cafe PC.
        public static string Launch(string exe, string args)
        {
            try
            {
                ProcessStartInfo start = new ProcessStartInfo(exe);
                start.WorkingDirectory = Path.GetDirectoryName(exe);
                if (!string.IsNullOrEmpty(args)) start.Arguments = args;
                start.UseShellExecute = true;
                Process.Start(start);
                return null;
            }
            catch (Exception err)
            {
                return err.Message;
            }
        }
    }

    public static class RegistryStuff
    {
        static IEnumerable<RegistryKey> HiveKeys()
        {
            List<RegistryKey> keys = new List<RegistryKey>();
            try { keys.Add(RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Default)); } catch { }
            try { keys.Add(RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Default)); } catch { }
            return keys;
        }

        public static void WriteAutostart(string exe)
        {
            using (RegistryKey key = Registry.LocalMachine.CreateSubKey(Paths.RunKey))
            {
                key.SetValue(Paths.RunValue, "\"" + exe + "\"");
            }
            // A leftover HKCU value would start a second copy under the same mutex.
            RemoveRunValues();
        }

        /// Both entry names, in both hives: the 1.0 agent wrote "JuanFiCafe", and
        /// leaving it would start the old agent next to the new one.
        public static void RemoveAutostart()
        {
            foreach (RegistryKey baseKey in HiveKeys())
            {
                using (baseKey)
                {
                    try
                    {
                        using (RegistryKey key = baseKey.OpenSubKey(Paths.RunKey, true))
                        {
                            if (key == null) continue;
                            foreach (string name in new string[] { Paths.RunValue, Paths.LegacyAgent, Paths.LegacyAgent + ".exe" })
                            {
                                if (key.GetValue(name) != null) key.DeleteValue(name, false);
                            }
                        }
                    }
                    catch { }
                }
            }
        }

        static void RemoveRunValues()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(Paths.RunKey, true))
                {
                    if (key == null) return;
                    foreach (string name in new string[] { Paths.RunValue, Paths.LegacyAgent, Paths.LegacyAgent + ".exe" })
                    {
                        if (key.GetValue(name) != null) key.DeleteValue(name, false);
                    }
                }
            }
            catch { }
        }

        public static void WriteUninstallEntry(string folder, string exe, long bytes)
        {
            using (RegistryKey key = Registry.LocalMachine.CreateSubKey(Paths.UninstallKey))
            {
                string uninstaller = Path.Combine(folder, Paths.UninstallName);
                key.SetValue("DisplayName", Paths.ProductName);
                key.SetValue("DisplayVersion", Payload.Version);
                key.SetValue("Publisher", Paths.Publisher);
                key.SetValue("InstallLocation", folder);
                key.SetValue("DisplayIcon", "\"" + exe + "\"");
                key.SetValue("UninstallString", "\"" + uninstaller + "\" /uninstall");
                key.SetValue("QuietUninstallString", "\"" + uninstaller + "\" /uninstall /quiet");
                key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                key.SetValue("EstimatedSize", (int)Math.Max(1, bytes / 1024), RegistryValueKind.DWord);
            }
        }

        public static void RemoveUninstallEntry()
        {
            try { Registry.LocalMachine.DeleteSubKeyTree(Paths.UninstallKey, false); }
            catch { }
        }
    }

    public static class Shortcuts
    {
        static string LinkPath
        {
            get
            {
                return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms),
                    Paths.ProductName + ".lnk");
            }
        }

        static string LegacyLinkPath
        {
            get
            {
                return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms),
                    Paths.LegacyAgent + ".lnk");
            }
        }

        /// Late-bound WScript.Shell: adding a reference to the Windows Script Host
        /// COM library would drag a GUID into a build that otherwise needs nothing.
        public static void Create(string exe)
        {
            try
            {
                Type shell = Type.GetTypeFromProgID("WScript.Shell");
                if (shell == null) return;
                object host = Activator.CreateInstance(shell);
                object link = shell.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, host, new object[] { LinkPath });
                Type linkType = link.GetType();
                linkType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, link, new object[] { exe });
                linkType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, link, new object[] { Path.GetDirectoryName(exe) });
                linkType.InvokeMember("Description", BindingFlags.SetProperty, null, link, new object[] { Paths.ProductName + " - pisonet timer" });
                linkType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, link, new object[] { exe + ",0" });
                linkType.InvokeMember("Save", BindingFlags.InvokeMethod, null, link, null);
            }
            catch { }
        }

        public static void Remove()
        {
            foreach (string path in new string[] { LinkPath, LegacyLinkPath })
            {
                try { if (File.Exists(path)) File.Delete(path); }
                catch { }
            }
        }
    }

    public static class Legacy
    {
        /// The 1.0 agent and its shortcut, removed once the new build is in place.
        /// Never the file we just installed, whatever the two paths look like.
        public static void Clean(string newExe)
        {
            try
            {
                string old = Path.Combine(Paths.LegacyFolder, Paths.LegacyAgent + ".exe");
                if (File.Exists(old) && !Same(old, newExe)) File.Delete(old);
                string folder = Paths.LegacyFolder;
                if (Directory.Exists(folder) && Directory.GetFileSystemEntries(folder).Length == 0 && !Same(folder, Path.GetDirectoryName(newExe)))
                {
                    Directory.Delete(folder);
                }
            }
            catch { }
        }

        static bool Same(string one, string two)
        {
            if (string.IsNullOrEmpty(one) || string.IsNullOrEmpty(two)) return false;
            return string.Equals(Path.GetFullPath(one).TrimEnd('\\'), Path.GetFullPath(two).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
        }
    }

    /// The same shout PanelClient.Discover makes, so "Find on LAN" in the setup and
    /// the discovery the agent does itself can never disagree about the panel.
    public static class Lan
    {
        public const int DiscoveryPort = 47808;
        const string Hunt = "JUANFI-CAFE-HUNT";

        public static string Discover(int milliseconds)
        {
            try
            {
                using (UdpClient udp = new UdpClient())
                {
                    udp.EnableBroadcast = true;
                    byte[] hunt = Encoding.ASCII.GetBytes(Hunt);
                    foreach (IPAddress target in Targets())
                    {
                        try { udp.Send(hunt, hunt.Length, new IPEndPoint(target, DiscoveryPort)); }
                        catch { }
                    }

                    DateTime deadline = DateTime.UtcNow.AddMilliseconds(Math.Max(500, milliseconds));
                    while (DateTime.UtcNow < deadline)
                    {
                        udp.Client.ReceiveTimeout = Math.Max(200, (int)(deadline - DateTime.UtcNow).TotalMilliseconds);
                        IPEndPoint from = new IPEndPoint(IPAddress.Any, 0);
                        byte[] data;
                        try { data = udp.Receive(ref from); }
                        catch (SocketException) { break; }

                        string answer = Encoding.ASCII.GetString(data, 0, data.Length);
                        if (!answer.StartsWith("JUANFI-CAFE-PANEL")) continue;
                        string[] parts = answer.Split(' ');
                        if (parts.Length < 2) continue;
                        string url = parts[1].Trim();
                        if (url.StartsWith("http://") || url.StartsWith("https://")) return url.TrimEnd('/');
                        return "http://" + url.TrimEnd('/');
                    }
                }
            }
            catch { }
            return "";
        }

        /// One global broadcast plus this box's own subnet broadcasts: a
        /// multi-homed PC (Wi-Fi + ZeroTier) otherwise shouts out of one NIC only.
        static List<IPAddress> Targets()
        {
            List<IPAddress> targets = new List<IPAddress>();
            targets.Add(IPAddress.Broadcast);
            try
            {
                foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                    IPInterfaceProperties props = ni.GetIPProperties();
                    if (props == null) continue;
                    foreach (UnicastIPAddressInformation unicast in props.UnicastAddresses)
                    {
                        if (unicast.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        if (IPAddress.IsLoopback(unicast.Address)) continue;
                        byte[] ip = unicast.Address.GetAddressBytes();
                        byte[] mask = unicast.IPv4Mask == null ? new byte[0] : unicast.IPv4Mask.GetAddressBytes();
                        if (mask.Length != 4) continue;
                        byte[] broadcast = new byte[4];
                        for (int i = 0; i < 4; i++) broadcast[i] = (byte)(ip[i] | (byte)~mask[i]);
                        targets.Add(new IPAddress(broadcast));
                    }
                }
            }
            catch { }
            return targets;
        }
    }
}
