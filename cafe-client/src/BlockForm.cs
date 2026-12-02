// What the customer sees when the meter hits zero: the shop's own wallpaper with
// the shop's name, INSERT COIN blinking, the time that is held, the rate card, and
// - behind the admin key - a System Security Log-in box drawn on the same screen.
// It never decides anything on its own: Agent tells it what to say and what a
// password means, which keeps the whole money question in one place.
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Windows.Forms;

namespace JuanFiCafe
{
    public class BlockForm : Form
    {
        readonly Panel card = new Panel();
        readonly Label shop = new Label();
        readonly Label tagline = new Label();
        readonly Label welcome = new Label();
        readonly Label status = new Label();
        readonly Label insert = new Label();
        readonly Label notice = new Label();
        readonly Label ratesHeadline = new Label();
        readonly Label prices = new Label();
        readonly Label clock = new Label();
        readonly Label clockCaption = new Label();
        readonly Label footer = new Label();

        readonly Button reboot = new Button();
        readonly Button shutdown = new Button();
        readonly Button settings = new Button();
        readonly Button useTime = new Button();

        readonly Panel loginPanel = new Panel();
        readonly Label loginTitle = new Label();
        readonly Label userLabel = new Label();
        readonly Label passLabel = new Label();
        readonly TextBox userName = new TextBox();
        readonly TextBox password = new TextBox();
        readonly Button loginButton = new Button();
        readonly Button exitButton = new Button();
        readonly Label loginHint = new Label();

        readonly System.Windows.Forms.Timer blink = new System.Windows.Forms.Timer();

        static readonly Color Ink = Color.FromArgb(9, 14, 26);
        static readonly Color CardInk = Color.FromArgb(10, 15, 26);
        static readonly Color Accent = Color.FromArgb(255, 176, 32);
        static readonly Color Dim = Color.FromArgb(168, 180, 202);
        static readonly Color Line = Color.FromArgb(70, 120, 190, 255);
        static readonly Color Bad = Color.FromArgb(255, 106, 106);

        const string SecurityNotice =
            "For security reasons this desktop is disabled while the meter reads zero.\r\n" +
            "Windows will not respond to any actions until you insert a coin.\r\n" +
            "Insert at least one coin to start playing; the rate card is shown below.";

        Image wallpaper;
        string wallpaperPath = "";
        bool blinkOn = true;
        bool blinkWanted = true;

        public BlockForm()
        {
            Text = Config.ProductName;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = true;
            MaximizeBox = false;
            MinimizeBox = false;
            BackColor = Color.Black;
            KeyPreview = true;
            DoubleBuffered = true;
            Bounds = SystemInformation.VirtualScreen;

            BuildCard();
            BuildLogin();

            Controls.Add(card);

            blink.Interval = 550;
            blink.Tick += delegate
            {
                blinkOn = !blinkOn;
                insert.ForeColor = !blinkWanted || blinkOn ? Accent : Color.FromArgb(70, 46, 10);
            };
            blink.Start();

            Resize += delegate { LayoutChildren(); };
            KeyDown += OnKeyDown;
        }

        void BuildCard()
        {
            card.BackColor = CardInk;
            card.Paint += delegate(object sender, PaintEventArgs e)
            {
                using (Pen edge = new Pen(Line))
                {
                    e.Graphics.DrawRectangle(edge, 0, 0, card.Width - 1, card.Height - 1);
                }
            };

            shop.ForeColor = Color.White;
            shop.Font = new Font("Segoe UI", 28f, FontStyle.Bold);
            shop.TextAlign = ContentAlignment.MiddleLeft;
            shop.Text = Config.ShopName;
            card.Controls.Add(shop);

            tagline.ForeColor = Dim;
            tagline.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            tagline.TextAlign = ContentAlignment.MiddleLeft;
            card.Controls.Add(tagline);

            welcome.ForeColor = Accent;
            welcome.Font = new Font("Segoe UI", 20f, FontStyle.Bold);
            welcome.TextAlign = ContentAlignment.MiddleLeft;
            welcome.Text = "Welcome !";
            card.Controls.Add(welcome);

            status.ForeColor = Color.White;
            status.Font = new Font("Segoe UI", 11.5f, FontStyle.Regular);
            status.TextAlign = ContentAlignment.TopLeft;
            card.Controls.Add(status);

            insert.ForeColor = Accent;
            insert.Font = new Font("Segoe UI", 36f, FontStyle.Bold);
            insert.TextAlign = ContentAlignment.MiddleLeft;
            insert.Text = "INSERT COIN";
            card.Controls.Add(insert);

            // The one way out of "your time is held": minutes the shop already sold
            // sat in the bank while the screen said to ask the counter to press
            // Start, and Start only sold more minutes. It spends the bank instead.
            useTime.Text = "USE MY TIME";
            useTime.Font = new Font("Segoe UI", 18f, FontStyle.Bold);
            useTime.ForeColor = Color.White;
            useTime.BackColor = Color.FromArgb(150, 40, 40);
            useTime.FlatStyle = FlatStyle.Flat;
            useTime.FlatAppearance.BorderColor = Accent;
            useTime.TabStop = false;
            useTime.Visible = false;
            useTime.Click += delegate { Agent.UseTime(); };
            card.Controls.Add(useTime);

            notice.ForeColor = Dim;
            notice.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular);
            notice.TextAlign = ContentAlignment.TopLeft;
            notice.Text = SecurityNotice;
            card.Controls.Add(notice);

            ratesHeadline.ForeColor = Color.White;
            ratesHeadline.Font = new Font("Segoe UI", 11f, FontStyle.Bold);
            ratesHeadline.TextAlign = ContentAlignment.MiddleLeft;
            card.Controls.Add(ratesHeadline);

            prices.ForeColor = Dim;
            prices.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            prices.TextAlign = ContentAlignment.TopLeft;
            card.Controls.Add(prices);

            clock.ForeColor = Color.White;
            clock.Font = new Font("Segoe UI", 38f, FontStyle.Bold);
            clock.TextAlign = ContentAlignment.MiddleRight;
            card.Controls.Add(clock);

            clockCaption.ForeColor = Dim;
            clockCaption.Font = new Font("Segoe UI", 9f, FontStyle.Regular);
            clockCaption.TextAlign = ContentAlignment.MiddleRight;
            card.Controls.Add(clockCaption);

            MakeAction(reboot, "Reboot");
            reboot.Click += delegate { Agent.LoginAction("reboot"); };
            card.Controls.Add(reboot);

            MakeAction(shutdown, "Shutdown");
            shutdown.Click += delegate { Agent.LoginAction("shutdown"); };
            card.Controls.Add(shutdown);

            MakeAction(settings, "Settings");
            settings.Click += delegate { Agent.LoginAction("settings"); };
            card.Controls.Add(settings);

            footer.ForeColor = Dim;
            footer.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular);
            footer.TextAlign = ContentAlignment.MiddleCenter;
            card.Controls.Add(footer);
        }

        void MakeAction(Button button, string text)
        {
            button.Text = text;
            button.Size = new Size(112, 32);
            button.FlatStyle = FlatStyle.Flat;
            button.FlatAppearance.BorderColor = Color.FromArgb(70, 86, 118);
            button.ForeColor = Color.White;
            button.BackColor = Color.FromArgb(26, 34, 54);
            button.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            button.TabStop = false;
        }

        /// The shop owner's box, drawn in the same picture as the lock rather than
        /// popped over it - the customer sees one screen from the first second.
        void BuildLogin()
        {
            loginPanel.BackColor = CardInk;
            loginPanel.Visible = false;

            loginTitle.ForeColor = Accent;
            loginTitle.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            loginTitle.TextAlign = ContentAlignment.MiddleLeft;
            loginTitle.Text = "System Security Log-in";
            loginPanel.Controls.Add(loginTitle);

            userLabel.ForeColor = Dim;
            userLabel.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular);
            userLabel.TextAlign = ContentAlignment.MiddleLeft;
            userLabel.Text = "User name";
            loginPanel.Controls.Add(userLabel);

            userName.BorderStyle = BorderStyle.FixedSingle;
            userName.Font = new Font("Segoe UI", 10f);
            userName.ReadOnly = true;
            userName.TabStop = false;
            userName.Text = "admin";
            loginPanel.Controls.Add(userName);

            passLabel.ForeColor = Dim;
            passLabel.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular);
            passLabel.TextAlign = ContentAlignment.MiddleLeft;
            passLabel.Text = "Password";
            loginPanel.Controls.Add(passLabel);

            password.BorderStyle = BorderStyle.FixedSingle;
            password.Font = new Font("Segoe UI", 10f);
            password.UseSystemPasswordChar = true;
            password.TabIndex = 0;
            password.KeyDown += delegate(object sender, KeyEventArgs e)
            {
                if (e.KeyCode != Keys.Enter) return;
                Submit();
                e.Handled = true;
                e.SuppressKeyPress = true;
            };
            loginPanel.Controls.Add(password);

            loginButton.Text = "LOG IN";
            loginButton.Size = new Size(96, 30);
            loginButton.FlatStyle = FlatStyle.Flat;
            loginButton.FlatAppearance.BorderColor = Color.FromArgb(70, 86, 118);
            loginButton.ForeColor = Color.White;
            loginButton.BackColor = Color.FromArgb(36, 46, 70);
            loginButton.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            loginButton.Click += delegate { Submit(); };
            loginPanel.Controls.Add(loginButton);

            exitButton.Text = "EXIT";
            exitButton.Size = new Size(96, 30);
            exitButton.FlatStyle = FlatStyle.Flat;
            exitButton.FlatAppearance.BorderColor = Color.FromArgb(70, 86, 118);
            exitButton.ForeColor = Dim;
            exitButton.BackColor = Color.FromArgb(26, 34, 54);
            exitButton.Font = new Font("Segoe UI", 9.5f);
            exitButton.Click += delegate { Agent.LoginCancelled(); };
            loginPanel.Controls.Add(exitButton);

            loginHint.ForeColor = Dim;
            loginHint.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular);
            loginHint.TextAlign = ContentAlignment.TopLeft;
            loginPanel.Controls.Add(loginHint);

            card.Controls.Add(loginPanel);
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                // No tool window flicker when we re-assert ourselves on top.
                // 0x00000080 is WS_EX_TOOLWINDOW. It has to be that exact bit: an
                // undefined extended style makes CreateWindowEx fail outright with
                // "Error creating window handle" and no window is ever built.
                cp.ExStyle |= 0x00000080; // WS_EX_TOOLWINDOW
                return cp;
            }
        }

        /// Loads the shop's picture once. A missing or unreadable file is not an
        /// error: the painted backdrop says the same thing without it.
        public void LoadWallpaper()
        {
            string path = Config.WallpaperPath;
            if (path == wallpaperPath && (wallpaper != null || path.Length == 0)) return;
            wallpaperPath = path;
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return;
            try
            {
                // Copy it into memory so the file can be replaced while we run.
                using (FileStream stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                using (Image loaded = Image.FromStream(stream))
                {
                    wallpaper = new Bitmap(loaded);
                }
            }
            catch (Exception err)
            {
                Log.Write("wallpaper unusable (" + path + "): " + err.Message);
                wallpaper = null;
            }
        }

        public void ReloadWallpaper()
        {
            if (wallpaper != null)
            {
                try { wallpaper.Dispose(); } catch { }
                wallpaper = null;
            }
            wallpaperPath = "";
            LoadWallpaper();
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.Clear(Color.Black);
            Rectangle area = ClientRectangle;
            if (area.Width <= 0 || area.Height <= 0) return;

            if (wallpaper != null)
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.DrawImage(wallpaper, area);
            }
            else
            {
                using (LinearGradientBrush brush = new LinearGradientBrush(
                    new Rectangle(0, 0, Math.Max(1, area.Width), Math.Max(1, area.Height)),
                    Ink, Color.FromArgb(26, 36, 62), 90f))
                {
                    g.FillRectangle(brush, area);
                }
            }
        }

        void LayoutChildren()
        {
            int width = ClientSize.Width;
            int height = ClientSize.Height;
            if (width <= 0 || height <= 0) return;

            int cardW = Math.Min(1060, Math.Max(660, width - 160));
            int cardH = Math.Min(620, Math.Max(460, height - 120));
            if (cardW > width - 20) cardW = Math.Max(200, width - 20);
            if (cardH > height - 20) cardH = Math.Max(200, height - 20);

            // The card sits on the main display even when the lock spans every
            // monitor, which is where a customer is actually looking.
            Rectangle primary = Screen.PrimaryScreen.Bounds;
            int left = primary.Left - Bounds.Left + (primary.Width - cardW) / 2;
            int top = primary.Top - Bounds.Top + (primary.Height - cardH) / 2;
            card.SetBounds(left, top, cardW, cardH);

            const int pad = 30;
            int contentW = cardW - pad * 2;
            int gutter = 36;
            int colL = (int)((contentW - gutter) * 0.58);
            int colR = contentW - gutter - colL;
            int leftX = pad;
            int rightX = pad + colL + gutter;

            int rightTop = pad;

            int y = pad;
            shop.SetBounds(leftX, y, colL, 42); y += 44;
            tagline.SetBounds(leftX, y, colL, 18); y += 26;

            welcome.SetBounds(leftX, y, colL, 30); y += 34;
            status.SetBounds(leftX, y, colL, 44); y += 48;

            if (useTime.Visible)
            {
                useTime.SetBounds(leftX, y, Math.Min(colL, 420), 52); y += 60;
            }
            else if (insert.Visible)
            {
                insert.SetBounds(leftX, y, colL, 52); y += 60;
            }

            int noticeH = Math.Min(88, Math.Max(0, cardH - pad - y - 150));
            notice.Visible = noticeH > 12;
            if (notice.Visible)
            {
                notice.SetBounds(leftX, y, colL, noticeH);
                y += noticeH + 10;
            }

            ratesHeadline.SetBounds(leftX, y, colL, 22); y += 28;
            int pricesH = Math.Max(0, cardH - pad - 26 - y);
            prices.SetBounds(leftX, y, colL, pricesH);

            clock.SetBounds(rightX, rightTop, colR, 58); rightTop += 60;
            clockCaption.SetBounds(rightX, rightTop, colR, 18); rightTop += 30;

            int buttonGap = 8;
            // The three buttons share the column: a 1024-wide screen still fits
            // them all, they just get narrower.
            int buttonW = Math.Max(70, Math.Min(112, (colR - buttonGap * 2) / 3));
            int rowW = buttonW * 3 + buttonGap * 2;
            int rowX = rightX + Math.Max(0, colR - rowW);
            reboot.SetBounds(rowX, rightTop, buttonW, 32);
            shutdown.SetBounds(rowX + buttonW + buttonGap, rightTop, buttonW, 32);
            settings.SetBounds(rowX + (buttonW + buttonGap) * 2, rightTop, buttonW, 32);
            rightTop += 32 + 18;

            if (loginPanel.Visible)
            {
                int loginH = Math.Max(150, cardH - pad - rightTop - pad - 22);
                loginPanel.SetBounds(rightX, rightTop, colR, loginH);

                int lw = colR - 4;
                loginTitle.SetBounds(0, 0, lw, 20);
                userLabel.SetBounds(0, 26, lw, 16);
                userName.SetBounds(0, 43, lw, 24);
                passLabel.SetBounds(0, 74, lw, 16);
                password.SetBounds(0, 91, lw, 24);
                loginButton.SetBounds(0, 126, 96, 30);
                exitButton.SetBounds(104, 126, 96, 30);
                loginHint.SetBounds(0, 164, lw, Math.Max(0, loginH - 168));
            }

            footer.SetBounds(pad, cardH - pad - 18, contentW, 18);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            Bounds = SystemInformation.VirtualScreen;
            LoadWallpaper();
            LayoutChildren();
            try { Focus(); } catch { }
        }

        void OnKeyDown(object sender, KeyEventArgs e)
        {
            // The low-level hook already eats these; this is the belt to that braces.
            Hotkey key = Native.Hotkey;
            bool f12 = key.Key == (int)Keys.F12 && e.Control && e.Alt;
            if (f12) { Agent.AdminRequested(); e.Handled = true; return; }

            if (loginPanel.Visible)
            {
                // Everything typed belongs to the password box. The hook in Native
                // is already in PasswordMode, so only printable keys get this far.
                if (e.KeyCode == Keys.Escape)
                {
                    Agent.LoginCancelled();
                    e.Handled = true;
                    e.SuppressKeyPress = true;
                }
                return;
            }

            e.Handled = true;
            e.SuppressKeyPress = true;
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            // Alt+F4 and the taskbar have no way in while the machine is locked.
            if (Agent.ShouldHoldLock) { e.Cancel = true; return; }
            base.OnFormClosing(e);
        }

        // ------------------------------------------------------------ the login

        public bool LoginVisible
        {
            get { return loginPanel.Visible; }
        }

        /// Opens the shop owner's box inside the picture. `action` says what a good
        /// password is going to do, so the hint can say it too.
        public void ShowLogin(string action, string hint)
        {
            userName.Text = "admin";
            password.Text = "";
            loginPanel.Visible = true;
            SetHint(string.IsNullOrEmpty(hint) ? PromptFor(action) : hint, false);
            LayoutChildren();
            try { password.Focus(); } catch { }
        }

        public void HideLogin()
        {
            password.Text = "";
            loginPanel.Visible = false;
            loginHint.Text = "";
            LayoutChildren();
            try { Focus(); } catch { }
        }

        public void LoginFailed(string why)
        {
            SetHint(why, true);
            password.SelectAll();
            try { password.Focus(); } catch { }
        }

        static string PromptFor(string action)
        {
            switch (action)
            {
                case "reboot": return "Shop owner password to reboot this PC.";
                case "shutdown": return "Shop owner password to switch this PC off.";
                case "settings": return "Shop owner password - the customer's lock stays up.";
                default: return "Type the shop owner's password to hand the desktop over.";
            }
        }

        void SetHint(string text, bool bad)
        {
            loginHint.Text = text == null ? "" : text;
            loginHint.ForeColor = bad ? Bad : Dim;
        }

        void Submit()
        {
            Agent.SubmitAdminPassword(password.Text);
        }

        /// Called from the UI thread whenever what the screen should read changes.
        public void Apply(LockView view)
        {
            bool relayout = false;

            if (shop.Text != view.ShopName) shop.Text = view.ShopName;
            if (tagline.Text != view.Tagline) tagline.Text = view.Tagline;
            if (status.Text != view.Message) status.Text = view.Message;
            if (insert.Text != view.InsertMessage) insert.Text = view.InsertMessage;
            if (clock.Text != view.Clock) clock.Text = view.Clock;
            if (clockCaption.Text != view.ClockCaption) clockCaption.Text = view.ClockCaption;
            if (footer.Text != view.Footer) footer.Text = view.Footer;

            string headline = view.ShowPriceList ? view.RateHeadline : "";
            if (ratesHeadline.Text != headline) ratesHeadline.Text = headline;

            string list = view.ShowPriceList ? view.Rates : "";
            if (prices.Text != list) prices.Text = list;

            if (insert.Visible != view.ShowInsert)
            {
                insert.Visible = view.ShowInsert;
                relayout = true;
            }

            if (useTime.Visible != view.ShowUseTime)
            {
                useTime.Visible = view.ShowUseTime;
                relayout = true;
            }

            blinkWanted = view.Blink;
            if (!view.Blink) blinkOn = true;
            insert.ForeColor = !blinkWanted || blinkOn ? view.Tone : Color.FromArgb(70, 46, 10);

            if (relayout) LayoutChildren();
            Invalidate();
        }
    }

    /// One snapshot of what the screen should read. Keeping it a plain value object
    /// means the blocker has no logic to get wrong.
    public class LockView
    {
        public string ShopName = "";
        public string Tagline = "";
        public string InsertMessage = "INSERT COIN";
        public string Clock = "00:00";
        public string ClockCaption = "";
        public string Message = "";
        public string Footer = "";
        public string RateHeadline = "";
        public string Rates = "";
        public string StatusLine = "";
        public bool ShowPriceList = true;
        public bool ShowInsert = true;
        public bool ShowUseTime = false;
        public bool Blink = true;
        public Color Tone = Color.FromArgb(255, 176, 32);

        public string Key
        {
            get
            {
                return string.Join("|", new string[] {
                    ShopName, Tagline, InsertMessage, Clock, ClockCaption, Message, Footer,
                    RateHeadline, Rates, StatusLine, ShowPriceList ? "1" : "0",
                    ShowInsert ? "1" : "0", ShowUseTime ? "1" : "0", Blink ? "1" : "0",
                    Tone.ToArgb().ToString(CultureInfo.InvariantCulture) });
            }
        }
    }
}
