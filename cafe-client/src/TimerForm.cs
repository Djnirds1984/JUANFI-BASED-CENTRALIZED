// The little strip that proves time is running. It sits on the edge the shop
// chose, never takes focus from whatever the customer is playing, and can be
// dragged somewhere it does not cover the score.
using System;
using System.Drawing;
using System.Windows.Forms;

namespace JuanFiCafe
{
    public class TimerForm : Form
    {
        readonly Label clock = new Label();
        readonly Label machine = new Label();
        readonly Label hint = new Label();
        readonly System.Windows.Forms.Timer pulse = new System.Windows.Forms.Timer();

        static readonly Color Card = Color.FromArgb(12, 18, 32);
        static readonly Color Ink = Color.White;
        static readonly Color Dim = Color.FromArgb(168, 180, 202);

        int urgency;          // 0 normal, 1 under a minute, 2 under ten seconds
        bool blinkOn;
        bool dragging;
        Point grab;
        bool moved;

        public TimerForm()
        {
            Text = Config.ProductName + " timer";
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = true;
            Size = new Size(220, 96);
            BackColor = Card;
            DoubleBuffered = true;
            Opacity = 0.94;

            clock.Dock = DockStyle.Top;
            clock.Height = 52;
            clock.TextAlign = ContentAlignment.MiddleCenter;
            clock.ForeColor = Ink;
            clock.Font = new Font("Consolas", 26f, FontStyle.Bold);
            clock.Text = "0:00";
            Controls.Add(clock);

            machine.Dock = DockStyle.Top;
            machine.Height = 20;
            machine.TextAlign = ContentAlignment.MiddleCenter;
            machine.ForeColor = Dim;
            machine.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            Controls.Add(machine);

            hint.Dock = DockStyle.Fill;
            hint.TextAlign = ContentAlignment.TopCenter;
            hint.ForeColor = Dim;
            hint.Font = new Font("Segoe UI", 7.5f, FontStyle.Regular);
            hint.Text = "insert coin for more time";
            Controls.Add(hint);
            hint.BringToFront();

            pulse.Interval = 500;
            pulse.Tick += delegate
            {
                blinkOn = !blinkOn;
                Repaint();
            };

            foreach (Control control in Controls) control.MouseDown += OnDown;
            MouseDown += OnDown;
            foreach (Control control in Controls) control.MouseMove += OnMove;
            MouseMove += OnMove;
            foreach (Control control in Controls) control.MouseUp += OnUp;
            MouseUp += OnUp;

            Place();
        }

        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
                cp.ExStyle |= 0x00000080; // WS_EX_TOOLWINDOW
                return cp;
            }
        }

        /// Left or right edge, at the height the shop chose, always inside the
        /// usable area so a wrong percentage cannot hide it.
        public void Place()
        {
            Rectangle work = Screen.PrimaryScreen.WorkingArea;
            string side = Config.Get("TimerSide", "right").Trim().ToLowerInvariant();
            int percent = Config.GetInt("TimerTop", 45);
            if (percent < 0) percent = 0;
            if (percent > 100) percent = 100;
            int travel = Math.Max(0, work.Height - Height);
            int top = work.Top + (travel * percent) / 100;
            int left = side == "left" ? work.Left + 8 : work.Right - Width - 8;
            Bounds = new Rectangle(left, top, Width, Height);
        }

        public void ShowTime(string text, string name, string hintText, int level)
        {
            if (InvokeRequired) { BeginInvoke((MethodInvoker)delegate { ShowTime(text, name, hintText, level); }); return; }
            clock.Text = text;
            machine.Text = name;
            if (!string.IsNullOrEmpty(hintText)) hint.Text = hintText;
            if (urgency != level)
            {
                urgency = level;
                blinkOn = true;
                if (level >= 2) pulse.Start();
                else pulse.Stop();
            }
            Repaint();
        }

        void Repaint()
        {
            Color tone = urgency >= 2 ? Color.FromArgb(255, 92, 92)
                       : urgency == 1 ? Color.FromArgb(255, 196, 90)
                       : Ink;
            clock.ForeColor = tone;
            // In the last ten seconds the whole card pulses, so it is noticed
            // even out of the corner of an eye.
            BackColor = urgency >= 2 && !blinkOn ? Color.FromArgb(90, 20, 20) : Card;
        }

        // ---------------------------------------------------------------- drag

        void OnDown(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            dragging = true;
            moved = false;
            grab = new Point(e.X, e.Y);
        }

        void OnMove(object sender, MouseEventArgs e)
        {
            if (!dragging || e.Button != MouseButtons.Left) return;
            Point screen = PointToScreen(new Point(e.X, e.Y));
            Location = new Point(screen.X - grab.X, screen.Y - grab.Y);
            moved = true;
        }

        void OnUp(object sender, MouseEventArgs e)
        {
            if (!dragging) return;
            dragging = false;
            if (!moved) return;
            Rectangle work = Screen.PrimaryScreen.WorkingArea;
            int travel = Math.Max(1, work.Height - Height);
            int percent = ((Top - work.Top) * 100 + travel / 2) / travel;
            if (percent < 0) percent = 0;
            if (percent > 100) percent = 100;
            string side = (Left + Width / 2) < (work.Left + work.Width / 2) ? "left" : "right";
            Config.Set("TimerSide", side);
            Config.Set("TimerTop", percent.ToString(System.Globalization.CultureInfo.InvariantCulture));
            Config.Save();
            Place();
            Log.Write("timer strip moved to " + side + " at " + percent + "%");
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            pulse.Stop();
            base.OnFormClosing(e);
        }
    }
}
