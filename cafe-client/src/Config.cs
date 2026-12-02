// Everything the agent remembers between runs lives in one plain ini file, plus
// the identity it reports to the panel. ProgramData rather than the exe folder so
// the agent still works when it is dropped into C:\Program Files and started by a
// standard (non-admin) shop account.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using Microsoft.Win32;

namespace JuanFiCafe
{
    public class Config
    {
        public const string AppName = "AirCoinsCafeClient";
        // The name the 1.0 agent installed itself under. A shop upgrading in place
        // keeps its seat (and its token) because both names are read and only the
        // old one is ever removed.
        public const string LegacyAppName = "JuanFiCafe";
        public const string ProductName = "AirCoins Cafe Client";
        public const string ExecutableName = "Aircoins_cafeclient.exe";
        public const string Version = "1.3.0";

        static string dir;
        static string file;
        static readonly Dictionary<string, string> values =
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        public static string Dir
        {
            get
            {
                if (dir == null)
                {
                    dir = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), AppName);
                    try { Directory.CreateDirectory(dir); } catch { }
                }
                return dir;
            }
        }

        public static string FilePath
        {
            get
            {
                if (file == null) file = Path.Combine(Dir, "config.ini");
                return file;
            }
        }

        static readonly string[] Defaults = new string[]
        {
            // Empty Mode means "decide from the Server line": a machine that was
            // pointed at a panel stays a panel machine across the upgrade, and a
            // fresh install with no address starts as a standalone pisonet box.
            "Mode=",
            // Empty Server means "go find the panel on the LAN" first.
            "Server=",
            "Token=",
            "Interval=3",
            "AutoOff=0",
            "AutoStart=1",
            "Guard=1",
            // A fresh install locks the desktop the moment the agent starts, even
            // on a panel PC that the shop has not added yet. The setup passes
            // --lock as well; this is what keeps it true after a reboot.
            "LockOnStart=1",
            "AdminIdle=0",

            // Admin access
            "AdminHotkey=Ctrl+Alt+F12",
            "AdminHash=",

            // The blocker
            "Wallpaper=",
            "InsertMessage=INSERT COIN",
            "ShopName=",

            // The little strip that stays on screen while time runs
            "TimerSide=right",
            "TimerTop=45",

            // Same Label#minutes#amount shape the panel's rate list uses.
            "Rates=15 Minutes#15#10|30 Minutes#30#15|1 Hour#60#20|2 Hours#120#35",

            // Coin acceptor
            "CoinPort=",
            "CoinBaud=9600",
            "CoinValue=1",
            "CoinPulse=any",
            "CoinDebounceMs=80",

            "AutoUpdate=0",

            // The standalone meter. EndsAt/PausedAt are UTC instants so a reboot
            // cannot stretch a session; Pesos and Granted are the coin ledger.
            "EndsAt=",
            "PausedAt=",
            "LocalPesos=0",
            "LocalGranted=0",
        };

        public static void Load()
        {
            values.Clear();
            foreach (string line in Defaults)
            {
                int eq = line.IndexOf('=');
                values[line.Substring(0, eq)] = line.Substring(eq + 1);
            }

            // A technician may pre-fill config.ini next to the exe; that copy seeds
            // the real one the first time the agent runs, then the ProgramData copy
            // is what gets read and written from then on.
            string seed = Path.Combine(AppContextBase(), "config.ini");
            if (!File.Exists(FilePath) && File.Exists(seed))
            {
                try { File.Copy(seed, FilePath, true); } catch { }
            }

            // An in-place upgrade from the 1.0 agent: carry the old ProgramData file
            // over so the machine keeps its token and nothing has to be re-added.
            if (!File.Exists(FilePath))
            {
                string legacy = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
                    LegacyAppName, "config.ini");
                try { if (File.Exists(legacy)) File.Copy(legacy, FilePath, true); } catch { }
            }

            if (File.Exists(FilePath))
            {
                foreach (string raw in File.ReadAllLines(FilePath))
                {
                    string line = raw.Trim();
                    if (line.Length == 0 || line.StartsWith(";") || line.StartsWith("[")) continue;
                    int eq = line.IndexOf('=');
                    if (eq <= 0) continue;
                    values[line.Substring(0, eq).Trim()] = line.Substring(eq + 1).Trim();
                }
            }
        }

        static string AppContextBase()
        {
            try { return Path.GetDirectoryName(System.Reflection.Assembly.GetExecutingAssembly().Location); }
            catch { return Directory.GetCurrentDirectory(); }
        }

        public static string Get(string key, string fallback)
        {
            string v;
            return values.TryGetValue(key, out v) && !string.IsNullOrEmpty(v) ? v : fallback;
        }

        public static int GetInt(string key, int fallback)
        {
            string v;
            int n;
            if (values.TryGetValue(key, out v) && int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out n)) return n;
            return fallback;
        }

        public static bool GetFlag(string key, bool fallback)
        {
            string v;
            if (!values.TryGetValue(key, out v) || string.IsNullOrEmpty(v)) return fallback;
            v = v.Trim().ToLowerInvariant();
            return v == "1" || v == "yes" || v == "true" || v == "on";
        }

        public static void Set(string key, string value)
        {
            values[key] = value ?? "";
        }

        public static void Save()
        {
            try
            {
                List<string> lines = new List<string>();
                lines.Add("[agent]");
                foreach (KeyValuePair<string, string> pair in values)
                {
                    if (pair.Key == "Server" || pair.Key == "Token") continue;
                    lines.Add(pair.Key + "=" + pair.Value);
                }
                // Written last so a hand-edit of the address is easy to spot.
                lines.Add("Server=" + Get("Server", ""));
                lines.Add("Token=" + Get("Token", ""));
                File.WriteAllLines(FilePath, lines.ToArray());
            }
            catch (Exception err)
            {
                Log.Write("config save failed: " + err.Message);
            }
        }

        public static string ServerUrl
        {
            get
            {
                string url = Get("Server", "").TrimEnd('/');
                return string.IsNullOrEmpty(url) ? "" : url;
            }
        }

        public static string Token
        {
            get { return Get("Token", ""); }
            set { Set("Token", value); }
        }

        /// Point every read and write somewhere else for one run. Only the selftest
        /// uses this, so it can prove a save/reload round-trip without touching the
        /// shop's real config.ini.
        public static void OverrideDir(string folder)
        {
            dir = folder;
            file = Path.Combine(folder, "config.ini");
            try { Directory.CreateDirectory(folder); } catch { }
        }

        // -------------------------------------------------------------- modes

        /// "server" means the panel owns the clock, "standalone" means this PC is the
        /// whole system. An unset Mode is decided from the Server line so an upgrade
        /// keeps behaving like the machine it is replacing.
        public static string Mode
        {
            get
            {
                string mode = Get("Mode", "").Trim().ToLowerInvariant();
                if (mode == "server" || mode == "standalone") return mode;
                return ServerUrl.Length > 0 || Token.Length > 0 ? "server" : "standalone";
            }
        }

        public static bool ServerMode
        {
            get { return Mode == "server"; }
        }

        // ------------------------------------------------------------ display

        public static string WallpaperPath
        {
            get
            {
                string chosen = Get("Wallpaper", "").Trim();
                if (chosen.Length > 0) return chosen;
                return Path.Combine(Dir, "wallpaper.jpg");
            }
        }

        public static string ShopName
        {
            get
            {
                string name = Get("ShopName", "").Trim();
                return name.Length > 0 ? name : ProductName;
            }
        }

        // -------------------------------------------------------------- coins

        /// Peso value of one acceptor pulse.
        public static double CoinValue
        {
            get
            {
                double value;
                if (!double.TryParse(Get("CoinValue", "1"), NumberStyles.Float, CultureInfo.InvariantCulture, out value)) return 1;
                return value <= 0 ? 1 : value;
            }
        }

        /// -1 means "any byte is a coin"; otherwise the byte the acceptor sends.
        public static int CoinPulseByte
        {
            get
            {
                string raw = Get("CoinPulse", "any").Trim();
                if (raw.Length == 0) return -1;
                if (raw.Equals("any", StringComparison.OrdinalIgnoreCase)) return -1;
                if (raw == "\\r" || raw.Equals("CR", StringComparison.OrdinalIgnoreCase)) return 13;
                if (raw == "\\n" || raw.Equals("LF", StringComparison.OrdinalIgnoreCase)) return 10;
                int value;
                return int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out value) && value >= 0 && value <= 255
                    ? value : -1;
            }
        }

        // ------------------------------------------------------- autostart

        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

        public static bool AutostartInstalled()
        {
            return ReadRunValue() != null;
        }

        static string ReadRunValue()
        {
            foreach (RegistryHive hive in new RegistryHive[] { RegistryHive.LocalMachine, RegistryHive.CurrentUser })
            {
                try
                {
                    using (RegistryKey baseKey = RegistryKey.OpenBaseKey(hive, RegistryView.Default))
                    using (RegistryKey key = baseKey.OpenSubKey(RunKey))
                    {
                        if (key == null) continue;
                        foreach (string name in new string[] { AppName, LegacyAppName })
                        {
                            object found = key.GetValue(name);
                            if (found != null) return Convert.ToString(found);
                        }
                    }
                }
                catch { }
            }
            return null;
        }

        /// The lock screen has to survive a reboot or it is decoration. HKLM is
        /// tried first so a machine-wide install covers every account, and HKCU is
        /// the fallback for a shop PC where the agent runs as an ordinary user.
        public static bool InstallAutostart()
        {
            string exe = ExePath();
            if (TryWriteRun(RegistryHive.LocalMachine, exe)) return true;
            return TryWriteRun(RegistryHive.CurrentUser, exe);
        }

        static bool TryWriteRun(RegistryHive hive, string exe)
        {
            try
            {
                using (RegistryKey baseKey = RegistryKey.OpenBaseKey(hive, RegistryView.Default))
                using (RegistryKey key = baseKey.OpenSubKey(RunKey, true))
                {
                    if (key == null) return false;
                    key.SetValue(AppName, "\"" + exe + "\"");
                    return true;
                }
            }
            catch { return false; }
        }

        public static bool RemoveAutostart()
        {
            bool ok = false;
            foreach (RegistryHive hive in new RegistryHive[] { RegistryHive.LocalMachine, RegistryHive.CurrentUser })
            {
                try
                {
                    using (RegistryKey baseKey = RegistryKey.OpenBaseKey(hive, RegistryView.Default))
                    using (RegistryKey key = baseKey.OpenSubKey(RunKey, true))
                    {
                        if (key == null) continue;
                        // The legacy name goes too: leaving it behind would start the
                        // old agent next to the new one and both would fight over the
                        // lock screen.
                        foreach (string name in new string[] { AppName, LegacyAppName })
                        {
                            if (key.GetValue(name) == null) continue;
                            key.DeleteValue(name, false);
                            ok = true;
                        }
                    }
                }
                catch { }
            }
            return ok;
        }

        public static string ExePath()
        {
            try { return System.Reflection.Assembly.GetExecutingAssembly().Location; }
            catch { return AppContextBase() + "\\" + AppName + ".exe"; }
        }

        // ---------------------------------------------------------- identity

        static string mac;
        static string lanIp;

        public static string Hostname
        {
            get { return Environment.MachineName; }
        }

        /// The card the panel's router actually saw, which is the one the heartbeat
        /// leaves through. A laptop used as a cafe PC usually has ZeroTier, Radmin,
        /// a Hyper-V switch and Bluetooth on as well, and those either come first in
        /// the adapter list or answer with a *locally administered* address (the 0x02
        /// bit of the first octet). The first match here used to win, so the PC
        /// announced a MAC the panel had never recorded - it could never claim its
        /// own machine row, never saw the time that was sold, and stayed locked.
        public static string MacAddress
        {
            get
            {
                if (mac != null) return mac;
                mac = "";
                string routed = RouteAddress();
                string onRoute = "";
                string live = "";
                string physical = "";
                string virtualAdapter = "";
                try
                {
                    foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                    {
                        if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                        if (ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                        string hex = ni.GetPhysicalAddress().ToString();
                        if (string.IsNullOrEmpty(hex) || hex.Length < 12) continue;
                        if (IsMadeUpAddress(hex))
                        {
                            // Kept only in case the box has nothing else (a virtual
                            // machine posing as a cafe PC still has to register).
                            if (virtualAdapter.Length == 0) virtualAdapter = PrettyMac(hex);
                            continue;
                        }
                        string pretty = PrettyMac(hex);
                        if (physical.Length == 0) physical = pretty;
                        if (live.Length == 0 && ni.OperationalStatus == OperationalStatus.Up) live = pretty;
                        if (onRoute.Length == 0 && routed.Length > 0 && HoldsAddress(ni, routed)) onRoute = pretty;
                    }
                }
                catch { }
                mac = onRoute.Length > 0 ? onRoute
                    : live.Length > 0 ? live
                    : physical.Length > 0 ? physical
                    : virtualAdapter;
                return mac;
            }
        }

        static bool HoldsAddress(NetworkInterface ni, string address)
        {
            try
            {
                foreach (UnicastIPAddressInformation one in ni.GetIPProperties().UnicastAddresses)
                {
                    if (one.Address.ToString() == address) return true;
                }
            }
            catch { }
            return false;
        }

        static bool IsMadeUpAddress(string hex)
        {
            if (hex.Length < 2) return true;
            try { return (Convert.ToInt32(hex.Substring(0, 2), 16) & 0x02) != 0; }
            catch { return true; }
        }

        static string PrettyMac(string hex)
        {
            List<string> pairs = new List<string>();
            for (int i = 0; i + 1 < hex.Length; i += 2) pairs.Add(hex.Substring(i, 2).ToUpperInvariant());
            return string.Join(":", pairs.ToArray());
        }

        /// Best-effort primary LAN address: what the routing table says about the
        /// panel, and only when that is unknown, the first live card.
        public static string LocalIp
        {
            get
            {
                if (lanIp != null) return lanIp;
                lanIp = RouteAddress();
                if (lanIp.Length > 0) return lanIp;
                lanIp = "";
                try
                {
                    foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                    {
                        if (ni.OperationalStatus != OperationalStatus.Up) continue;
                        if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                        IPInterfaceProperties props = ni.GetIPProperties();
                        if (props == null) continue;
                        foreach (UnicastIPAddressInformation ua in props.UnicastAddresses)
                        {
                            if (ua.Address.AddressFamily == AddressFamily.InterNetwork &&
                                !IPAddress.IsLoopback(ua.Address))
                            {
                                lanIp = ua.Address.ToString();
                                return lanIp;
                            }
                        }
                    }
                }
                catch { }
                return lanIp;
            }
        }

        static string routeIp;
        static bool routeTried;

        /// The local address the panel is really reached from. "First adapter that
        /// is up" answered ZeroTier's 10.242.x address on a laptop whose shop LAN is
        /// Wi-Fi, which put the wrong address in the Add dialog and made the MAC
        /// impossible to match.
        static string RouteAddress()
        {
            if (routeTried) return routeIp;
            routeTried = true;
            routeIp = "";
            string host = PanelHost();
            if (host.Length == 0) host = "1.1.1.1";
            IPAddress target = null;
            if (!IPAddress.TryParse(host, out target))
            {
                try
                {
                    foreach (IPAddress one in Dns.GetHostAddresses(host))
                    {
                        if (one.AddressFamily == AddressFamily.InterNetwork) { target = one; break; }
                    }
                }
                catch { }
            }
            if (target == null) return routeIp;
            try
            {
                using (Socket probe = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp))
                {
                    // connect() sends nothing: it only asks the routing table which
                    // local address it would put on a packet for the panel.
                    probe.Connect(new IPEndPoint(target, 53));
                    IPEndPoint here = probe.LocalEndPoint as IPEndPoint;
                    if (here != null && !IPAddress.IsLoopback(here.Address)) routeIp = here.Address.ToString();
                }
            }
            catch { }
            return routeIp;
        }

        static string PanelHost()
        {
            string url = ServerUrl;
            if (url.Length == 0) return "";
            if (url.IndexOf("://") < 0) url = "http://" + url;
            try { return new Uri(url).Host; }
            catch { return ""; }
        }

        /// One per process. The panel compares it with the last one it saw: a new
        /// boot id means the machine was rebooted, so any admin unlock is dropped.
        public static readonly string BootId = Guid.NewGuid().ToString("N");

        public static string PanelApi(string path)
        {
            return ServerUrl + "/api/cafe" + path;
        }
    }
}
