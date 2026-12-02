// The install and uninstall steps themselves, with no UI: the setup window and
// the /quiet path both call exactly this, so a silent install by a technician and
// a double-clicked one put the same bytes in the same places.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

namespace AirCoinsSetup
{
    public delegate void Report(string line);

    public class InstallOptions
    {
        /// "standalone" (this PC is the whole system) or "server" (a panel owns it).
        public string Mode = "standalone";
        public string Server = "";
        /// Empty keeps whatever password the PC already has - that is what makes a
        /// reinstall an upgrade rather than a reset.
        public string Password = "";
        public string Folder = Paths.DefaultFolder;
        public bool AutoStart = true;
        public bool Launch = true;
    }

    public static class Installer
    {
        /// Keys written in the order a person reading config.ini would expect. Any
        /// other key the shop already had rides along after them untouched.
        static readonly string[] Order = new string[]
        {
            "Mode", "Server", "Token", "Interval", "Guard", "LockOnStart", "AutoOff", "AutoStart", "AdminIdle",
            "AdminHotkey", "AdminHash", "ShopName", "InsertMessage", "Wallpaper",
            "TimerSide", "TimerTop", "Rates",
            "CoinPort", "CoinBaud", "CoinValue", "CoinPulse", "CoinDebounceMs",
            "AutoUpdate", "EndsAt", "PausedAt", "LocalPesos", "LocalGranted",
        };

        // ------------------------------------------------------------- install

        public static string Install(InstallOptions options, Report report)
        {
            try
            {
                string folder = Path.GetFullPath(options.Folder).TrimEnd('\\');
                string exe = Path.Combine(folder, Paths.ExeName);

                report("Creating " + folder);
                Directory.CreateDirectory(folder);

                report("Stopping any agent that is already running");
                Processes.StopAgents();

                report("Clearing any leftover lock-out policy");
                HealPolicies();

                report("Unpacking " + Paths.ExeName);
                byte[] payload = Payload.Bytes("Payload.exe");
                WriteWithRetries(exe, payload);

                report("Writing %ProgramData%\\" + Paths.DataName + "\\config.ini");
                WriteConfig(options);

                report(options.AutoStart ? "Registering the agent to start with Windows" : "Turning the autostart off");
                if (options.AutoStart) RegistryStuff.WriteAutostart(exe);
                else RegistryStuff.RemoveAutostart();

                report("Adding the Control Panel entry");
                string uninstaller = Path.Combine(folder, Paths.UninstallName);
                CopySelf(uninstaller);
                RegistryStuff.WriteUninstallEntry(folder, exe, new FileInfo(exe).Length);

                report("Creating the Start Menu shortcut");
                Shortcuts.Create(exe);

                report("Removing the 1.0 agent");
                Legacy.Clean(exe);

                if (options.Launch)
                {
                    // --lock: the desktop is the shop's from this second, whether
                    // or not the panel has heard of this PC yet.
                    report("Starting the agent, locked");
                    string refused = Processes.Launch(exe, "--lock");
                    if (refused != null)
                    {
                        return "Windows would not start the agent: " + refused;
                    }
                    // Starting is not running. An agent that dies on its first
                    // tick leaves the set-up looking fine and the meter off.
                    string died = AgentDeath(exe);
                    if (died != null) return died;
                }

                report("Done");
                return null;
            }
            catch (UnauthorizedAccessException)
            {
                return "Windows refused the change: run this setup as an administrator.";
            }
            catch (Exception err)
            {
                return err.Message;
            }
        }

        /// An older build wrote the Task Manager policy machine-wide, from the
        /// elevated first run the setup itself starts, and could never take it back
        /// once the agent was running as a normal user: Task Manager stayed
        /// disabled for good and unticking the box did nothing. The setup is the
        /// one process here with administrator rights, so it clears those
        /// leftovers on every install and upgrade. The agent re-applies them the
        /// moment a locked PC needs them.
        static void HealPolicies()
        {
            string[] policies = new string[]
            {
                @"Software\Microsoft\Windows\CurrentVersion\Policies\System",
                @"Software\Microsoft\Windows\CurrentVersion\Policies\Explorer"
            };
            string[] values = new string[] { "DisableTaskMgr", "NoDesktop", "NoRun" };

            foreach (Microsoft.Win32.RegistryHive hive in new Microsoft.Win32.RegistryHive[]
                     { Microsoft.Win32.RegistryHive.LocalMachine, Microsoft.Win32.RegistryHive.CurrentUser })
            {
                foreach (string policy in policies)
                {
                    try
                    {
                        using (Microsoft.Win32.RegistryKey baseKey =
                               Microsoft.Win32.RegistryKey.OpenBaseKey(hive, Microsoft.Win32.RegistryView.Default))
                        using (Microsoft.Win32.RegistryKey key = baseKey.OpenSubKey(policy, true))
                        {
                            if (key == null) continue;
                            foreach (string name in values)
                            {
                                if (key.GetValue(name) == null) continue;
                                key.DeleteValue(name, false);
                            }
                        }
                    }
                    catch { }
                }
            }
        }

        /// A running process is the only proof the meter is on. Waits a few
        /// seconds, because a window that cannot be created fails immediately.
        static string AgentDeath(string exe)
        {
            string name = Path.GetFileNameWithoutExtension(exe);
            for (int attempt = 0; attempt < 10; attempt++)
            {
                Thread.Sleep(300);
                try
                {
                    if (System.Diagnostics.Process.GetProcessesByName(name).Length > 0) return null;
                }
                catch { }
            }
            return "the agent started and stopped at once. Open " + Paths.DataFolder +
                   "\\agent.log to see why, then start " + exe + " by hand.";
        }

        /// A running agent holds its own exe open for a moment after being killed,
        /// so the write is retried instead of failing the whole install.
        static void WriteWithRetries(string path, byte[] bytes)
        {
            for (int attempt = 0; attempt < 24; attempt++)
            {
                try
                {
                    if (Directory.Exists(path)) Directory.Delete(path, true);
                    File.WriteAllBytes(path, bytes);
                    return;
                }
                catch (IOException)
                {
                    Thread.Sleep(250);
                }
                catch (UnauthorizedAccessException)
                {
                    Thread.Sleep(250);
                }
            }
            throw new IOException("could not write " + path + ": an agent is still running or the file is in use");
        }

        static void CopySelf(string target)
        {
            string self = System.Reflection.Assembly.GetExecutingAssembly().Location;
            if (string.Equals(Path.GetFullPath(self), Path.GetFullPath(target), StringComparison.OrdinalIgnoreCase)) return;
            for (int attempt = 0; attempt < 12; attempt++)
            {
                try
                {
                    File.Copy(self, target, true);
                    return;
                }
                catch (IOException) { Thread.Sleep(250); }
                catch (UnauthorizedAccessException) { Thread.Sleep(250); }
            }
            throw new IOException("could not copy the uninstaller to " + target);
        }

        // -------------------------------------------------------------- config

        /// The panel's own key list, minus everything the agent can default. A
        /// legacy JuanFiCafe config.ini is the starting point when there is no
        /// newer one, so an upgrade keeps the token, the guard and the auto-off.
        static void WriteConfig(InstallOptions options)
        {
            Dictionary<string, string> map = ReadConfig(Paths.DataConfig);
            if (map.Count == 0) map = ReadConfig(Paths.LegacyConfig);

            map["Mode"] = options.Mode == "server" ? "server" : "standalone";
            if (options.Server.Trim().Length > 0) map["Server"] = options.Server.Trim().TrimEnd('/');
            if (!map.ContainsKey("Token")) map["Token"] = "";
            map["AutoStart"] = options.AutoStart ? "1" : "0";
            if (options.Password.Length > 0) map["AdminHash"] = Security.Hash(options.Password);
            if (!map.ContainsKey("AdminHash")) map["AdminHash"] = "";

            // Only fill in a display default when the shop never chose one; these
            // are the words on the blocker, and overwriting them on an upgrade
            // would undo a shop's own wording.
            Fill(map, "AdminHotkey", "Ctrl+Alt+F12");
            Fill(map, "InsertMessage", "INSERT COIN");
            Fill(map, "TimerSide", "right");
            Fill(map, "TimerTop", "45");
            Fill(map, "Rates", "15 Minutes#15#10|30 Minutes#30#15|1 Hour#60#20|2 Hours#120#35");
            Fill(map, "CoinValue", "1");
            Fill(map, "CoinBaud", "9600");
            Fill(map, "CoinPulse", "any");
            Fill(map, "CoinDebounceMs", "80");
            Fill(map, "Interval", "3");
            Fill(map, "Guard", "1");
            Fill(map, "LockOnStart", "1");
            Fill(map, "AutoOff", "0");
            Fill(map, "AutoUpdate", "0");

            Directory.CreateDirectory(Paths.DataFolder);
            List<string> lines = new List<string>();
            lines.Add("; Written by the " + Paths.ProductName + " setup. Anything missing is");
            lines.Add("; filled in with a default when the agent starts.");
            lines.Add("[agent]");
            foreach (string key in Order)
            {
                if (map.ContainsKey(key)) lines.Add(key + "=" + map[key]);
            }
            foreach (KeyValuePair<string, string> pair in map)
            {
                if (Array.IndexOf(Order, pair.Key) < 0) lines.Add(pair.Key + "=" + pair.Value);
            }
            WriteWithRetries(Paths.DataConfig, Encoding.UTF8.GetBytes(string.Join("\r\n", lines.ToArray()) + "\r\n"));
        }

        static void Fill(Dictionary<string, string> map, string key, string value)
        {
            string current;
            if (!map.TryGetValue(key, out current) || string.IsNullOrEmpty(current.Trim())) map[key] = value;
        }

        public static Dictionary<string, string> ReadConfig(string path)
        {
            Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                if (!File.Exists(path)) return map;
                foreach (string raw in File.ReadAllLines(path))
                {
                    string line = raw.Trim();
                    if (line.Length == 0 || line.StartsWith(";") || line.StartsWith("#") || line.StartsWith("[")) continue;
                    int eq = line.IndexOf('=');
                    if (eq <= 0) continue;
                    map[line.Substring(0, eq).Trim()] = line.Substring(eq + 1).Trim();
                }
            }
            catch { }
            return map;
        }

        /// True when the PC already has a password, so the window can say "leave
        /// both boxes empty to keep it" instead of demanding a new one.
        public static bool HasStoredPassword()
        {
            Dictionary<string, string> map = ReadConfig(Paths.DataConfig);
            if (map.Count == 0) map = ReadConfig(Paths.LegacyConfig);
            string stored;
            return map.TryGetValue("AdminHash", out stored) && !string.IsNullOrEmpty(stored.Trim());
        }

        /// The best guess at how this PC is charged today, so a reinstall opens on
        /// the setting it is already using.
        public static bool LooksLikeServerMode()
        {
            Dictionary<string, string> map = ReadConfig(Paths.DataConfig);
            if (map.Count == 0) map = ReadConfig(Paths.LegacyConfig);
            string mode, server, token;
            map.TryGetValue("Mode", out mode);
            map.TryGetValue("Server", out server);
            map.TryGetValue("Token", out token);
            if (mode != null && mode.Trim().ToLowerInvariant() == "standalone") return false;
            if (mode != null && mode.Trim().ToLowerInvariant() == "server") return true;
            return !string.IsNullOrEmpty(server) || !string.IsNullOrEmpty(token);
        }

        public static string StoredServer()
        {
            Dictionary<string, string> map = ReadConfig(Paths.DataConfig);
            if (map.Count == 0) map = ReadConfig(Paths.LegacyConfig);
            string server;
            return map.TryGetValue("Server", out server) ? server : "";
        }

        // ----------------------------------------------------------- uninstall

        /// Removes the program, the autostart, the shortcut and the Control Panel
        /// entry. The ledger in %ProgramData% is the shop's own book, so it stays
        /// unless keepData is false.
        public static string Uninstall(string folder, bool keepData, Report report)
        {
            try
            {
                folder = Path.GetFullPath(folder).TrimEnd('\\');

                report("Stopping the agent");
                Processes.StopAgents();

                report("Removing the autostart and Control Panel entries");
                RegistryStuff.RemoveAutostart();
                RegistryStuff.RemoveUninstallEntry();
                Shortcuts.Remove();

                // Nothing is left to undo these afterwards: the agent is gone, so
                // Task Manager, the Run dialog and the desktop icons have to be
                // given back here or the PC stays crippled for good.
                report("Giving Task Manager and the desktop back");
                HealPolicies();

                report("Removing the program files");
                string self = Path.GetFullPath(System.Reflection.Assembly.GetExecutingAssembly().Location);
                if (Directory.Exists(folder))
                {
                    foreach (string file in Directory.GetFiles(folder))
                    {
                        if (string.Equals(Path.GetFullPath(file), self, StringComparison.OrdinalIgnoreCase)) continue;
                        TryDelete(file);
                    }
                    foreach (string dir in Directory.GetDirectories(folder))
                    {
                        try { Directory.Delete(dir, true); }
                        catch { }
                    }
                }

                if (keepData)
                {
                    report("Keeping " + Paths.DataFolder + " (settings and sales log)");
                }
                else
                {
                    report("Removing " + Paths.DataFolder);
                    TryDeleteTree(Paths.DataFolder);
                }

                // The running uninstaller cannot delete itself, so a detached shell
                // does that a couple of seconds after this process is gone.
                if (self.StartsWith(folder + "\\", StringComparison.OrdinalIgnoreCase))
                {
                    DeferFolderRemoval(folder);
                    report("Finishing up - this window may close");
                }
                else
                {
                    report("Done");
                }
                return null;
            }
            catch (UnauthorizedAccessException)
            {
                return "Windows refused the change: run the uninstaller as an administrator.";
            }
            catch (Exception err)
            {
                return err.Message;
            }
        }

        static void TryDelete(string path)
        {
            for (int attempt = 0; attempt < 8; attempt++)
            {
                try { File.Delete(path); return; }
                catch { Thread.Sleep(200); }
            }
        }

        static void TryDeleteTree(string path)
        {
            try
            {
                if (!Directory.Exists(path)) return;
                foreach (string file in Directory.GetFiles(path)) TryDelete(file);
                Directory.Delete(path, true);
            }
            catch { }
        }

        static void DeferFolderRemoval(string folder)
        {
            try
            {
                System.Diagnostics.ProcessStartInfo start = new System.Diagnostics.ProcessStartInfo(
                    "cmd.exe", "/c ping -n 4 127.0.0.1 >nul & rmdir /s /q \"" + folder + "\"");
                start.CreateNoWindow = true;
                start.UseShellExecute = false;
                start.WindowStyle = System.Diagnostics.ProcessWindowStyle.Hidden;
                System.Diagnostics.Process.Start(start);
            }
            catch { }
        }

        // ---------------------------------------------------------------- log

        /// /quiet installs have no window, so the checklist reads this instead.
        public static void Log(string line)
        {
            try
            {
                Directory.CreateDirectory(Paths.DataFolder);
                File.AppendAllText(Path.Combine(Paths.DataFolder, "install.log"),
                    DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + "  " + line + "\r\n",
                    Encoding.UTF8);
            }
            catch { }
        }
    }

    /// The exact hash AdminAuth.Verify in the agent accepts: pbkdf2$iterations$
    /// salt$hash, 120000 rounds, so the setup and the agent cannot drift apart.
    public static class Security
    {
        public const int Iterations = 120000;

        public static string Hash(string password)
        {
            byte[] salt = new byte[16];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider())
            {
                rng.GetBytes(salt);
            }
            byte[] hash;
            using (Rfc2898DeriveBytes pbkdf2 = new Rfc2898DeriveBytes(password, salt, Iterations))
            {
                hash = pbkdf2.GetBytes(32);
            }
            return "pbkdf2$" + Iterations.ToString(CultureInfo.InvariantCulture) + "$" +
                   Convert.ToBase64String(salt) + "$" + Convert.ToBase64String(hash);
        }
    }
}
