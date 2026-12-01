// Puts the AirCoins Cafe Client on this PC, or takes it back off.
//
//   Aircoins_cafeclient-Setup.exe                       normal install, one page
//   Aircoins_cafeclient-Setup.exe /quiet /standalone /password=shop123
//   Aircoins_cafeclient-Setup.exe /quiet /server=http://10.0.0.252 /password=shop123 [/dir=D:\Cafe]
//   Aircoins_cafeclient-Setup.exe /quiet /server=... /nostart
//   Aircoins_cafeclient-Setup.exe /uninstall [/quiet] [/removedata]
//
// The /quiet forms exit 0 on success and 1 on failure and write
// %ProgramData%\AirCoinsCafeClient\install.log, which is what deploy/CHECKLIST.md
// reads after a rollout.
using System;
using System.Windows.Forms;

namespace AirCoinsSetup
{
    static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
            if (Flag(args, "/uninstall")) { RunUninstall(args); return; }
            if (Flag(args, "/quiet")) { RunQuiet(args); return; }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm(Value(args, "/dir")));
        }

        static bool Flag(string[] args, string name)
        {
            foreach (string arg in args)
            {
                if (arg == null) continue;
                if (string.Equals(arg.Trim(), name, StringComparison.OrdinalIgnoreCase)) return true;
                // "-quiet" is what a shell with / translating hands us.
                if (string.Equals(arg.Trim().TrimStart('-'), name.TrimStart('/'), StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        static string Value(string[] args, string name)
        {
            string prefix = name + "=";
            foreach (string arg in args)
            {
                if (arg == null) continue;
                string text = arg.Trim();
                if (text.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return text.Substring(prefix.Length).Trim();
            }
            return "";
        }

        static void RunQuiet(string[] args)
        {
            string server = Value(args, "/server");
            InstallOptions options = new InstallOptions();
            options.Folder = Value(args, "/dir").Length > 0 ? Value(args, "/dir") : Paths.DefaultFolder;
            options.Server = server;
            options.Password = Value(args, "/password");
            options.AutoStart = !Flag(args, "/noautostart");
            options.Launch = !Flag(args, "/nostart");

            if (Flag(args, "/standalone")) options.Mode = "standalone";
            else if (server.Length > 0) options.Mode = "server";
            // No mode and no address: keep this PC behaving the way it already does.
            else options.Mode = Installer.LooksLikeServerMode() ? "server" : "standalone";

            Installer.Log("quiet install: mode=" + options.Mode + " folder=" + options.Folder);
            string error = Installer.Install(options, Installer.Log);
            if (error != null)
            {
                Installer.Log("quiet install failed: " + error);
                Environment.Exit(1);
            }
            Environment.Exit(0);
        }

        static void RunUninstall(string[] args)
        {
            // Run from the install folder (the normal case) or told where it is.
            string folder = Value(args, "/dir");
            if (folder.Length == 0) folder = Paths.OwnFolder;
            bool keepData = !Flag(args, "/removedata");

            if (Flag(args, "/quiet"))
            {
                string error = Installer.Uninstall(folder, keepData, Installer.Log);
                Installer.Log(error == null ? "quiet uninstall done" : "quiet uninstall failed: " + error);
                Environment.Exit(error == null ? 0 : 1);
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new UninstallForm(folder));
        }
    }
}
