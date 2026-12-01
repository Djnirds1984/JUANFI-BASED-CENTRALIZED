// Over-the-air updates without a second program to install. The panel says what
// the newest build is and where to get it; this downloads it, checks the sha256,
// and starts the new binary with --apply-update. That new binary is therefore the
// updater: it waits for this process to exit, copies itself over the old exe and
// relaunches. Nothing runs from a temp folder for longer than the swap.
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Threading;
using System.Windows.Forms;

namespace JuanFiCafe
{
    public class AgentManifest
    {
        public string Version = "";
        public long Size;
        public string Sha256 = "";
        public string Download = "";
        public string Installer = "";
        public string BuiltAt = "";
        public string Notes = "";
    }

    public static class Versions
    {
        /// Numeric, part by part, so 1.10.0 is newer than 1.9.9 - which a string
        /// comparison gets wrong and an update check must not.
        public static int Compare(string left, string right)
        {
            int[] a = Parts(left);
            int[] b = Parts(right);
            int length = Math.Max(a.Length, b.Length);
            for (int i = 0; i < length; i++)
            {
                int one = i < a.Length ? a[i] : 0;
                int two = i < b.Length ? b[i] : 0;
                if (one != two) return one < two ? -1 : 1;
            }
            return 0;
        }

        static int[] Parts(string value)
        {
            string text = (value ?? "").Trim().TrimStart('v', 'V');
            if (text.Length == 0) return new int[0];
            string[] pieces = text.Split('.', '-', '+');
            int[] parts = new int[pieces.Length];
            for (int i = 0; i < pieces.Length; i++)
            {
                int number;
                int.TryParse(pieces[i], NumberStyles.Integer, CultureInfo.InvariantCulture, out number);
                parts[i] = number;
            }
            return parts;
        }

        public static bool IsNewer(string candidate, string current)
        {
            return Compare(candidate, current) > 0;
        }
    }

    public static class UpdateClient
    {
        static readonly object gate = new object();
        static long lastAutoCheck;

        /// "1.1.0 is the newest build" or a reason it could not be asked.
        public static string Check(string baseUrl, out AgentManifest found)
        {
            found = null;
            Reply reply = PanelClient.Manifest(baseUrl);
            if (!reply.Ok)
            {
                return "Could not check: " + reply.ErrorText;
            }
            AgentManifest manifest = new AgentManifest();
            manifest.Version = MiniJson.Str(reply.Json, "version", "");
            manifest.Sha256 = MiniJson.Str(reply.Json, "sha256", "");
            manifest.BuiltAt = MiniJson.Str(reply.Json, "builtAt", "");
            manifest.Notes = MiniJson.Str(reply.Json, "notes", "");
            manifest.Download = MiniJson.Str(reply.Json, "url", "/api/cafe/agent/download");
            manifest.Installer = MiniJson.Str(reply.Json, "installer", "");
            manifest.Size = MiniJson.Int(reply.Json, "size", 0);
            if (manifest.Version.Length == 0)
            {
                return "The panel answered but has no built agent to offer (run cafe-client\\build.ps1 there).";
            }
            if (!Versions.IsNewer(manifest.Version, Config.Version))
            {
                return "Up to date: this PC runs " + Config.Version + ", the panel offers " + manifest.Version + ".";
            }
            found = manifest;
            return "Version " + manifest.Version + " is available (this PC runs " + Config.Version + ").";
        }

        /// The Settings > Updates > Check now path. The network work stays on the
        /// caller's worker thread, but the confirmation box is marshalled onto the
        /// window that owns it: a MessageBox parented to a form living on another
        /// thread is a cross-thread window, which Windows refuses to create. When no
        /// live window is left to ask, nothing is installed and the caller is told.
        public static string CheckAndOffer(string baseUrl, Control ui)
        {
            AgentManifest manifest;
            string report = Check(baseUrl, out manifest);
            if (manifest == null) return report;

            string question = report + "\r\n\r\nDownload it now and restart with the new version?"
                + "\r\n\r\nAnyone playing on this PC will be interrupted.";
            DialogResult answer;
            if (!AskOnUiThread(ui, question, out answer)) return report + " Nothing was changed.";
            if (answer != DialogResult.Yes) return report + " Not installed.";

            string path;
            string error = Download(manifest, baseUrl, out path);
            if (error.Length > 0) return error;

            if (!Apply(path))
            {
                return "Version " + manifest.Version + " was downloaded to " + path +
                       " but could not be started. It will be used the next time this PC starts.";
            }
            // The new binary is waiting for this process to disappear so it can
            // replace the exe; nothing else may hold the file open.
            Environment.Exit(0);
            return report;
        }

        /// Puts the question in front of the shop owner on the window's own thread.
        /// False when there is no window left to ask, so nothing is ever installed
        /// behind their back - or on a thread that owns no message loop.
        static bool AskOnUiThread(Control ui, string question, out DialogResult answer)
        {
            answer = DialogResult.No;
            if (ui == null || ui.IsDisposed || !ui.IsHandleCreated) return false;
            try
            {
                // Invoke runs inline when we are already on that thread, so this is
                // correct from the worker and from the UI thread alike.
                object result = ui.Invoke((Func<DialogResult>)delegate
                {
                    return MessageBox.Show(ui, question, Config.ProductName,
                        MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                });
                answer = (DialogResult)result;
                return true;
            }
            catch (Exception err)
            {
                Log.Write("update: could not ask about the install: " + err.Message);
                return false;
            }
        }

        /// Downloads and verifies. Returns "" when the file on disk is the build the
        /// panel promised, otherwise a sentence to show the shop owner.
        public static string Download(AgentManifest manifest, string baseUrl, out string path)
        {
            path = "";
            string url = manifest.Download;
            if (url.Length == 0) return "The panel did not say where to download from.";
            if (url.StartsWith("/")) url = baseUrl.TrimEnd('/') + url;

            string target = Path.Combine(Path.GetTempPath(),
                Config.ExecutableName.Replace(".exe", "") + "-" + manifest.Version + ".exe");
            try { if (File.Exists(target)) File.Delete(target); }
            catch { }

            string error;
            if (!PanelClient.Download(url, target, out error))
            {
                return "Download failed: " + error;
            }

            FileInfo info = new FileInfo(target);
            if (manifest.Size > 0 && info.Length != manifest.Size)
            {
                TryDelete(target);
                return "The panel served a damaged update (" + info.Length.ToString(CultureInfo.InvariantCulture) +
                       " bytes, expected " + manifest.Size.ToString(CultureInfo.InvariantCulture) + ").";
            }
            if (manifest.Sha256.Length > 0)
            {
                string actual = Sha256(target);
                if (!actual.Equals(manifest.Sha256, StringComparison.OrdinalIgnoreCase))
                {
                    TryDelete(target);
                    return "The panel served a damaged update (sha256 mismatch).";
                }
            }
            path = target;
            return "";
        }

        /// Starts the downloaded build in apply mode and lets the caller exit. The
        /// new binary does the swap, so a half-written update can never be the one
        /// that is running.
        public static bool Apply(string downloaded)
        {
            try
            {
                string exe = Config.ExePath();
                string folder = Path.GetDirectoryName(exe);
                string arguments = "--apply-update " + Quote(folder) + " " +
                                   Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture);
                ProcessStartInfo start = new ProcessStartInfo(downloaded, arguments);
                start.UseShellExecute = false;
                start.WorkingDirectory = Path.GetDirectoryName(downloaded);
                Process.Start(start);
                Log.Write("update: started " + downloaded + " to replace " + exe);
                return true;
            }
            catch (Exception err)
            {
                Log.Write("update: could not start the new build: " + err.Message);
                return false;
            }
        }

        /// Runs in the new process. Returns true when this process was only launched
        /// to swap the exe and should now exit.
        public static bool HandleApplyUpdate(string[] args)
        {
            int at = Array.IndexOf(args, "--apply-update");
            if (at < 0) return false;
            string folder = at + 1 < args.Length ? args[at + 1] : "";
            int pid;
            int.TryParse(at + 2 < args.Length ? args[at + 2] : "0", NumberStyles.Integer, CultureInfo.InvariantCulture, out pid);
            if (folder.Length == 0) return true;

            string target = Path.Combine(folder, Config.ExecutableName);
            WaitForExit(pid);

            string self = Config.ExePath();
            for (int attempt = 0; attempt < 20; attempt++)
            {
                try
                {
                    File.Copy(self, target, true);
                    Log.Write("update: replaced " + target + " with " + Config.Version);
                    try
                    {
                        ProcessStartInfo start = new ProcessStartInfo(target, "--updated");
                        start.UseShellExecute = false;
                        start.WorkingDirectory = folder;
                        Process.Start(start);
                    }
                    catch (Exception err)
                    {
                        Log.Write("update: could not relaunch: " + err.Message);
                    }
                    return true;
                }
                catch (Exception err)
                {
                    if (attempt == 19) Log.Write("update: giving up on the swap: " + err.Message);
                    Thread.Sleep(500);
                }
            }
            return true;
        }

        static void WaitForExit(int pid)
        {
            if (pid <= 0) return;
            try
            {
                Process old = Process.GetProcessById(pid);
                if (!old.WaitForExit(60000)) Log.Write("update: the old process did not exit in a minute");
            }
            catch { }
            // The file handle is released a moment after the process object goes.
            Thread.Sleep(300);
        }

        /// Called from the poll thread. Only when the shop asked for it, only when
        /// this PC is parked on the blocker, and never more than twice a day's worth
        /// of checks - an update must not interrupt a customer.
        public static void AutoTick()
        {
            if (!Config.GetFlag("AutoUpdate", false)) return;
            if (Config.ServerUrl.Length == 0) return;
            long now = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            lock (gate)
            {
                if (lastAutoCheck == 0) lastAutoCheck = now;
                if (now - lastAutoCheck < 6L * 60 * 60 * 1000) return;
                lastAutoCheck = now;
            }
            AgentManifest manifest;
            string report = Check(Config.ServerUrl, out manifest);
            Log.Write("update check: " + report);
            if (manifest == null || !Agent.IsParked) return;
            string path;
            string error = Download(manifest, Config.ServerUrl, out path);
            if (error.Length > 0)
            {
                Log.Write("update: " + error);
                return;
            }
            if (Apply(path))
            {
                try { Environment.Exit(0); } catch { }
            }
        }

        static string Quote(string value)
        {
            return "\"" + (value ?? "").Replace("\"", "") + "\"";
        }

        static void TryDelete(string path)
        {
            try { if (File.Exists(path)) File.Delete(path); } catch { }
        }

        public static string Sha256(string path)
        {
            try
            {
                using (FileStream stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
                using (SHA256 hasher = new SHA256CryptoServiceProvider())
                {
                    byte[] digest = hasher.ComputeHash(stream);
                    return BitConverter.ToString(digest).Replace("-", "").ToLowerInvariant();
                }
            }
            catch (Exception err)
            {
                Log.Write("update: sha256 failed: " + err.Message);
                return "";
            }
        }
    }
}
