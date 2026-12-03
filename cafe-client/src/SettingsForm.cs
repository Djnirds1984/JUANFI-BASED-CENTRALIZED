// Everything the shop changes, in one place: which mode the machine is in, the
// coins and the prices, what the blocker looks like, where updates come from and
// what has been sold. Closing it does not end the admin session - only Lock now,
// or a reboot, does that.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Threading;
using System.Windows.Forms;

namespace JuanFiCafe
{
    public class SettingsForm : Form
    {
        readonly Label statusLine = new Label();
        readonly Label detailLine = new Label();
        readonly Label probe = new Label();
        readonly TabControl tabs = new TabControl();

        // General
        readonly RadioButton modeStandalone = new RadioButton();
        readonly RadioButton modeServer = new RadioButton();
        readonly TextBox server = new TextBox();
        readonly NumericUpDown interval = new NumericUpDown();
        readonly NumericUpDown autoOff = new NumericUpDown();
        readonly NumericUpDown adminIdle = new NumericUpDown();
        readonly CheckBox autostart = new CheckBox();
        readonly CheckBox guard = new CheckBox();
        readonly CheckBox lockOnStart = new CheckBox();
        readonly ComboBox hotkey = new ComboBox();
        readonly TextBox newPassword = new TextBox();
        readonly TextBox confirmPassword = new TextBox();
        readonly Label passwordState = new Label();

        // Registration. The token used to live only in config.ini and in a detail
        // line that said "token not registered", which told an owner nothing they
        // could act on, so it gets a tab of its own - first, so opening Settings
        // shows whether this PC is registered before anything else.
        readonly Label registrationState = new Label();
        readonly TextBox tokenBox = new TextBox();
        bool tokenEdited;

        // Coin
        readonly ComboBox ports = new ComboBox();
        readonly ComboBox coinSource = new ComboBox();
        readonly ComboBox coinPin = new ComboBox();
        readonly ComboBox coinEdge = new ComboBox();
        readonly NumericUpDown baud = new NumericUpDown();
        readonly NumericUpDown coinValue = new NumericUpDown();
        readonly TextBox coinPulse = new TextBox();
        readonly NumericUpDown debounce = new NumericUpDown();
        readonly Label coinLive = new Label();
        readonly Button coinTest = new Button();

        // Rates
        readonly TextBox rates = new TextBox();
        readonly Label ratePreview = new Label();

        // Display
        readonly TextBox shopName = new TextBox();
        readonly TextBox insertMessage = new TextBox();
        readonly TextBox wallpaper = new TextBox();
        readonly ComboBox timerSide = new ComboBox();
        readonly NumericUpDown timerTop = new NumericUpDown();

        // Updates
        readonly Label updateState = new Label();
        readonly CheckBox autoUpdate = new CheckBox();

        // Sales
        readonly TextBox salesBox = new TextBox();
        readonly Label salesToday = new Label();

        readonly System.Windows.Forms.Timer refresh = new System.Windows.Forms.Timer();
        bool revealed;

        static readonly Color Page = Color.FromArgb(17, 24, 41);
        static readonly Color Field = Color.FromArgb(26, 34, 54);
        static readonly Color Dim = Color.FromArgb(150, 163, 188);
        static readonly Color Accent = Color.FromArgb(255, 176, 32);

        public SettingsForm()
        {
            Text = Config.ProductName + " - shop owner";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(680, 684);
            BackColor = Page;
            TopMost = true;

            Font face = new Font("Segoe UI", 10f);
            Font bold = new Font("Segoe UI", 13f, FontStyle.Bold);

            Label heading = Make("ADMIN MODE", bold, Accent, 0, 12, 680, 28);
            heading.TextAlign = ContentAlignment.MiddleCenter;
            Controls.Add(heading);

            statusLine.SetBounds(24, 42, 632, 24);
            statusLine.Font = face;
            statusLine.ForeColor = Color.White;
            Controls.Add(statusLine);

            detailLine.SetBounds(24, 66, 632, 40);
            detailLine.Font = new Font("Segoe UI", 9f);
            detailLine.ForeColor = Dim;
            Controls.Add(detailLine);

            tabs.SetBounds(16, 110, 648, 428);
            tabs.Font = new Font("Segoe UI", 9.5f);
            Controls.Add(tabs);
            BuildPanel(face);
            BuildGeneral(face);
            BuildCoin(face);
            BuildRates(face);
            BuildDisplay(face);
            BuildUpdates(face);
            BuildSales(face);

            // The way out. Everything above edits the timer and hands the PC back
            // locked; this ends the timer, for an owner who wants the PC to be a
            // plain PC again - or who is shut out of their own desktop.
            Controls.Add(Make("Locked out of this PC?", bold, Accent, 20, 546, 310, 26));
            Button free = MakeButton("Free this PC - stop the timer", 336, 542, 324, 34);
            free.BackColor = Color.FromArgb(150, 40, 40);
            free.ForeColor = Color.White;
            free.Click += delegate { FreeThisPc(); };
            Controls.Add(free);

            int by = 596;
            Button save = MakeButton("Save", 20, by, 120, 38);
            save.BackColor = Color.FromArgb(36, 46, 70);
            save.ForeColor = Color.White;
            save.Click += delegate { Save(false); };
            Controls.Add(save);

            Button locknow = MakeButton("Lock now & hand back", 150, by, 190, 38);
            locknow.BackColor = Color.FromArgb(122, 32, 32);
            locknow.ForeColor = Color.White;
            locknow.Click += delegate { Save(true); Close(); Agent.EndAdmin(true); };
            Controls.Add(locknow);

            Button reboot = MakeButton("Restart PC", 350, by, 105, 38);
            reboot.BackColor = Color.FromArgb(46, 58, 86);
            reboot.ForeColor = Color.White;
            reboot.Click += delegate
            {
                DialogResult answer = MessageBox.Show(this,
                    "Restart now? The agent comes back on boot and this machine drops out of admin mode.",
                    "Restart", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                if (answer == DialogResult.Yes) Native.Reboot("Pisonet admin restart");
            };
            Controls.Add(reboot);

            Button close = MakeButton("Close", 465, by, 100, 38);
            close.BackColor = Color.FromArgb(30, 38, 58);
            close.ForeColor = Dim;
            close.Click += delegate { Close(); };
            Controls.Add(close);

            Button reveal = MakeButton("Show ID", 575, by, 85, 38);
            reveal.ForeColor = Dim;
            reveal.BackColor = Page;
            reveal.Click += delegate
            {
                revealed = !revealed;
                reveal.Text = revealed ? "Hide ID" : "Show ID";
                RefreshInfo();
            };
            Controls.Add(reveal);

            probe.SetBounds(20, 644, 640, 26);
            probe.Font = new Font("Segoe UI", 9f);
            probe.ForeColor = Dim;
            Controls.Add(probe);

            refresh.Interval = 1000;
            refresh.Tick += delegate { RefreshInfo(); };
            refresh.Start();
        }

        // ------------------------------------------------------------- free it

        /// Says exactly what will be undone before it does it, because the owner
        /// pressing this is often already shut out and cannot afford a surprise.
        void FreeThisPc()
        {
            DialogResult answer = MessageBox.Show(this,
                "Stop the timer and hand this whole desktop back?\r\n\r\n" +
                "- the lock screen and the timer strip close at once\r\n" +
                "- Task Manager, the desktop icons and the admin key are released\r\n" +
                "- the timer stops until this PC restarts; start-up settings are left as they are\r\n\r\n" +
                "Start it again with the Start menu shortcut, or by running the agent.",
                "Free this PC", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
            if (answer != DialogResult.Yes) return;
            Agent.LeaveForDesktop();
        }

        // -------------------------------------------------------- registration

        void BuildPanel(Font face)
        {
            TabPage page = NewPage("Registration");

            registrationState.SetBounds(24, 18, 590, 80);
            registrationState.AutoSize = false;
            registrationState.Font = new Font("Segoe UI", 13f, FontStyle.Bold);
            registrationState.ForeColor = Accent;
            page.Controls.Add(registrationState);

            page.Controls.Add(Make("Machine token (the panel hands this out; it is not a password)", face, Dim, 16, 108, 520, 22));
            tokenBox.SetBounds(24, 132, 580, 26);
            tokenBox.Font = new Font("Consolas", 9.5f);
            tokenBox.BackColor = Field;
            tokenBox.ForeColor = Color.White;
            tokenBox.BorderStyle = BorderStyle.FixedSingle;
            tokenBox.TextChanged += delegate { tokenEdited = tokenBox.Text.Trim() != Config.Token; };
            page.Controls.Add(tokenBox);

            Button claim = MakeButton("Claim now", 24, 170, 150, 36);
            claim.BackColor = Color.FromArgb(36, 46, 70);
            claim.ForeColor = Color.White;
            claim.Click += delegate { ClaimNow(); };
            page.Controls.Add(claim);

            Button useTyped = MakeButton("Use the token above", 182, 170, 180, 36);
            useTyped.BackColor = Page;
            useTyped.ForeColor = Dim;
            useTyped.Click += delegate { UseTypedToken(); };
            page.Controls.Add(useTyped);

            Label help = Make(
                "Claim now asks the panel for this PC's token and keeps whatever comes back - nothing has to be typed. " +
                "The answer appears at the bottom of this window.\r\n\r\n" +
                "If it says the panel does not know this PC, add it on the Pisonet page with Add PC, using the name and " +
                "MAC shown at the top, then press Claim now again. Typing the token the panel shows (the row's ... menu, " +
                "Show machine token) and pressing Use the token above is the manual way in.",
                new Font("Segoe UI", 9f), Dim, 20, 222, 600, 130);
            help.AutoSize = false;
            page.Controls.Add(help);
        }

        /// Reports what the panel said in words, because "not registered" alone left
        /// an owner guessing whether the problem was the PC, the network or the shop.
        void ClaimNow()
        {
            Cursor = Cursors.WaitCursor;
            try
            {
                probe.Text = "Asking the panel...";
                probe.ForeColor = Dim;
                string answer = Agent.ClaimToken();
                probe.Text = answer;
                probe.ForeColor = Config.Token.Length > 0 ? Accent : Color.FromArgb(255, 120, 120);
                if (Config.Token.Length > 0) Agent.ApplyConfigChanges();
                tokenEdited = false;
                RefreshInfo();
            }
            finally
            {
                Cursor = Cursors.Default;
            }
        }

        void UseTypedToken()
        {
            string typed = tokenBox.Text.Trim();
            if (typed.Length == 0)
            {
                probe.Text = "Paste the panel's token into the box first.";
                probe.ForeColor = Color.FromArgb(255, 120, 120);
                return;
            }
            Config.Token = typed;
            Config.Save();
            Log.Write("token typed in from the settings window");
            Agent.ApplyConfigChanges();
            tokenEdited = false;
            probe.Text = "Token saved. The panel now knows this PC.";
            probe.ForeColor = Accent;
            RefreshInfo();
        }

        // ------------------------------------------------------------- general

        void BuildGeneral(Font face)
        {
            TabPage page = NewPage("General");

            page.Controls.Add(Make("How this PC is run", face, Dim, 16, 12, 300, 22));
            modeStandalone.Text = "Standalone - this PC keeps its own prices and time";
            modeStandalone.ForeColor = Color.White;
            modeStandalone.Font = face;
            modeStandalone.SetBounds(24, 36, 560, 24);
            page.Controls.Add(modeStandalone);
            modeServer.Text = "Connected - a panel sells the time and keeps the books";
            modeServer.ForeColor = Color.White;
            modeServer.Font = face;
            modeServer.SetBounds(24, 60, 560, 24);
            page.Controls.Add(modeServer);

            page.Controls.Add(Make("Panel address (blank = find on the LAN)", face, Dim, 16, 94, 320, 22));
            server.SetBounds(24, 116, 380, 26);
            server.Font = face;
            page.Controls.Add(server);
            Button find = MakeButton("Find on LAN", 414, 114, 110, 30);
            find.Click += delegate { FindPanel(); };
            page.Controls.Add(find);

            AddField(page, "Heartbeat seconds (3-60)", interval, 160, Config.GetInt("Interval", 3), 1, 60);
            AddField(page, "Auto-off after expiry (min, 0 = never)", autoOff, 194, Config.GetInt("AutoOff", 0), 0, 240);
            AddField(page, "Re-lock when idle in admin mode (min)", adminIdle, 228, Config.GetInt("AdminIdle", 0), 0, 240);

            page.Controls.Add(Make("Admin hotkey", face, Dim, 16, 268, 240, 22));
            hotkey.SetBounds(264, 266, 140, 26);
            hotkey.DropDownStyle = ComboBoxStyle.DropDown;
            hotkey.Font = face;
            hotkey.Items.AddRange(new object[] { "Ctrl+Alt+F12", "Ctrl+Alt+F11", "Ctrl+Shift+F12", "Ctrl+Alt+M" });
            page.Controls.Add(hotkey);

            autostart.Text = "Start with Windows";
            autostart.ForeColor = Color.White;
            autostart.Font = face;
            autostart.SetBounds(430, 266, 190, 24);
            page.Controls.Add(autostart);

            guard.Text = "Block Task Manager while locked";
            guard.ForeColor = Color.White;
            guard.Font = face;
            guard.SetBounds(24, 300, 280, 24);
            page.Controls.Add(guard);

            // What the setup turns on: the overlay is up from the first second,
            // even on a panel PC the shop has not added yet.
            lockOnStart.Text = "Lock this PC at startup";
            lockOnStart.ForeColor = Color.White;
            lockOnStart.Font = face;
            lockOnStart.SetBounds(316, 300, 250, 24);
            page.Controls.Add(lockOnStart);

            page.Controls.Add(Make("Admin password on this PC", face, Dim, 16, 334, 300, 22));
            newPassword.SetBounds(24, 356, 180, 26);
            newPassword.UseSystemPasswordChar = true;
            newPassword.Font = face;
            page.Controls.Add(newPassword);
            confirmPassword.SetBounds(212, 356, 180, 26);
            confirmPassword.UseSystemPasswordChar = true;
            confirmPassword.Font = face;
            page.Controls.Add(confirmPassword);
            Button setPassword = MakeButton("Set", 400, 354, 60, 30);
            setPassword.Click += delegate { SavePassword(); };
            page.Controls.Add(setPassword);
            Button clearPassword = MakeButton("Clear", 466, 354, 62, 30);
            clearPassword.Click += delegate
            {
                AdminAuth.SetPassword("");
                passwordState.Text = "Password cleared - the panel decides again.";
                passwordState.ForeColor = Accent;
                Agent.ApplyConfigChanges();
            };
            page.Controls.Add(clearPassword);

            passwordState.SetBounds(24, 388, 560, 22);
            passwordState.Font = new Font("Segoe UI", 9f);
            passwordState.ForeColor = Dim;
            page.Controls.Add(passwordState);
        }

        // ---------------------------------------------------------------- coin

        void BuildCoin(Font face)
        {
            TabPage page = NewPage("Coin");

            page.Controls.Add(Make("Acceptor port (blank = no coin slot)", face, Dim, 16, 12, 320, 22));
            ports.SetBounds(24, 34, 160, 26);
            ports.DropDownStyle = ComboBoxStyle.DropDown;
            ports.Font = face;
            page.Controls.Add(ports);
            Button scan = MakeButton("Refresh", 192, 32, 90, 30);
            scan.Click += delegate { FillPorts(); };
            page.Controls.Add(scan);

            AddField(page, "Baud", baud, 72, Config.GetInt("CoinBaud", 9600), 300, 115200);
            AddField(page, "Pesos per pulse", coinValue, 106, Config.GetInt("CoinValue", 1), 1, 100);
            AddField(page, "Ignore repeats within (ms)", debounce, 140, Config.GetInt("CoinDebounceMs", 80), 0, 2000);

            // Where the coin pulse comes from. A USB adapter sends a byte per coin;
            // the motherboard's own COM port has no data bytes in a pulse wire, only
            // the modem control pins, so those are offered by name and pin number.
            page.Controls.Add(Make("How a coin arrives", face, Dim, 16, 180, 240, 22));
            coinSource.SetBounds(264, 178, 280, 26);
            coinSource.DropDownStyle = ComboBoxStyle.DropDownList;
            coinSource.Items.AddRange(new object[] { "USB serial (adapter, NodeMCU)", "COM port pin (motherboard)" });
            coinSource.Font = face;
            page.Controls.Add(coinSource);

            page.Controls.Add(Make("Pulse pin (ground is pin 5)", face, Dim, 16, 210, 240, 22));
            coinPin.SetBounds(264, 208, 230, 26);
            coinPin.DropDownStyle = ComboBoxStyle.DropDownList;
            coinPin.Items.AddRange(new object[] { "DSR - pin 6", "CTS - pin 8", "DCD - pin 1", "RI - pin 9" });
            coinPin.Font = face;
            page.Controls.Add(coinPin);

            page.Controls.Add(Make("Which edge is a coin", face, Dim, 16, 240, 240, 22));
            coinEdge.SetBounds(264, 238, 230, 26);
            coinEdge.DropDownStyle = ComboBoxStyle.DropDownList;
            coinEdge.Items.AddRange(new object[] { "falling (pulse pulls low)", "rising", "either" });
            coinEdge.Font = face;
            page.Controls.Add(coinEdge);

            page.Controls.Add(Make("Pulse byte 1-255 (data mode)", face, Dim, 16, 270, 240, 22));
            coinPulse.SetBounds(264, 268, 140, 26);
            coinPulse.Font = face;
            page.Controls.Add(coinPulse);

            coinTest.SetBounds(24, 302, 150, 32);
            coinTest.FlatStyle = FlatStyle.Flat;
            coinTest.ForeColor = Color.White;
            coinTest.BackColor = Color.FromArgb(36, 46, 70);
            coinTest.Click += delegate { ToggleTest(); };
            page.Controls.Add(coinTest);

            // A USB adapter and a NodeMCU both send one byte per coin, so the
            // byte to match is the number the board's page shows; a motherboard
            // pin has no data at all, only the line level.
            Label coinHint = Make("USB serial: put the byte the adapter or NodeMCU sends into Pulse byte. " +
                                  "COM port pin: the pulse wire sits on the chosen pin and the live line shows it. " +
                                  "Save, then Test - a coin must move the counter.",
                                  new Font("Segoe UI", 8.5f), Dim, 184, 298, 430, 44);
            coinHint.AutoSize = false;
            page.Controls.Add(coinHint);

            coinLive.SetBounds(24, 348, 580, 54);
            coinLive.Font = new Font("Segoe UI", 9f);
            coinLive.ForeColor = Dim;
            page.Controls.Add(coinLive);
        }

        // --------------------------------------------------------------- rates

        void BuildRates(Font face)
        {
            TabPage page = NewPage("Rates");
            page.Controls.Add(Make("One rate per line:  label#minutes#amount", face, Dim, 16, 12, 400, 22));
            rates.SetBounds(24, 36, 560, 240);
            rates.Multiline = true;
            rates.ScrollBars = ScrollBars.Vertical;
            rates.Font = new Font("Consolas", 10f);
            rates.AcceptsReturn = true;
            page.Controls.Add(rates);

            ratePreview.SetBounds(24, 288, 580, 60);
            ratePreview.Font = new Font("Segoe UI", 9f);
            ratePreview.ForeColor = Dim;
            page.Controls.Add(ratePreview);

            page.Controls.Add(Make("The first rate sets what one peso buys from the coin slot (for example 15#15#10 is 1.5 minutes a peso). " +
                                   "The whole list is what the blocker shows the customer, and what the panel shows as quick-add buttons when this PC is connected.",
                                   new Font("Segoe UI", 8.5f), Dim, 16, 330, 596, 60));
        }

        // ------------------------------------------------------------- display

        void BuildDisplay(Font face)
        {
            TabPage page = NewPage("Display");
            page.Controls.Add(Make("Shop name on the blocker", face, Dim, 16, 12, 300, 22));
            shopName.SetBounds(24, 34, 300, 26);
            shopName.Font = face;
            page.Controls.Add(shopName);

            page.Controls.Add(Make("Flashing message", face, Dim, 16, 70, 300, 22));
            insertMessage.SetBounds(24, 92, 300, 26);
            insertMessage.Font = face;
            page.Controls.Add(insertMessage);

            page.Controls.Add(Make("Wallpaper picture (jpg/png)", face, Dim, 16, 128, 300, 22));
            wallpaper.SetBounds(24, 150, 420, 26);
            wallpaper.Font = face;
            page.Controls.Add(wallpaper);
            Button browse = MakeButton("Browse", 454, 148, 90, 30);
            browse.Click += delegate { BrowseWallpaper(); };
            page.Controls.Add(browse);

            page.Controls.Add(Make("Timer strip side", face, Dim, 16, 190, 200, 22));
            timerSide.SetBounds(224, 188, 110, 26);
            timerSide.DropDownStyle = ComboBoxStyle.DropDownList;
            timerSide.Items.AddRange(new object[] { "left", "right" });
            timerSide.Font = face;
            page.Controls.Add(timerSide);

            AddField(page, "Timer strip height (%)", timerTop, 224, Config.GetInt("TimerTop", 45), 0, 100);

            page.Controls.Add(Make("The blocker covers every screen with the picture above, dimmed, and INSERT COIN flashes until money arrives. " +
                                   "While time is running the timer strip stays on the chose side and can be dragged to a better spot; " +
                                   "the position is remembered.",
                                   new Font("Segoe UI", 8.5f), Dim, 16, 272, 596, 70));
        }

        // ------------------------------------------------------------- updates

        void BuildUpdates(Font face)
        {
            TabPage page = NewPage("Updates");
            updateState.SetBounds(24, 20, 580, 80);
            updateState.Font = new Font("Segoe UI", 9.5f);
            updateState.ForeColor = Dim;
            page.Controls.Add(updateState);

            Button check = MakeButton("Check now", 24, 108, 140, 36);
            check.BackColor = Color.FromArgb(36, 46, 70);
            check.ForeColor = Color.White;
            check.Click += delegate { CheckUpdates(); };
            page.Controls.Add(check);

            autoUpdate.Text = "Check for updates every 6 hours";
            autoUpdate.ForeColor = Color.White;
            autoUpdate.Font = face;
            autoUpdate.SetBounds(24, 158, 400, 24);
            page.Controls.Add(autoUpdate);

            page.Controls.Add(Make("The address on the General tab is used, so this works in both modes: a standalone shop only needs the panel " +
                                   "to collect updates from. A new build is verified against the panel's sha256 before it is applied, " +
                                   "and the old program is replaced only after the download checks out.",
                                   new Font("Segoe UI", 8.5f), Dim, 16, 200, 596, 80));
        }

        // --------------------------------------------------------------- sales

        void BuildSales(Font face)
        {
            TabPage page = NewPage("Sales");
            salesToday.SetBounds(24, 12, 580, 26);
            salesToday.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            salesToday.ForeColor = Color.White;
            page.Controls.Add(salesToday);

            salesBox.SetBounds(24, 46, 580, 190);
            salesBox.Multiline = true;
            salesBox.ReadOnly = true;
            salesBox.ScrollBars = ScrollBars.Both;
            salesBox.WordWrap = false;
            salesBox.Font = new Font("Consolas", 8.5f);
            salesBox.BackColor = Field;
            salesBox.ForeColor = Color.White;
            page.Controls.Add(salesBox);

            Button folders = MakeButton("Open the folder", 24, 248, 150, 32);
            folders.Click += delegate
            {
                try { System.Diagnostics.Process.Start("explorer.exe", "\"" + Config.Dir + "\""); } catch { }
            };
            page.Controls.Add(folders);

            page.Controls.Add(Make("sales.csv is the shop's own book: one row per coin and per admin action, never sent anywhere. " +
                                   "A connected machine also has its sales on the panel.",
                                   new Font("Segoe UI", 8.5f), Dim, 16, 292, 596, 50));
        }

        // -------------------------------------------------------------- helpers

        TabPage NewPage(string title)
        {
            TabPage page = new TabPage(title);
            page.BackColor = Page;
            page.ForeColor = Color.White;
            tabs.TabPages.Add(page);
            return page;
        }

        void AddField(TabPage page, string text, NumericUpDown box, int top, int value, int min, int max)
        {
            page.Controls.Add(Make(text, new Font("Segoe UI", 10f), Dim, 16, top + 4, 420, 24));
            box.SetBounds(500, top, 90, 26);
            box.Minimum = min;
            box.Maximum = max;
            box.Value = Math.Min(max, Math.Max(min, value));
            box.Font = new Font("Segoe UI", 10f);
            page.Controls.Add(box);
        }

        static Label Make(string text, Font font, Color color, int x, int y, int w, int h)
        {
            Label label = new Label();
            label.Text = text;
            label.Font = font;
            label.ForeColor = color;
            label.SetBounds(x, y, w, h);
            return label;
        }

        static Button MakeButton(string text, int x, int y, int w, int h)
        {
            Button button = new Button();
            button.Text = text;
            button.SetBounds(x, y, w, h);
            button.FlatStyle = FlatStyle.Flat;
            button.Font = new Font("Segoe UI", 9.5f);
            return button;
        }

        // ---------------------------------------------------------------- load

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            server.Text = Config.ServerUrl;
            bool connected = Config.ServerMode;
            modeServer.Checked = connected;
            modeStandalone.Checked = !connected;

            interval.Value = Clamp(interval, Config.GetInt("Interval", 3));
            autoOff.Value = Clamp(autoOff, Config.GetInt("AutoOff", 0));
            adminIdle.Value = Clamp(adminIdle, Config.GetInt("AdminIdle", 0));
            autostart.Checked = Config.GetFlag("AutoStart", true);
            guard.Checked = Config.GetFlag("Guard", true);
            lockOnStart.Checked = Config.GetFlag("LockOnStart", true);
            hotkey.Text = Native.Hotkey.Text;

            FillPorts();
            ports.Text = Config.Get("CoinPort", "");
            baud.Value = Clamp(baud, Config.GetInt("CoinBaud", 9600));
            coinValue.Value = Clamp(coinValue, (int)Config.CoinValue);
            coinPulse.Text = Config.Get("CoinPulse", "any");
            coinSource.SelectedIndex = CoinSerial.PinMode ? 1 : 0;
            coinPin.SelectedIndex = PinIndex(Config.Get("CoinPin", CoinSerial.PinDsr));
            coinEdge.SelectedIndex = EdgeIndex(Config.Get("CoinEdge", "fall"));
            debounce.Value = Clamp(debounce, Config.GetInt("CoinDebounceMs", 80));

            rates.Text = Config.Get("Rates", "").Replace("|", Environment.NewLine);
            shopName.Text = Config.ShopName;
            insertMessage.Text = Config.Get("InsertMessage", "INSERT COIN");
            wallpaper.Text = Config.Get("Wallpaper", "");
            timerSide.Text = Config.Get("TimerSide", "right");
            timerTop.Value = Clamp(timerTop, Config.GetInt("TimerTop", 45));

            autoUpdate.Checked = Config.GetFlag("AutoUpdate", false);
            updateState.Text = "This PC runs " + Config.Version + ".\r\n" +
                               "Update source: " + (Config.ServerUrl.Length > 0 ? Config.ServerUrl : "(no panel address set)");

            RefreshInfo();
            PreviewRates();
        }

        static int PinIndex(string pin)
        {
            pin = (pin ?? "").Trim().ToLowerInvariant();
            if (pin == CoinSerial.PinCts) return 1;
            if (pin == CoinSerial.PinDcd) return 2;
            if (pin == CoinSerial.PinRi) return 3;
            return 0;
        }

        static string PinCode(int index)
        {
            if (index == 1) return CoinSerial.PinCts;
            if (index == 2) return CoinSerial.PinDcd;
            if (index == 3) return CoinSerial.PinRi;
            return CoinSerial.PinDsr;
        }

        static int EdgeIndex(string edge)
        {
            edge = (edge ?? "").Trim().ToLowerInvariant();
            if (edge == "rise") return 1;
            if (edge == "both") return 2;
            return 0;
        }

        static string EdgeCode(int index)
        {
            if (index == 1) return "rise";
            if (index == 2) return "both";
            return "fall";
        }

        /// Writes what the Coin tab is showing into config, so Save and Test agree.
        void StoreCoinSettings()
        {
            Config.Set("CoinPort", ports.Text.Trim());
            Config.Set("CoinBaud", ((int)baud.Value).ToString(CultureInfo.InvariantCulture));
            Config.Set("CoinValue", ((int)coinValue.Value).ToString(CultureInfo.InvariantCulture));
            Config.Set("CoinPulse", coinPulse.Text.Trim());
            Config.Set("CoinDebounceMs", ((int)debounce.Value).ToString(CultureInfo.InvariantCulture));
            Config.Set("CoinSource", coinSource.SelectedIndex == 1 ? "pin" : "byte");
            Config.Set("CoinPin", PinCode(coinPin.SelectedIndex));
            Config.Set("CoinEdge", EdgeCode(coinEdge.SelectedIndex));
        }

        static decimal Clamp(NumericUpDown box, int value)
        {
            if (value < (int)box.Minimum) return box.Minimum;
            if (value > (int)box.Maximum) return box.Maximum;
            return value;
        }

        void FillPorts()
        {
            string chosen = ports.Text;
            ports.Items.Clear();
            ports.Items.Add(""); // an empty entry is "no coin slot"
            foreach (string name in CoinSerial.Ports()) ports.Items.Add(name);
            ports.Text = chosen;
        }

        void RefreshInfo()
        {
            Snapshot shot = Agent.Take();
            statusLine.Text = shot.Machine + "  -  " + shot.PhaseText;
            string token = Config.Token;
            if (token.Length > 0 && !revealed)
            {
                token = token.Length > 12
                    ? token.Substring(0, 6) + "..." + token.Substring(token.Length - 4)
                    : "set";
            }
            detailLine.Text = "host " + Config.Hostname + "    mac " + Config.MacAddress + "    ip " + Config.LocalIp +
                              "\r\nmode " + (Config.ServerMode ? "connected to a panel" : "standalone") +
                              "    agent " + Config.Version +
                              "    token " + (string.IsNullOrEmpty(token) ? "none - see the Registration tab" : token);

            // The tab, not the detail line, is where an owner finds out whether the
            // panel has this PC: it says which of the two things is missing.
            if (!Config.ServerMode)
            {
                registrationState.ForeColor = Dim;
                registrationState.Text = "STANDALONE\r\nThis PC keeps its own prices; there is no panel to register with.";
            }
            else if (Config.Token.Length > 0)
            {
                registrationState.ForeColor = Color.FromArgb(120, 220, 150);
                registrationState.Text = "REGISTERED\r\nThe panel knows this PC and can sell it time from the Pisonet page.";
            }
            else
            {
                registrationState.ForeColor = Accent;
                registrationState.Text = "NOT REGISTERED YET\r\nNo token here. Add this PC on the Pisonet page, or press Claim now.";
            }
            if (!tokenEdited && tokenBox.Text != Config.Token) tokenBox.Text = Config.Token;

            passwordState.Text = "Password " + AdminAuth.Describe +
                                 (Config.ServerMode ? "; the panel's password is the fallback." : ".");

            coinLive.Text = CoinSerial.Status + "\r\n" +
                            "test pulses " + Interlocked.Read(ref CoinSerial.TestPulses).ToString(CultureInfo.InvariantCulture) +
                            "  =  " + Rate.Money(CoinSerial.TestPesos) +
                            "    (total since install " + Interlocked.Read(ref CoinSerial.TotalPulses).ToString(CultureInfo.InvariantCulture) + ")\r\n" +
                            (Config.ServerMode ? "Coins are sent to the panel; unsent ones wait in coins.jsonl (" +
                                                 CoinSpool.PendingCount.ToString(CultureInfo.InvariantCulture) + ")."
                                               : "Coins buy minutes on this PC at " +
                                                 RateBook.MinutesPerPeso(CurrentRates()).ToString("0.##", CultureInfo.InvariantCulture) + " min per peso.");

            if (tabs.SelectedTab != null && tabs.SelectedTab.Text == "Sales")
            {
                List<string> tail = Sales.Tail(18);
                salesBox.Text = string.Join("\r\n", tail.ToArray());
                salesBox.SelectionStart = salesBox.Text.Length;
                salesToday.Text = "Today: " + Rate.Money(Sales.Today()) + "   (sales.csv in " + Config.Dir + ")";
            }
        }

        List<Rate> CurrentRates()
        {
            return RateBook.Parse(rates.Text.Replace("\r\n", "|").Replace("\n", "|"));
        }

        void PreviewRates()
        {
            List<Rate> list = CurrentRates();
            if (list.Count == 0)
            {
                ratePreview.Text = "No usable rates. The coin slot falls back to " + RateBook.FallbackMinutesPerPeso + " minutes per peso.";
                ratePreview.ForeColor = Color.FromArgb(255, 196, 120);
                return;
            }
            ratePreview.ForeColor = Dim;
            ratePreview.Text = "1 peso buys " + RateBook.MinutesPerPeso(list).ToString("0.##", CultureInfo.InvariantCulture) +
                               " minutes.  The blocker shows: " + string.Join("   ", RateBook.Lines(list).ToArray());
        }

        // -------------------------------------------------------------- actions

        void FindPanel()
        {
            probe.Text = "Shouting on the LAN...";
            probe.ForeColor = Dim;
            Thread worker = new Thread(delegate()
            {
                string found = PanelClient.Discover();
                try
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        if (string.IsNullOrEmpty(found))
                        {
                            probe.Text = "No panel answered on UDP " + PanelClient.DiscoveryPort + ".";
                            probe.ForeColor = Color.FromArgb(255, 106, 106);
                            return;
                        }
                        server.Text = found;
                        modeServer.Checked = true;
                        probe.Text = "Found " + found;
                        probe.ForeColor = Color.FromArgb(120, 220, 150);
                    });
                }
                catch { }
            });
            worker.IsBackground = true;
            worker.Start();
        }

        void BrowseWallpaper()
        {
            using (OpenFileDialog dialog = new OpenFileDialog())
            {
                dialog.Title = "Choose the blocker wallpaper";
                dialog.Filter = "Pictures|*.jpg;*.jpeg;*.png;*.bmp|All files|*.*";
                if (dialog.ShowDialog(this) != DialogResult.OK) return;
                wallpaper.Text = dialog.FileName;
            }
        }

        void SavePassword()
        {
            string first = newPassword.Text;
            string second = confirmPassword.Text;
            if (first.Length == 0) { passwordState.Text = "Type the new password twice."; passwordState.ForeColor = Accent; return; }
            if (first != second) { passwordState.Text = "The two boxes do not match."; passwordState.ForeColor = Accent; return; }
            if (first.Length < 4) { passwordState.Text = "At least 4 characters, please."; passwordState.ForeColor = Accent; return; }
            AdminAuth.SetPassword(first);
            newPassword.Text = "";
            confirmPassword.Text = "";
            passwordState.Text = "Password saved on this PC (" + AdminAuth.Strength(first) + ").";
            passwordState.ForeColor = Color.FromArgb(120, 220, 150);
            Agent.ApplyConfigChanges();
        }

        void ToggleTest()
        {
            if (CoinSerial.Running)
            {
                CoinSerial.Stop();
                coinTest.Text = "Test acceptor";
                probe.Text = "Console stopped.";
                probe.ForeColor = Dim;
                return;
            }
            // Test the port in the boxes, not the saved one: a technician is
            // proving a wire, and should not have to save a half-finished setup.
            StoreCoinSettings();
            CoinSerial.ResetTestCounter();
            CoinSerial.Start();
            coinTest.Text = "Stop test";
            probe.Text = CoinSerial.PinMode
                ? "Listening on " + ports.Text + " " + CoinSerial.PinLabel(CoinSerial.Pin()) +
                  " - a coin (or shorting the wire to pin 5) must move the counter."
                : "Listening for coins on " + ports.Text + " - drop one in.";
            probe.ForeColor = Accent;
        }

        void CheckUpdates()
        {
            string url = server.Text.Trim();
            if (url.Length == 0) { updateState.Text = "Type the panel address on the General tab first."; return; }
            updateState.Text = "Asking " + url + " what the newest build is...";
            // The owner is taken here, on the UI thread. Resolving it inside the
            // worker is what once handed Windows a MessageBox parented to another
            // thread's window - and "Error creating window handle" with it.
            SettingsForm owner = this;
            Thread worker = new Thread(delegate()
            {
                string report = UpdateClient.CheckAndOffer(url, owner);
                try
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        updateState.Text = report;
                    });
                }
                catch { }
            });
            worker.IsBackground = true;
            worker.Start();
        }

        // ----------------------------------------------------------------- save

        void Save(bool quiet)
        {
            string url = server.Text.Trim().TrimEnd('/');
            if (url.Length > 0 && !url.StartsWith("http://") && !url.StartsWith("https://")) url = "http://" + url;
            Config.Set("Server", url);
            Config.Set("Mode", modeServer.Checked ? "server" : "standalone");
            Config.Set("Interval", ((int)interval.Value).ToString(CultureInfo.InvariantCulture));
            Config.Set("AutoOff", ((int)autoOff.Value).ToString(CultureInfo.InvariantCulture));
            Config.Set("AdminIdle", ((int)adminIdle.Value).ToString(CultureInfo.InvariantCulture));
            Config.Set("Guard", guard.Checked ? "1" : "0");
            Config.Set("LockOnStart", lockOnStart.Checked ? "1" : "0");
            Config.Set("AdminHotkey", hotkey.Text.Trim());

            StoreCoinSettings();

            Config.Set("Rates", RateBook.Format(CurrentRates()));
            Config.Set("ShopName", shopName.Text.Trim());
            Config.Set("InsertMessage", insertMessage.Text.Trim());
            Config.Set("Wallpaper", wallpaper.Text.Trim());
            Config.Set("TimerSide", timerSide.Text == "left" ? "left" : "right");
            Config.Set("TimerTop", ((int)timerTop.Value).ToString(CultureInfo.InvariantCulture));
            Config.Set("AutoUpdate", autoUpdate.Checked ? "1" : "0");

            bool wantStart = autostart.Checked;
            Config.Set("AutoStart", wantStart ? "1" : "0");
            bool installed;
            if (wantStart) installed = Config.InstallAutostart();
            else { Config.RemoveAutostart(); installed = false; }
            Config.Save();

            Agent.ApplyConfigChanges();

            if (quiet) return;
            probe.Text = "Saved.  Autostart " + (wantStart ? (installed ? "on" : "could not be written - run once as administrator") : "off");
            probe.ForeColor = wantStart && !installed ? Color.FromArgb(255, 196, 120) : Color.FromArgb(120, 220, 150);
            PreviewRates();
            RefreshInfo();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            refresh.Stop();
            base.OnFormClosed(e);
        }
    }
}
