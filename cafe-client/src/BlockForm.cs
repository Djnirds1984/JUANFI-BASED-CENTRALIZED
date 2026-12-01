// What the customer sees when the meter hits zero: the shop's own wallpaper over
// every screen, dimmed so the words are readable, and INSERT COIN blinking until
// money arrives. It never decides anything on its own - Agent tells it what to
// say - which keeps the whole money question in one place.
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
        readonly Label shop = new Label();
        readonly Label insert = new Label();
        readonly Label message = new Label();
        readonly Label clock = new Label();
        readonly Label prices = new Label();
        readonly Label machine = new Label();
        readonly Label footer = new Label();
        readonly Button retry = new Button();
        readonly System.Windows.Forms.Timer blink = new System.Windows.Forms.Timer();

        static readonly Color Ink = Color.FromArgb(9, 14, 26);
        static readonly Color Accent = Color.FromArgb(255, 176, 32);
        static readonly Color Dim = Color.FromArgb(168, 180, 202);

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
            BackColor = Ink;
            KeyPreview = true;
            DoubleBuffered = true;
            Bounds = SystemInformation.VirtualScreen;

            shop.ForeColor = Dim;
            shop.Font = new Font("Segoe UI", 15f, FontStyle.Regular);
            shop.TextAlign = ContentAlignment.MiddleCenter;
            Controls.Add(shop);

            insert.ForeColor = Accent;
            insert.Font = new Font("Segoe UI", 72f, FontStyle.Bold);
            insert.TextAlign = ContentAlignment.MiddleCenter;
            insert.Text = "INSERT COIN";
            Controls.Add(insert);

            message.ForeColor = Color.White;
            message.Font = new Font("Segoe UI", 17f, FontStyle.Regular);
            message.TextAlign = ContentAlignment.MiddleCenter;
            Controls.Add(message);

            clock.ForeColor = Color.White;
            clock.Font = new Font("Segoe UI", 40f, FontStyle.Bold);
            clock.TextAlign = ContentAlignment.MiddleCenter;
            clock.Visible = false;
            Controls.Add(clock);

            prices.ForeColor = Dim;
            prices.Font = new Font("Segoe UI", 13f, FontStyle.Regular);
            prices.TextAlign = ContentAlignment.TopCenter;
            prices.Visible = false;
            Controls.Add(prices);

            machine.ForeColor = Dim;
            machine.Font = new Font("Segoe UI", 11f, FontStyle.Bold);
            machine.TextAlign = ContentAlignment.MiddleCenter;
            Controls.Add(machine);

            footer.ForeColor = Dim;
            footer.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            footer.TextAlign = ContentAlignment.MiddleCenter;
            Controls.Add(footer);

            retry.Size = new Size(140, 34);
            retry.FlatStyle = FlatStyle.Flat;
            retry.ForeColor = Color.White;
            retry.BackColor = Color.FromArgb(36, 46, 70);
            retry.Text = "Reconnect";
            retry.TabStop = false;
            retry.Visible = false;
            retry.Click += delegate { Agent.ReconnectNow(); };
            Controls.Add(retry);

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

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                // No tool window flicker when we re-assert ourselves on top.
                cp.ExStyle |= 0x00800000; // WS_EX_TOOLWINDOW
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
            g.Clear(Ink);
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

            // 55% black: any picture, any colour, and the text still reads.
            using (SolidBrush scrim = new SolidBrush(Color.FromArgb(140, 0, 0, 0)))
            {
                g.FillRectangle(scrim, area);
            }
        }

        void LayoutChildren()
        {
            int width = ClientSize.Width;
            int height = ClientSize.Height;
            if (width <= 0 || height <= 0) return;
            int column = Math.Min(980, Math.Max(360, width - 120));
            int left = (width - column) / 2;

            int shopH = 34;
            int insertH = 132;
            int messageH = 56;
            int clockH = clock.Visible ? 96 : 0;
            int pricesH = prices.Visible ? 150 : 0;
            int machineH = 28;
            int footerH = 26;
            int gaps = 14 * 5;
            int stack = shopH + insertH + messageH + clockH + pricesH + machineH + footerH + gaps;

            int top = Math.Max(24, (height - stack) / 2 - 20);
            int y = top;

            shop.SetBounds(left, y, column, shopH); y += shopH + 14;
            insert.SetBounds(left - 40, y, column + 80, insertH); y += insertH + 14;
            message.SetBounds(left, y, column, messageH); y += messageH + 14;
            if (clockH > 0) { clock.SetBounds(left, y, column, clockH); y += clockH + 14; }
            if (pricesH > 0) { prices.SetBounds(left, y, column, pricesH); y += pricesH + 14; }
            machine.SetBounds(left, y, column, machineH); y += machineH + 14;
            footer.SetBounds(left, y, column, footerH);

            retry.Location = new Point((width - retry.Width) / 2, Math.Min(height - 70, y + footerH + 8));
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
            e.Handled = true;
            e.SuppressKeyPress = true;
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            // Alt+F4 and the taskbar have no way in while the machine is locked.
            if (Agent.ShouldHoldLock) { e.Cancel = true; return; }
            base.OnFormClosing(e);
        }

        /// Called from the UI thread whenever the picture changes.
        public void Apply(LockView view)
        {
            shop.Text = view.ShopName;
            insert.Text = view.InsertMessage;
            message.Text = view.Message;
            clock.Text = view.Clock;
            bool showClock = view.Clock.Length > 0;
            if (clock.Visible != showClock) { clock.Visible = showClock; LayoutChildren(); }
            machine.Text = view.Machine;
            footer.Text = view.Footer;
            retry.Visible = view.ShowRetry;

            string list = view.ShowPriceList ? view.Rates : "";
            if (prices.Text != list) prices.Text = list;
            bool showList = list.Length > 0;
            if (prices.Visible != showList) { prices.Visible = showList; LayoutChildren(); }

            blinkWanted = view.Blink;
            if (!view.Blink) blinkOn = true;
            insert.ForeColor = !blinkWanted || blinkOn ? view.Tone : Color.FromArgb(70, 46, 10);

            Invalidate(true);
        }
    }

    /// One snapshot of what the screen should read. Keeping it a plain value object
    /// means the blocker has no logic to get wrong.
    public class LockView
    {
        public string ShopName = "";
        public string InsertMessage = "INSERT COIN";
        public string Clock = "";
        public string Message = "";
        public string Machine = "";
        public string Footer = "";
        public string Rates = "";
        public string StatusLine = "";
        public bool ShowPriceList = true;
        public bool ShowRetry;
        public bool Blink = true;
        public Color Tone = Color.FromArgb(255, 176, 32);

        public string Key
        {
            get
            {
                return string.Join("|", new string[] {
                    ShopName, InsertMessage, Clock, Message, Machine, Footer, Rates, StatusLine,
                    ShowPriceList ? "1" : "0", ShowRetry ? "1" : "0", Blink ? "1" : "0",
                    Tone.ToArgb().ToString(CultureInfo.InvariantCulture) });
            }
        }
    }
}
