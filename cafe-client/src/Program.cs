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
        static void ReportFailure(string where, Exception problem)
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
            Agent.Init();
            Agent.Restore();
            Agent.Wake();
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
            Native.SetTaskManagerBlocked(false);
            Native.HideShellNoise(false);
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
        static bool promptOpen;
        static bool choiceOpen;
        static BlockForm blockForm;
        static TimerForm timerForm;
        static SettingsForm settingsForm;
        static NoticeForm noticeForm;

        static LocalMeter meter = new LocalMeter();
        static List<Rate> localRates = new List<Rate>();
        static string ratesFrom = "\u0000";
        static string panelRates = "";
        static string pendingPassword = "";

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
                if (meter.RemainingSeconds > 0)
                {
                    phase = Phase.Free;
                    ShowTimer();
                }
                else
                {
                    phase = Phase.Locked;
                    lockedSince = Environment.TickCount;
                    ShowBlock();
                }
                Log.Write("standalone start: " + meter.Describe());
                Refresh();
                Persist();
                return;
            }

            string saved = Config.Get("LastPhase", "");
            if (saved != "locked" && saved != "free") return;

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
            ShowBlock();
            Log.Write("restored cached state: " + left + "s left");
            Refresh();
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

        /// A good password. The panel already handed the desktop over (server mode
        /// verifies through /agent/unlock), so this only mirrors that here.
        public static void PanelUnlocked(Dictionary<string, object> state)
        {
            EnterAdmin(state);
        }

        /// A good local password: the machine is not handed over yet, the shop owner
        /// still has to choose.
        public static void PasswordAccepted(string password)
        {
            pendingPassword = password;
            promptOpen = false;
            ShowChoice();
        }

        public static void EnterAdmin(Dictionary<string, object> state)
        {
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

        public static void ChoiceUnlock()
        {
            string password = pendingPassword;
            pendingPassword = "";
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

        public static void ChoiceSettings()
        {
            pendingPassword = "";
            ShowSettings();
        }

        public static void ChoiceClosed()
        {
            choiceOpen = false;
            if (phase == Phase.Locked) { Native.PasswordMode = false; ShowBlock(); Refresh(); }
        }

        public static void EndAdmin(bool callPanel)
        {
            Native.CancelShutdown();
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

        public static void AdminRequested()
        {
            if (promptOpen || choiceOpen) return;
            if (phase == Phase.Admin || phase == Phase.Unregistered)
            {
                ShowSettings();
                return;
            }

            bool canAskLocal = AdminAuth.HasLocal;
            bool canAskPanel = ServerMode && Config.Token.Length > 0;
            if (canAskLocal || canAskPanel)
            {
                promptOpen = true;
                AdminPromptForm prompt = new AdminPromptForm();
                prompt.Show();
                Native.BringToFront(prompt);
                return;
            }

            // Neither a local hash nor a panel: nothing can be checked, so say that
            // instead of showing a password box that cannot possibly work.
            choiceOpen = true;
            AdminChoiceForm choice = new AdminChoiceForm(
                "No admin password is set on this PC yet.\r\nOpen Settings to set one.");
            choice.Show();
            Native.BringToFront(choice);
        }

        public static void PromptClosed()
        {
            promptOpen = false;
            if (phase == Phase.Locked && !choiceOpen) { Native.PasswordMode = false; ShowBlock(); Refresh(); }
        }

        static void ShowChoice()
        {
            choiceOpen = true;
            AdminChoiceForm choice = new AdminChoiceForm(
                ServerMode
                    ? "Hand the desktop over, or open the settings and leave the customer's lock up."
                    : "Hand the desktop over, or open the settings and leave the customer's lock up.");
            choice.Show();
            Native.BringToFront(choice);
        }

        public static void ReconnectNow()
        {
            lastError = "";
            Wake();
            Refresh();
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
            if (phase != Phase.Locked) Native.SetTaskManagerBlocked(false);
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

            Refresh();
            if (phase == Phase.Locked && blockForm != null && !blockForm.IsDisposed && !promptOpen && !choiceOpen && !SettingsOpen)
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
            if (blockForm == null || blockForm.IsDisposed)
            {
                blockForm = new BlockForm();
                blockForm.Show();
            }
            else if (!blockForm.Visible) blockForm.Show();
            Native.Swallow = true;
            if (Config.GetFlag("Guard", true))
            {
                Native.SetTaskManagerBlocked(true);
                Native.HideShellNoise(true);
            }
            Native.InstallHooks();
            Native.BringToFront(blockForm);
        }

        static void HideBlock()
        {
            Native.Swallow = false;
            Native.SetTaskManagerBlocked(false);
            Native.HideShellNoise(false);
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
                        Native.PasswordMode = false;
                        if (phase == Phase.Locked) { ShowBlock(); Refresh(); }
                    };
                }
                if (!settingsForm.Visible) settingsForm.Show();
                if (locked) Native.Swallow = false;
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
            if (phase == Phase.Free)
            {
                HideBlock();
                ShowTimer();
                lastViewKey = "";
                return;
            }
            HideTimer();
            if (phase != Phase.Locked)
            {
                lastViewKey = "";
                return;
            }
            if (blockForm == null || blockForm.IsDisposed) return;

            LockView view = new LockView();
            int left = remainingForDisplay();
            view.ShopName = Config.ShopName;
            view.InsertMessage = Config.Get("InsertMessage", "INSERT COIN");
            view.Machine = string.IsNullOrEmpty(machineName) ? Config.Hostname : machineName;
            view.Clock = left > 0 ? Native.FormatClock(left) : "";
            view.Tone = left > 0 ? Color.FromArgb(120, 190, 255) : Color.FromArgb(255, 176, 32);
            // No blinking while time is banked: the customer already paid.
            view.Blink = left <= 0;

            if (left > 0)
            {
                view.Message = "Your time is held. Ask the counter to press Start.";
            }
            else
            {
                view.Message = ServerMode
                    ? "Drop a coin in the slot, or ask the counter to add time."
                    : "Drop a coin in the slot to start playing.";
                int autoOff = Config.GetInt("AutoOff", 0);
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
            view.ShowRetry = ServerMode && !serverOk;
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
