// Two halves that never mix: a poll thread that asks the panel (or, in
// standalone, does nothing at all) and a UI thread that owns the blocker, the
// timer strip and the input hooks. In server mode the panel is the only thing
// that decides money; in standalone this program is the panel.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.Threading;
using System.Windows.Forms;

namespace JuanFiCafe
{
    public enum Phase { Unknown, Unregistered, Free, Locked, Admin }

    static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
            // The two CLI modes that must not touch the message loop at all.
            if (SelfTest.Run(args)) return;
            if (UpdateClient.HandleApplyUpdate(args)) return;
            bool updated = Array.IndexOf(args, "--updated") >= 0;

            bool fresh;
            using (Mutex mutex = new Mutex(true, "AirCoinsCafeClient.SingleInstance", out fresh))
            {
                if (!fresh)
                {
                    // Double-clicked while the autostart copy is already live. Say
                    // so - an exe that vanishes without a word reads as broken.
                    MessageBox.Show(
                        "The " + Config.ProductName + " agent is already running on this PC.\r\n\r\n"
                        + "The shop owner's key is " + Config.Get("AdminHotkey", Hotkey.Default) + ".",
                        Config.ProductName, MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }

                Config.Load();
                // The setup passes --lock: whatever this PC was before, it starts today
                // with the desktop in the shop's hands, not the customer's.
                Agent.LockOnBoot = Array.IndexOf(args, "--lock") >= 0;
                if (updated) Log.Write("now running the updated build " + Config.Version);

                // First run is the moment to make ourselves survive a reboot: after a
                // restart the panel sees a new boot id and drops any admin unlock, so
                // booting is never an escape from the timer.
                if (Config.GetFlag("AutoStart", true) && !Config.AutostartInstalled())
                {
                    Config.InstallAutostart();
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                // The default WinForms behaviour for a failed window is a
                // "Continue / Quit" box, and Quit on a pisonet is the meter gone
                // and the desktop handed back. Take the exception instead: write
                // it down with its stack and let the next tick put the screen
                // back the way the shop paid for it.
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                Application.ThreadException += new ThreadExceptionEventHandler(OnScreenError);
                AppDomain.CurrentDomain.UnhandledException += new UnhandledExceptionEventHandler(OnFatalError);

                // Built before the loop starts: the constructor arms the agent, so
                // the poll thread can post UI work the moment it wakes up.
                Controller controller = new Controller();
                Agent.Start();
                Application.Run(controller);
            }
        }

        static void OnScreenError(object sender, ThreadExceptionEventArgs e)
        {
            ReportFailure("screen", e.Exception);
        }

        static void OnFatalError(object sender, UnhandledExceptionEventArgs e)
        {
            ReportFailure("fatal", e.ExceptionObject as Exception);
        }

        /// One line in agent.log, stack included, and the agent carries on. The
        /// pump is still running, so whatever the failing window was is rebuilt on
        /// the next tick instead of asking the shop owner to choose Quit.
        internal static void ReportFailure(string where, Exception problem)
        {
            Log.Write(where + " exception, still running: " +
                      (problem == null ? "(no detail)" : problem.ToString()));
            try { Agent.Recover(); }
            catch { }
        }
    }

    /// Hidden window that owns the UI thread, the hooks and the repaint timer.
    public class Controller : Form
    {
        readonly System.Windows.Forms.Timer pump = new System.Windows.Forms.Timer();

        public Controller()
        {
            ShowInTaskbar = false;
            FormBorderStyle = FormBorderStyle.FixedToolWindow;
            Opacity = 0;
            ClientSize = new Size(0, 0);
            Visible = false;
            Agent.ui = this;

            // A form that is never allowed visible never fires Load - its handle
            // is not even created - so nothing may depend on OnLoad to boot the
            // agent. Create the hidden handle here instead: it is the door the
            // poll thread posts through, and without it every state change the
            // panel reports is silently dropped.
            CreateHandle();
            Native.SetHotkey(Config.Get("AdminHotkey", Hotkey.Default));
            Native.AdminHotkey += new Action(Agent.AdminRequested);
            Native.InstallHooks();
            pump.Interval = 400;
            pump.Tick += delegate { Agent.Tick(); };
            pump.Start();
            // No window is built here. Windows.Forms wants the message loop that
            // Application.Run has not started yet, and a form created from this
            // constructor failed with "Error creating window handle" and took the
            // whole agent down with it - a meter that is not running at all.
            // Restore() only decides the phase; the first tick puts it on screen.
            // Startup must never be fatal either, whatever else goes wrong here.
            try
            {
                Agent.Init();
                Agent.Restore();
                Agent.Wake();
            }
            catch (Exception err)
            {
                Program.ReportFailure("startup", err);
            }
        }

        protected override void SetVisibleCore(bool value)
        {
            // Message loop without a window the customer can find.
            base.SetVisibleCore(false);
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            pump.Stop();
            Native.RemoveHooks();
            Native.ReleaseLockDown();
            CoinSerial.Stop();
            base.OnFormClosed(e);
        }
    }

    public class Snapshot
    {
        public string Machine = "";
        public string PhaseText = "";
        public string Mode = "";
    }

    public static class Agent
    {
        public static Controller ui;

        static Phase phase = Phase.Unknown;
        static string machineName = "";
        static string currency = "PHP";
        static int baselineSeconds;
        static int baselineTick;
        static bool paused;
        static bool serverOk;
        static string lastError = "";
        static int lockedSince;
        static bool powerAsked;
        static bool loginOpen;
        static bool adminSurface;
        /// Set by Restore(): the first overlay is built by the pump, never by the
        /// controller's constructor, which runs before any message loop exists.
        static bool bootSurface;
        static string pendingAction = "unlock";
        static bool notEnrolled;
        static BlockForm blockForm;
        static TimerForm timerForm;
        static SettingsForm settingsForm;
        static NoticeForm noticeForm;

        static LocalMeter meter = new LocalMeter();
        static List<Rate> localRates = new List<Rate>();
        static string ratesFrom = "\u0000";
        static string panelRates = "";
        static string pendingPassword = "";

        /// Set by the setup through --lock, so a fresh install is a locked desktop
        /// from its first second rather than a desktop with an agent on it.
        public static bool LockOnBoot;

        static readonly ManualResetEvent wake = new ManualResetEvent(false);
        static string lastViewKey = "";
        static string lastTimerKey = "";

        public static bool ServerMode { get { return Config.ServerMode; } }
        public static bool ShouldHoldLock { get { return phase == Phase.Locked; } }
        public static bool IsParked { get { return phase == Phase.Locked || phase == Phase.Unknown; } }
        public static LocalMeter Meter { get { return meter; } }

        static bool SettingsOpen
        {
            get { return settingsForm != null && !settingsForm.IsDisposed && settingsForm.Visible; }
        }

        /// The panel pushes its price list on every heartbeat; a standalone PC has
        /// its own. Parsed once per distinct text, because this is read five times
        /// a second while the blocker is up.
        public static List<Rate> CurrentRates
        {
            get
            {
                string raw = ServerMode && panelRates.Length > 0 ? panelRates : Config.Get("Rates", "");
                if (raw == ratesFrom) return localRates;
                ratesFrom = raw;
                localRates = RateBook.Parse(raw);
                return localRates;
            }
        }

        // ------------------------------------------------------------- boot

        public static void Init()
        {
            meter = LocalMeter.Load();
            machineName = Config.Get("LastName", Config.Hostname);
            CoinSerial.Pulse += delegate(int count) { Marshal(delegate { HandleCoin(count); }); };
            CoinSerial.Start();
            Log.Write("agent " + Config.Version + " starting in " + (ServerMode ? "server" : "standalone") + " mode");
            // Whether a window is even possible is the first question to ask when a
            // PC "installs but does not run": a session with no desktop cannot draw.
            Log.Write("session " + System.Diagnostics.Process.GetCurrentProcess().SessionId +
                      ", interactive=" + Environment.UserInteractive +
                      ", screen " + SystemInformation.VirtualScreen.Width + "x" +
                      SystemInformation.VirtualScreen.Height);
            // Whatever an older build left switched off through policy is undone
            // here, before anything is locked, so Task Manager and the desktop
            // icons come back at every start. Nothing is written back when the
            // lock comes up: it closes Task Manager itself and lets the overlay
            // cover the desktop, which is undone by simply unlocking.
            Native.ReleaseLockDown();
        }

        public static void Start()
        {
            Thread worker = new Thread(new ThreadStart(Loop));
            worker.IsBackground = true;
            worker.Name = "cafe-poll";
            worker.Start();
        }

        /// Pick up whatever was true before this machine was switched off, so a
        /// reboot neither buys time nor unlocks the desktop.
        public static void Restore()
        {
            if (!ServerMode)
            {
                meter = LocalMeter.Load();
                phase = meter.RemainingSeconds > 0 ? Phase.Free : Phase.Locked;
                if (phase == Phase.Locked) lockedSince = Environment.TickCount;
                bootSurface = true;
                Log.Write("standalone start: " + meter.Describe());
                Persist();
                return;
            }

            string saved = Config.Get("LastPhase", "");
            bool nothingCached = saved != "locked" && saved != "free";

            // A fresh install has nothing to restore, and the setup passes --lock:
            // either way the overlay comes up at once instead of a desktop nobody
            // has paid for. LockOnStart=0 in config.ini is the way out of this.
            if ((nothingCached || LockOnBoot) && Config.GetFlag("LockOnStart", true))
            {
                phase = Phase.Locked;
                baselineSeconds = 0;
                baselineTick = Environment.TickCount;
                lockedSince = Environment.TickCount;
                Log.Write("starting locked: " + (nothingCached ? "nothing cached yet" : "--lock from the setup"));
                bootSurface = true;
                Persist();
                return;
            }

            if (nothingCached) return;

            int seconds = Config.GetInt("LastSeconds", 0);
            long stamp;
            long.TryParse(Config.Get("LastStamp", "0"), out stamp);
            long elapsed = (UtcMs() - stamp) / 1000L;
            if (elapsed < 0) elapsed = 0; // pushing the Windows clock back gains nothing
            int left = (int)(seconds - elapsed);
            if (left < 0) left = 0;

            baselineSeconds = left;
            baselineTick = Environment.TickCount;
            phase = Phase.Locked; // even a cached "free" only means "locked soon"
            lockedSince = Environment.TickCount;
            bootSurface = true;
            Log.Write("restored cached state: " + left + "s left");
        }

        static void Persist()
        {
            Config.Set("LastPhase", phase == Phase.Locked || phase == Phase.Free ? phase.ToString().ToLowerInvariant() : "locked");
            Config.Set("LastSeconds", RemainingRaw().ToString(CultureInfo.InvariantCulture));
            Config.Set("LastStamp", UtcMs().ToString(CultureInfo.InvariantCulture));
            Config.Set("LastName", machineName);
            Config.Save();
        }

        static long UtcMs()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        // ------------------------------------------------------------ polling

        public static void Wake()
        {
            wake.Set();
        }

        /// The customer's way out of "your time is held": start the clock on minutes
        /// that are already paid for. Standalone spends its own meter; a panel PC
        /// asks the panel, because the bank lives there. It never buys anything, so
        /// it is safe to put on the lock screen.
        public static void UseTime()
        {
            if (loginOpen) return;
            lastError = "";
            if (!ServerMode)
            {
                if (meter.RemainingSeconds <= 0) return;
                meter.Start();
                phase = Phase.Free;
                lockedSince = 0;
                powerAsked = false;
                Native.CancelShutdown();
                HideBlock();
                ShowTimer();
                Persist();
                Refresh();
                return;
            }
            string token = Config.Token;
            if (token.Length == 0) return;
            Reply reply = PanelClient.UseTime(token);
            if (!reply.Ok)
            {
                lastError = reply.ErrorText;
                Log.Write("use-time refused: " + reply.ErrorText);
                Refresh();
                return;
            }
            Log.Write("started the time this PC was holding");
            ApplyState(reply.Json);
        }

        /// Runs from the Settings window's "Claim now" button, on the UI thread,
        /// so the owner can watch registration happen instead of taking it on
        /// faith: it asks the panel the same question the poll asks, and says in
        /// words what came back. Nothing here is a new protocol - it is the hello
        /// the agent already sends every few seconds, with the answer reported.
        public static string ClaimToken()
        {
            if (!Config.ServerMode) return "This PC is standalone, so there is no panel to register with.";
            if (Config.ServerUrl.Length == 0)
            {
                string found = PanelClient.Discover();
                if (found.Length == 0) return "No panel answered on this network. Put the panel address in above and press Save.";
                Config.Set("Server", found);
                Config.Save();
            }
            Reply reply = PanelClient.Hello();
            if (!reply.Ok) return "The panel did not answer: " + reply.ErrorText;
            string issued = MiniJson.Str(reply.Json, "token", "");
            if (issued.Length == 0)
            {
                return "The panel does not know this PC yet. Add it on the Pisonet page as " +
                       Config.Hostname + " (mac " + Config.MacAddress + "), then press Claim now again.";
            }
            Config.Token = issued;
            Config.Save();
            Log.Write("claimed machine from the settings window: " + issued);
            Wake();
            return "Registered. The panel now sells time to this PC.";
        }

        static void Loop()
        {
            while (true)
            {
                int seconds = Math.Max(1, Config.GetInt("Interval", 3));
                try { Poll(); }
                catch (Exception err) { lastError = err.Message; }
                wake.WaitOne(seconds * 1000, false);
                wake.Reset();
            }
        }

        /// Runs on the worker thread; hands anything visual back to the UI thread.
        static void Poll()
        {
            try { UpdateClient.AutoTick(); }
            catch (Exception err) { Log.Write("update check failed: " + err.Message); }

            if (!ServerMode)
            {
                // There is no panel to ask. The meter is read on the UI thread and
                // coins arrive on their own thread; the only thing left is a coin
                // that could not be written earlier.
                serverOk = true;
                return;
            }

            // Coins first: minutes bought at the machine must be in the answer the
            // heartbeat is about to bring back.
            FlushCoins();

            string server = Config.ServerUrl;
            if (server.Length == 0)
            {
                string found = PanelClient.Discover();
                if (found.Length > 0)
                {
                    Config.Set("Server", found);
                    Config.Save();
                    Log.Write("discovered panel " + found);
                    server = found;
                }
            }

            if (server.Length == 0)
            {
                Marshal(delegate { ApplyUnreachable("No panel found on this network."); });
                return;
            }

            string token = Config.Token;
            if (token.Length == 0)
            {
                Reply hello = PanelClient.Hello();
                if (!hello.Ok)
                {
                    Marshal(delegate { ApplyUnreachable(hello.ErrorText); });
                    return;
                }
                string issued = MiniJson.Str(hello.Json, "token", "");
                int machineId = MiniJson.Int(hello.Json, "machineId", 0);
                if (issued.Length > 0)
                {
                    Config.Token = issued;
                    Config.Save();
                    Log.Write("claimed machine " + machineId.ToString(CultureInfo.InvariantCulture));
                }
                Marshal(delegate { ApplyUnregistered(); });
                return;
            }

            Reply beat = PanelClient.Heartbeat(token);
            if (beat.Status == 404)
            {
                // The shop deleted this desktop: go back to beaming a hello.
                Config.Token = "";
                Config.Save();
                Marshal(delegate { ApplyUnregistered(); });
                return;
            }
            if (!beat.Ok)
            {
                Marshal(delegate { ApplyUnreachable(beat.ErrorText); });
                return;
            }

            Marshal(delegate { ApplyState(beat.Json); });
        }

        /// Oldest coin first; the panel's last_coin_seq makes a replay harmless, so
        /// a failure simply means "try again on the next loop".
        static void FlushCoins()
        {
            string token = Config.Token;
            if (token.Length == 0) return;
            foreach (CoinEntry entry in CoinSpool.Snapshot())
            {
                Reply reply = PanelClient.Coin(token, entry.Seq, entry.Count, entry.At);
                if (reply.Status == 404)
                {
                    Config.Token = "";
                    Config.Save();
                    Marshal(delegate { ApplyUnregistered(); });
                    return;
                }
                if (!reply.Ok) return; // panel down or refusing: keep the spool
                CoinSpool.Ack(entry.Seq);
                int minutes = MiniJson.Int(reply.Json, "minutes", 0);
                bool duplicate = MiniJson.Bool(reply.Json, "duplicate", false);
                Log.Write("coin seq " + entry.Seq.ToString(CultureInfo.InvariantCulture) + ": " +
                          (duplicate ? "already counted" : "+" + minutes.ToString(CultureInfo.InvariantCulture) + " min"));
            }
        }

        static void Marshal(MethodInvoker action)
        {
            Controller form = ui;
            if (form == null || !form.IsHandleCreated || form.IsDisposed) return;
            try { form.BeginInvoke(action); }
            catch { }
        }

        /// The same door for the password check and anything else off the UI thread.
        public static void Post(Action action)
        {
            if (action == null) return;
            Marshal(delegate { action(); });
        }

        // ---------------------------------------------------------- the coin

        static void HandleCoin(int count)
        {
            if (count < 1) count = 1;
            long stamp = UtcMs();
            double pesos = count * Config.CoinValue;

            if (!ServerMode)
            {
                int added = meter.AddPesos(pesos, CurrentRates);
                Sales.Append(machineName, "standalone", "coin", pesos, added, "coin pulse");
                Log.Write("coin " + Rate.Money(pesos) + " bought " + added.ToString(CultureInfo.InvariantCulture) + " min");
                // A coin dropped while the shop owner is in the password box is
                // banked, but the screen is not swapped mid-keystroke; closing the
                // box re-runs Refresh and the timer appears then.
                if (loginOpen) { Persist(); Refresh(); return; }
                if (phase == Phase.Locked && meter.RemainingSeconds > 0)
                {
                    phase = Phase.Free;
                    lockedSince = 0;
                    powerAsked = false;
                    Native.CancelShutdown();
                    HideBlock();
                    ShowTimer();
                }
                // A coin also resumes a machine that was free but somehow paused.
                if (phase == Phase.Free) meter.Start();
                Persist();
                Refresh();
                return;
            }

            long seq = CoinSpool.Add(count);
            Log.Write("coin " + Rate.Money(pesos) + " queued for the panel as seq " + seq.ToString(CultureInfo.InvariantCulture));
            // Coins dropped while the shop owner has the PC are banked by the panel,
            // never a way out of admin mode.
            Wake();
        }

        // ------------------------------------------------------ state changes

        static void ApplyUnreachable(string error)
        {
            lastError = error;
            if (serverOk) Log.Write("panel unreachable: " + error);
            serverOk = false;

            // Never unlock for a network problem. A cached session keeps counting on
            // this machine's stopwatch; a machine with nothing cached stays as it is.
            if (phase == Phase.Admin || phase == Phase.Unregistered)
            {
                // Admin is a deliberate handover and an unadded PC is not a paying
                // seat - a unplugged cable changes neither of those.
                return;
            }
            if (phase == Phase.Unknown)
            {
                phase = Phase.Locked;
                baselineSeconds = 0;
                baselineTick = Environment.TickCount;
                lockedSince = Environment.TickCount;
            }
            HideTimer();
            ShowBlock();
            Refresh();
        }

        static void ApplyUnregistered()
        {
            serverOk = true;
            if (phase == Phase.Admin) return; // an admin finishing setup keeps the desktop
            lastError = "";

            // Being new to the shop is not a reason to hand the desktop over: the
            // overlay says so, and the hotkey is the way to the panel page.
            if (Config.GetFlag("LockOnStart", true))
            {
                notEnrolled = true;
                phase = Phase.Locked;
                if (lockedSince == 0) lockedSince = Environment.TickCount;
                HideTimer();
                ShowNotice(false);
                ShowBlock();
                Persist();
                Refresh();
                return;
            }

            notEnrolled = false;
            phase = Phase.Unregistered;
            HideBlock();
            HideTimer();
            ShowNotice();
        }

        static void ApplyState(Dictionary<string, object> state)
        {
            serverOk = true;
            lastError = "";
            machineName = MiniJson.Str(state, "name", machineName);
            if (string.IsNullOrEmpty(machineName)) machineName = Config.Hostname;
            currency = MiniJson.Str(state, "currency", currency);
            paused = MiniJson.Bool(state, "paused", false);
            notEnrolled = false;

            string pushed = MiniJson.Str(state, "rateText", "");
            if (pushed.Length > 0) panelRates = pushed;

            int seconds = MiniJson.Int(state, "secondsLeft", 0);
            if (seconds < 0) seconds = 0;
            baselineSeconds = seconds;
            baselineTick = Environment.TickCount;

            bool locked = MiniJson.Bool(state, "locked", true);
            string mode = MiniJson.Str(state, "mode", "client");

            if (mode == "admin")
            {
                if (phase != Phase.Admin) Log.Write("admin mode entered from the panel");
                phase = Phase.Admin;
                if (loginOpen) CloseLogin();
                HideBlock();
                HideTimer();
                ShowNotice(false);
                ShowSettings();
            }
            else if (locked)
            {
                if (phase != Phase.Locked)
                {
                    lockedSince = Environment.TickCount;
                    powerAsked = false;
                    Log.Write("locked (" + seconds.ToString(CultureInfo.InvariantCulture) + "s held)");
                }
                phase = Phase.Locked;
                HideTimer();
                ShowNotice(false);
                ShowBlock();
            }
            else
            {
                // A coin or the counter handed this PC over while the shop owner is
                // mid-password: keep the money, but do not swap the screen under the
                // box. The next tick after the box closes shows the timer.
                if (loginOpen)
                {
                    phase = Phase.Locked;
                    Persist();
                    Refresh();
                    return;
                }
                if (phase == Phase.Locked) Log.Write("unlocked by the counter, " + seconds.ToString(CultureInfo.InvariantCulture) + "s left");
                phase = Phase.Free;
                lockedSince = 0;
                powerAsked = false;
                Native.CancelShutdown();
                HideBlock();
                ShowNotice(false);
                ShowTimer();
            }
            Persist();
            Refresh();
        }

        public static void EnterAdmin(Dictionary<string, object> state)
        {
            adminSurface = false;
            if (state != null)
            {
                machineName = MiniJson.Str(state, "name", machineName);
                int seconds = MiniJson.Int(state, "secondsLeft", baselineSeconds);
                if (seconds < 0) seconds = 0;
                baselineSeconds = seconds;
                baselineTick = Environment.TickCount;
                paused = true;
            }
            if (!ServerMode) meter.Pause();
            phase = Phase.Admin;
            lastError = "";
            HideBlock();
            HideTimer();
            ShowNotice(false);
            ShowSettings();
            Log.Write("admin unlocked this machine - " + RemainingRaw().ToString(CultureInfo.InvariantCulture) + "s is on hold");
            Persist();
            Refresh();
        }

        /// The hotkey and the three buttons on the lock all come through here. The
        /// action says what a good password will do: hand the desktop over, or just
        /// open Settings and leave the customer's lock up.
        public static void LoginAction(string action)
        {
            if (SettingsOpen)
            {
                // The admin key pressed while the owner is already in Settings: raise
                // that window instead of putting the lock screen back over it.
                Native.BringToFront(settingsForm);
                return;
            }
            if (loginOpen)
            {
                if (blockForm != null && !blockForm.IsDisposed) Native.BringToFront(blockForm);
                return;
            }
            if (phase == Phase.Admin || phase == Phase.Unregistered)
            {
                ShowSettings();
                return;
            }
            if (action == "settings" && !AdminGate.SettingsNeedsPassword)
            {
                // No password on this PC yet: Settings has to open or the technician
                // could never point the machine at the panel. It hands nothing over.
                ShowSettings();
                return;
            }
            if (blockForm == null || blockForm.IsDisposed)
            {
                // No lock screen up yet (a panel PC still waiting for its first
                // answer): Settings is the only door that can do anything useful.
                ShowSettings();
                return;
            }

            if (phase == Phase.Free)
            {
                // A paid customer's desktop is not going anywhere, but the owner
                // still needs a way in: the lock screen doubles as the box, and the
                // clock keeps running until a good password freezes it.
                adminSurface = true;
                ShowBlock();
                Refresh();
            }

            pendingAction = action;
            loginOpen = true;
            Native.PasswordMode = true; // the hook lets typing through, and nothing else
            blockForm.ShowLogin(action, AdminGate.CanCheck ? "" : "No admin password is set on this PC.\r\nUse Settings to set one.");
            Native.BringToFront(blockForm);
        }

        public static void SubmitAdminPassword(string password)
        {
            if (!loginOpen) return;
            pendingPassword = password == null ? "" : password;
            AdminGate.Verify(pendingPassword, OnPasswordOk, OnPasswordBad);
        }

        static void OnPasswordOk(Dictionary<string, object> state)
        {
            if (!loginOpen) return;
            string action = pendingAction;
            string password = pendingPassword;
            CloseLogin();

            if (action == "settings") { ShowSettings(); return; }
            if (action == "reboot") { Native.Reboot("shop owner asked from the lock screen"); return; }
            if (action == "shutdown") { Native.Shutdown("shop owner asked from the lock screen"); return; }
            HandOver(state, password);
        }

        static void OnPasswordBad(string why)
        {
            if (!loginOpen) return;
            if (blockForm != null && !blockForm.IsDisposed)
            {
                blockForm.LoginFailed(string.IsNullOrEmpty(why) ? "Wrong password." : why);
            }
        }

        public static void LoginCancelled()
        {
            if (!loginOpen) return;
            CloseLogin();
            if (phase == Phase.Locked) { ShowBlock(); Refresh(); }
        }

        static void CloseLogin()
        {
            loginOpen = false;
            pendingPassword = "";
            pendingAction = "unlock";
            Native.PasswordMode = false;
            if (blockForm != null && !blockForm.IsDisposed) blockForm.HideLogin();
            if (adminSurface)
            {
                // The lock screen was only up as a password box over a paid PC.
                adminSurface = false;
                HideBlock();
                if (phase == Phase.Free) ShowTimer();
                Refresh();
            }
            // A coin that landed while the box was up may already have paid for this
            // PC: ask the panel now instead of waiting out the heartbeat interval.
            Wake();
        }

        /// A good password with the desktop in mind: the customer's clock freezes and
        /// the lock gets out of the way. A panel machine is told first, so a dropped
        /// connection cannot turn the local password into free time on the books.
        static void HandOver(Dictionary<string, object> state, string password)
        {
            if (state != null) { EnterAdmin(state); return; } // the panel already parked it
            if (!ServerMode || Config.Token.Length == 0)
            {
                Sales.Append(machineName, "standalone", "admin", 0, 0, "desktop handed over");
                EnterAdmin(null);
                return;
            }

            string token = Config.Token;
            Thread worker = new Thread(delegate()
            {
                Reply reply = PanelClient.Unlock(token, password);
                Marshal(delegate
                {
                    if (reply.Ok)
                    {
                        EnterAdmin(reply.Json["state"] as Dictionary<string, object>);
                        return;
                    }
                    lastError = reply.ErrorText;
                    MessageBox.Show("The panel did not hand the desktop over:\r\n" + reply.ErrorText,
                        Config.ProductName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    if (phase == Phase.Locked) { ShowBlock(); Refresh(); }
                });
            });
            worker.IsBackground = true;
            worker.Start();
        }

        public static void EndAdmin(bool callPanel)
        {
            Native.CancelShutdown();
            adminSurface = false;
            if (!ServerMode)
            {
                meter.Pause();
                Sales.Append(machineName, "standalone", "lock", 0, 0, "handed back");
                phase = Phase.Locked;
                lockedSince = Environment.TickCount;
                HideTimer();
                ShowBlock();
                Persist();
                Refresh();
                return;
            }
            if (!callPanel || string.IsNullOrEmpty(Config.Token))
            {
                phase = Phase.Locked;
                lockedSince = Environment.TickCount;
                ShowBlock();
                Refresh();
                return;
            }

            string token = Config.Token;
            Thread worker = new Thread(delegate()
            {
                Reply reply = PanelClient.Relock(token);
                Marshal(delegate
                {
                    if (reply.Ok)
                    {
                        ApplyState(reply.Json["state"] as Dictionary<string, object>);
                        // Handing back always parks the machine, even with time in the bank.
                        phase = Phase.Locked;
                        lockedSince = Environment.TickCount;
                        ShowBlock();
                        Refresh();
                        Log.Write("admin session ended from the machine");
                    }
                    else
                    {
                        lastError = reply.ErrorText;
                        MessageBox.Show("The panel did not accept the handback:\r\n" + reply.ErrorText,
                            Config.ProductName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }
                });
            });
            worker.IsBackground = true;
            worker.Start();
        }

        /// The admin hotkey, from the low-level keyboard hook.
        public static void AdminRequested()
        {
            LoginAction("unlock");
        }

        public static void ReconnectNow()
        {
            lastError = "";
            Wake();
            Refresh();
        }

        /// The owner wants this PC back as a plain desktop. Nothing of ours may
        /// hold it afterwards: not the overlay, not the strip, not the low-level
        /// hooks, not a Task Manager window we were closing, not a policy an older
        /// build left behind. The timer process ends here, because a meter running
        /// with nobody buying time is the lock-out this escape exists to prevent.
        /// Start-up is deliberately left alone: the shop may want the meter back at
        /// the next logon, and taking the Run entry away could not be undone
        /// without an administrator.
        public static void LeaveForDesktop()
        {
            Log.Write("owner freed this PC: stopping the timer");
            adminSurface = true;   // the pump must not put the overlay back
            loginOpen = false;
            phase = Phase.Free;
            Native.Swallow = false;
            Native.PasswordMode = false;
            Native.CancelShutdown();
            try { HideBlock(); }
            catch (Exception err) { Log.Write("could not lower the lock screen: " + err.Message); }
            try { HideTimer(); }
            catch (Exception err) { Log.Write("could not lower the timer strip: " + err.Message); }
            ShowNotice(false);
            Native.RemoveHooks();
            Native.ReleaseLockDown();
            Config.Set("LastPhase", "free");
            Config.Set("LastSeconds", "0");
            Config.Save();
            CloseSettings();
            Application.Exit();
        }

        public static void ApplyConfigChanges()
        {
            ratesFrom = "\u0000";
            panelRates = "";
            meter = LocalMeter.Load();
            Native.SetHotkey(Config.Get("AdminHotkey", Hotkey.Default));
            if (blockForm != null && !blockForm.IsDisposed) blockForm.ReloadWallpaper();
            if (timerForm != null && !timerForm.IsDisposed) timerForm.Place();
            CoinSerial.Stop();
            CoinSerial.Start();
            // Unticking the box takes effect on the next tick: the lock screen reads
            // Guard before closing Task Manager, and nothing was ever written to the
            // registry, so there is no value to hunt down. The clean-up below only
            // gives back what an older build left switched off.
            Native.ReleaseLockDown();
            lastViewKey = "";
            lastTimerKey = "";
            Wake();
            Refresh();
        }

        // ---------------------------------------------------------- arithmetic

        static int RemainingRaw()
        {
            if (!ServerMode) return meter.RemainingSeconds;
            if (phase == Phase.Admin || phase == Phase.Locked) return baselineSeconds;
            int delta = unchecked(Environment.TickCount - baselineTick) / 1000;
            int left = baselineSeconds - delta;
            return left < 0 ? 0 : left;
        }

        // ------------------------------------------------------------ the tick

        /// Runs on the UI thread: local countdown, auto-off, idle handback. A window
        /// that failed to be created must never stop the clock - the screen is put
        /// back on the next tick, 400 ms later.
        public static void Tick()
        {
            try { Pump(); }
            catch (Exception err) { LogOnce(err); }
        }

        /// Called after an unhandled screen exception: forget what was last painted
        /// so the next tick re-asserts the lock screen and the timer from scratch
        /// instead of trusting a window that is half built or half disposed.
        public static void Recover()
        {
            lastViewKey = "";
            lastTimerKey = "";
            lastWindowFailure = "";
        }

        static string lastFailure = "";

        /// One log line per distinct failure: a broken window throws on every tick,
        /// and a file full of the same stack buries the first one.
        static void LogOnce(Exception err)
        {
            string text = err == null ? "" : err.GetType().Name + ": " + err.Message;
            if (text.Length == 0 || text == lastFailure) return;
            lastFailure = text;
            Log.Write("tick failed and was skipped: " + (err == null ? "" : err.ToString()));
        }

        static void Pump()
        {
            if (bootSurface)
            {
                // The message loop is running now, so a window can exist: this is
                // the only place the first overlay, or timer strip, comes up.
                bootSurface = false;
                if (phase == Phase.Locked) ShowBlock();
                else if (phase == Phase.Free) ShowTimer();
                Refresh();
            }

            if (!ServerMode)
            {
                if (phase == Phase.Free && meter.RemainingSeconds <= 0)
                {
                    meter.Pause();
                    phase = Phase.Locked;
                    lockedSince = Environment.TickCount;
                    powerAsked = false;
                    Log.Write("standalone time ran out on the machine");
                    Sales.Append(machineName, "standalone", "expired", 0, 0, "time ran out");
                    HideTimer();
                    ShowBlock();
                    Persist();
                }
            }
            else if (phase == Phase.Free && baselineSeconds > 0 && RemainingRaw() <= 0)
            {
                phase = Phase.Locked;
                lockedSince = Environment.TickCount;
                powerAsked = false;
                baselineSeconds = 0;
                Log.Write("time ran out on the machine");
                HideTimer();
                ShowBlock();
                Persist();
            }

            int idleMinutes = Config.GetInt("AdminIdle", 0);
            if (phase == Phase.Admin && idleMinutes > 0 && Native.IdleSeconds() > idleMinutes * 60.0)
            {
                Log.Write("admin walked away - locking again");
                CloseSettings();
                EndAdmin(true);
                return;
            }

            if (phase == Phase.Locked)
            {
                int autoOff = Config.GetInt("AutoOff", 0);
                if (autoOff > 0 && remainingForDisplay() <= 0)
                {
                    int waited = unchecked(Environment.TickCount - lockedSince) / 1000;
                    if (waited >= autoOff * 60 && !powerAsked)
                    {
                        powerAsked = true;
                        Native.Shutdown("Pisonet session finished");
                    }
                }
            }

            EnsureLockScreen();
            if (phase == Phase.Locked && Config.GetFlag("Guard", true))
            {
                // Ctrl+Alt+Del offers Task Manager even while the keyboard hook is
                // swallowing everything else, so it is watched for instead: a window
                // that appears is shut again on the next tick.
                Native.CloseTaskManager();
            }
            Refresh();
            if (phase == Phase.Locked && blockForm != null && !blockForm.IsDisposed && !loginOpen && !SettingsOpen)
            {
                Native.BringToFront(blockForm);
            }
        }

        static int remainingForDisplay()
        {
            if (!ServerMode) return meter.RemainingSeconds;
            return phase == Phase.Locked ? baselineSeconds : RemainingRaw();
        }

        // ------------------------------------------------------------ windows

        static void ShowBlock()
        {
            ShowNotice(false);
            // Every heartbeat that still says "locked" comes through here, so this
            // one check is what keeps the owner's Settings window usable: without it
            // the overlay was raised again over the window they were typing into
            // every few seconds. It comes back the moment Settings closes, because
            // that handler clears settingsForm before asking for the lock.
            if (SettingsOpen) return;
            if (blockForm == null || blockForm.IsDisposed)
            {
                BlockForm built = null;
                try
                {
                    built = new BlockForm();
                    built.Show();
                }
                catch (Exception err)
                {
                    // A window that cannot be created must never end the meter:
                    // the next tick tries again and the log says why it could not.
                    if (built != null) { try { built.Dispose(); } catch { } }
                    WindowFailed(err);
                    return;
                }
                blockForm = built;
            }
            else if (!blockForm.Visible)
            {
                try { blockForm.Show(); }
                catch (Exception err) { WindowFailed(err); return; }
            }
            Native.Swallow = true;
            if (Config.GetFlag("Guard", true))
            {
                // Task Manager reached through Ctrl+Alt+Del, which no user-mode
                // program can intercept. Closing it here needs no rights and leaves
                // nothing behind, unlike the policy that used to be written.
                Native.CloseTaskManager();
            }
            Native.InstallHooks();
            Native.BringToFront(blockForm);
        }

        /// The locked PC must have its overlay on screen. Running every tick means
        /// a window that could not be built is retried, instead of leaving the
        /// customer a bare desktop that only the meter believes is blocked.
        static void EnsureLockScreen()
        {
            if (phase != Phase.Locked || loginOpen || SettingsOpen) return;
            if (blockForm != null && !blockForm.IsDisposed && blockForm.Visible) return;
            ShowBlock();
        }

        static string lastWindowFailure = "";

        /// One line per distinct reason, however many ticks retry it.
        static void WindowFailed(Exception err)
        {
            string text = err == null ? "" : err.GetType().Name + ": " + err.Message;
            if (text.Length == 0 || text == lastWindowFailure) return;
            lastWindowFailure = text;
            Log.Write("lock screen could not be shown, retrying: " +
                      (err == null ? "(no detail)" : err.ToString()));
        }

        static void HideBlock()
        {
            Native.Swallow = false;
            Native.ReleaseLockDown();
            Native.InstallHooks(); // still listening for the admin key, just not blocking
            if (blockForm != null && !blockForm.IsDisposed && blockForm.Visible) blockForm.Hide();
        }

        static void ShowTimer()
        {
            if (timerForm == null || timerForm.IsDisposed) timerForm = new TimerForm();
            timerForm.Place();
            if (!timerForm.Visible) timerForm.Show();
            lastTimerKey = "";
            UpdateTimer();
        }

        static void HideTimer()
        {
            if (timerForm != null && !timerForm.IsDisposed && timerForm.Visible) timerForm.Hide();
            lastTimerKey = "";
        }

        static void UpdateTimer()
        {
            if (timerForm == null || timerForm.IsDisposed || !timerForm.Visible) return;
            int left = remainingForDisplay();
            string clock = Native.FormatClock(left);
            int level = left <= 10 ? 2 : left <= 60 ? 1 : 0;
            string key = clock + "|" + level.ToString(CultureInfo.InvariantCulture) + "|" + machineName;
            if (key == lastTimerKey) return;
            lastTimerKey = key;
            timerForm.ShowTime(clock, string.IsNullOrEmpty(machineName) ? Config.Hostname : machineName,
                ServerMode ? "coin or counter adds time" : "insert coin for more time", level);
        }

        static void ShowNotice()
        {
            if (noticeForm == null || noticeForm.IsDisposed) noticeForm = new NoticeForm();
            if (!noticeForm.Visible) noticeForm.Show();
        }

        static void ShowNotice(bool show)
        {
            if (show) { ShowNotice(); return; }
            if (noticeForm != null && !noticeForm.IsDisposed && noticeForm.Visible) noticeForm.Hide();
        }

        static void ShowSettings()
        {
            bool locked = phase == Phase.Locked || phase == Phase.Unregistered;
            try
            {
                if (settingsForm == null || settingsForm.IsDisposed)
                {
                    settingsForm = new SettingsForm();
                    settingsForm.FormClosed += delegate
                    {
                        settingsForm = null;
                        loginOpen = false;
                        Native.PasswordMode = false;
                        if (phase == Phase.Locked) { ShowBlock(); Refresh(); }
                    };
                }
                if (!settingsForm.Visible) settingsForm.Show();
                if (locked) Native.Swallow = false;
                // Only one window can own the top, and the overlay is topmost and full
                // screen: it kept winning, so the owner saw Settings appear and then be
                // covered floor to ceiling. Both of our surfaces stand down while the
                // owner is in here; the pump puts the lock back when the window closes.
                HideBlock();
                HideTimer();
                Native.BringToFront(settingsForm);
            }
            catch (Exception err)
            {
                // The hotkey is pressed from a keyboard hook, so this must not throw
                // any further: a window that will not open is logged, not fatal.
                Log.Write("could not open the settings window: " + err.ToString());
            }
        }

        static void CloseSettings()
        {
            if (settingsForm != null && !settingsForm.IsDisposed) settingsForm.Close();
        }

        // ------------------------------------------------------------- screen

        static void Refresh()
        {
            // adminSurface: the lock screen is up over a PC that has already been
            // paid for, only because the owner pressed the key to type a password.
            // The clock keeps running behind it, so this is not a Free desktop.
            if (phase == Phase.Free && !adminSurface)
            {
                HideBlock();
                // The strip is topmost as well, so left alone it would be raised over
                // Settings on every tick. It comes back when the owner closes it.
                if (SettingsOpen) HideTimer();
                else ShowTimer();
                lastViewKey = "";
                return;
            }
            HideTimer();
            if (phase != Phase.Locked && !adminSurface)
            {
                lastViewKey = "";
                return;
            }
            if (blockForm == null || blockForm.IsDisposed) return;

            LockView view = new LockView();
            int left = remainingForDisplay();
            bool hasTime = left > 0;
            string machine = string.IsNullOrEmpty(machineName) ? Config.Hostname : machineName;

            view.ShopName = string.IsNullOrEmpty(Config.ShopName) ? Config.ProductName : Config.ShopName;
            view.Tagline = machine + "   -   version " + Config.Version;
            view.InsertMessage = Config.Get("InsertMessage", "INSERT COIN");
            view.Clock = Native.FormatClock(left);
            view.Tone = hasTime ? Color.FromArgb(120, 190, 255) : Color.FromArgb(255, 176, 32);
            // No blinking while time is banked: the customer already paid. A PC the
            // shop has not added is not a paying seat, so it asks for nothing. And
            // an admin surface over a paid PC must not ask for a coin either.
            view.Blink = !hasTime && !notEnrolled && !adminSurface;
            view.ShowInsert = !hasTime && !notEnrolled && !adminSurface;
            // Time in the bank with the meter stopped is exactly what this button is
            // for. Without it the screen told the customer to ask the counter to
            // press Start, and Start only sold more minutes.
            view.ShowUseTime = hasTime && !notEnrolled && !adminSurface;

            int autoOff = Config.GetInt("AutoOff", 0);
            if (adminSurface)
            {
                // The customer's time is still burning; say so instead of asking
                // for a coin the shop is not collecting right now.
                view.ClockCaption = hasTime ? "still running while you log in" : "no time left";
                view.Message = "The shop owner is logging in.\r\n" +
                               "Customer time keeps running until the password is accepted.";
            }
            else if (notEnrolled)
            {
                view.ClockCaption = "not on the shop list yet";
                view.Message = "This PC has not been added to the shop yet.\r\n" +
                               Native.Hotkey.Text + " opens the shop owner's box; a customer cannot start here.";
            }
            else if (hasTime)
            {
                view.ClockCaption = "time left, held for you";
                view.Message = "Your time is already paid for. Press USE MY TIME to start it.";
            }
            else
            {
                view.ClockCaption = autoOff > 0 ? "left to shutdown" : "no time bought";
                view.Message = ServerMode
                    ? "System is ready! Please insert coin, or ask the counter to add time."
                    : "System is ready! Please insert coin to start...";
                if (autoOff > 0)
                {
                    int waited = unchecked(Environment.TickCount - lockedSince) / 1000;
                    int untilOff = autoOff * 60 - waited;
                    if (untilOff < 0) untilOff = 0;
                    view.Message += "\r\nThis PC switches itself off in " + Native.FormatClock(untilOff) + ".";
                }
            }

            List<string> lines = RateBook.Lines(CurrentRates);
            view.Rates = string.Join("\r\n", lines.ToArray());
            view.ShowPriceList = lines.Count > 0;
            int perPeso = (int)Math.Round(RateBook.MinutesPerPeso(CurrentRates));
            view.RateHeadline = "1 Peso(s) = " + perPeso.ToString("000", CultureInfo.InvariantCulture) + " Minute(s)";
            view.StatusLine = ServerMode
                ? (serverOk ? "connected to " + Config.ServerUrl : "cannot reach the panel" +
                    (string.IsNullOrEmpty(lastError) ? "" : " (" + lastError + ")"))
                : "standalone - this PC keeps its own time";
            view.Footer = view.StatusLine + "   -   " + Native.Hotkey.Text + " for the shop owner";

            string key = view.Key;
            if (key == lastViewKey) return;
            lastViewKey = key;
            blockForm.Apply(view);
        }

        public static Snapshot Take()
        {
            Snapshot shot = new Snapshot();
            shot.Machine = string.IsNullOrEmpty(machineName) ? Config.Hostname : machineName;
            shot.Mode = ServerMode ? "connected" : "standalone";
            int left = remainingForDisplay();
            string clock = Native.FormatClock(left);
            switch (phase)
            {
                case Phase.Unregistered: shot.PhaseText = "not added to the shop yet"; break;
                case Phase.Admin: shot.PhaseText = "admin mode - customer time held at " + clock; break;
                case Phase.Locked: shot.PhaseText = left > 0 ? "locked - " + clock + " held" : "locked - no time left"; break;
                case Phase.Free: shot.PhaseText = "in use - " + clock + " left"; break;
                default: shot.PhaseText = serverOk ? "waiting for the panel" : "no connection to the panel"; break;
            }
            if (ServerMode && !serverOk && phase != Phase.Unknown) shot.PhaseText += "  (offline)";
            return shot;
        }
    }

    /// Shown on a desktop the shop has not added yet. Deliberately an ordinary
    /// window: an unenrolled PC is nobody's paying customer, and the technician
    /// still needs to be able to browse the panel to add it.
    public class NoticeForm : Form
    {
        readonly Label body = new Label();

        public NoticeForm()
        {
            Text = Config.ProductName + " agent";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(540, 268);
            BackColor = Color.FromArgb(17, 24, 41);

            Label heading = new Label();
            heading.Text = "AGENT INSTALLED";
            heading.Font = new Font("Segoe UI", 16f, FontStyle.Bold);
            heading.ForeColor = Color.FromArgb(255, 176, 32);
            heading.TextAlign = ContentAlignment.MiddleCenter;
            heading.SetBounds(0, 18, 540, 30);
            Controls.Add(heading);

            body.Font = new Font("Segoe UI", 10f);
            body.ForeColor = Color.White;
            body.SetBounds(24, 60, 492, 118);
            Controls.Add(body);

            Button retry = new Button();
            retry.Text = "Ask the panel again";
            retry.SetBounds(24, 188, 180, 38);
            retry.FlatStyle = FlatStyle.Flat;
            retry.BackColor = Color.FromArgb(36, 46, 70);
            retry.ForeColor = Color.White;
            retry.Click += delegate { Agent.ReconnectNow(); };
            Controls.Add(retry);

            Button open = new Button();
            open.Text = "Settings";
            open.SetBounds(214, 188, 120, 38);
            open.FlatStyle = FlatStyle.Flat;
            open.BackColor = Color.FromArgb(46, 58, 86);
            open.ForeColor = Color.White;
            open.Click += delegate { Agent.AdminRequested(); };
            Controls.Add(open);

            Button hide = new Button();
            hide.Text = "Minimize";
            hide.SetBounds(344, 188, 172, 38);
            hide.FlatStyle = FlatStyle.Flat;
            hide.BackColor = Color.FromArgb(30, 38, 58);
            hide.ForeColor = Color.FromArgb(150, 163, 188);
            hide.Click += delegate { WindowState = FormWindowState.Minimized; };
            Controls.Add(hide);
        }

        protected override void OnVisibleChanged(EventArgs e)
        {
            base.OnVisibleChanged(e);
            if (!Visible) return;
            string server = Config.ServerUrl;
            body.Text = "This PC has not been added to the shop yet.\r\n\r\n" +
                        "host  " + Config.Hostname + "\r\n" +
                        "mac   " + Config.MacAddress + "\r\n" +
                        "ip    " + Config.LocalIp + "\r\n" +
                        "panel " + (string.IsNullOrEmpty(server) ? "(not found on this network)" : server) +
                        "\r\n\r\nOpen the Pisonet page on the panel and press Add PC.";
        }
    }
}
