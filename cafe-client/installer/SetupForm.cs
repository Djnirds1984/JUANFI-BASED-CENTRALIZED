// One page, because a technician installing a cafe PC should not have to read a
// wizard. Mode, the shop owner's password, where it goes - then the agent starts
// and the block screen takes over, which is the whole point of installing it.
using System;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Windows.Forms;

namespace AirCoinsSetup
{
    public class SetupForm : Form
    {
        static readonly Color Back = Color.FromArgb(17, 24, 41);
        static readonly Color Card = Color.FromArgb(26, 34, 54);
        static readonly Color Accent = Color.FromArgb(255, 176, 32);
        static readonly Color Ink = Color.FromArgb(230, 236, 245);
        static readonly Color Dim = Color.FromArgb(150, 163, 188);
        static readonly Color Ok = Color.FromArgb(120, 220, 150);
        static readonly Color Bad = Color.FromArgb(255, 130, 130);

        readonly RadioButton standalone = new RadioButton();
        readonly RadioButton serverMode = new RadioButton();
        readonly TextBox serverBox = new TextBox();
        readonly Button find = new Button();
        readonly TextBox password = new TextBox();
        readonly TextBox confirm = new TextBox();
        readonly TextBox folder = new TextBox();
        readonly Button browse = new Button();
        readonly CheckBox autostart = new CheckBox();
        readonly Label status = new Label();
        readonly Label passwordHint = new Label();
        readonly Button install = new Button();
        readonly Button close = new Button();
        bool busy;

        public SetupForm(string suggestedFolder)
        {
            Text = "Install " + Paths.ProductName;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(566, 644);
            BackColor = Back;
            ForeColor = Ink;
            Font = new Font("Segoe UI", 9f);
            Icon = SystemIcons.Application;

            Label title = new Label();
            title.Text = Paths.ProductName.ToUpperInvariant();
            title.Font = new Font("Segoe UI", 15f, FontStyle.Bold);
            title.ForeColor = Accent;
            title.SetBounds(20, 18, 380, 32);
            Controls.Add(title);

            Label build = new Label();
            build.Text = "setup " + Payload.Version;
            build.TextAlign = ContentAlignment.MiddleRight;
            build.ForeColor = Dim;
            build.SetBounds(400, 26, 146, 20);
            Controls.Add(build);

            Label blurb = new Label();
            blurb.Text = "Blocks this desktop until a coin buys time. The shop owner's key opens the settings;\r\n"
                       + "the customer never sees Windows until the timer is paid for.";
            blurb.ForeColor = Dim;
            blurb.SetBounds(22, 56, 524, 42);
            Controls.Add(blurb);

            GroupBox how = Group("How this PC is charged", 16, 106, 534, 138);
            standalone.Text = "Standalone - no server. This PC keeps its own clock and its own sales log.";
            standalone.ForeColor = Ink;
            standalone.SetBounds(12, 24, 500, 22);
            standalone.CheckedChanged += delegate { UpdateFields(); };
            how.Controls.Add(standalone);

            serverMode.Text = "Connect to a panel - the panel owns the clock and the voucher shop.";
            serverMode.ForeColor = Ink;
            serverMode.SetBounds(12, 48, 500, 22);
            serverMode.CheckedChanged += delegate { UpdateFields(); };
            how.Controls.Add(serverMode);

            Label serverLabel = new Label();
            serverLabel.Text = "Panel address";
            serverLabel.ForeColor = Dim;
            serverLabel.SetBounds(14, 88, 92, 20);
            how.Controls.Add(serverLabel);

            serverBox.SetBounds(108, 84, 290, 24);
            serverBox.BorderStyle = BorderStyle.FixedSingle;
            serverBox.BackColor = Card;
            serverBox.ForeColor = Ink;
            how.Controls.Add(serverBox);

            find.Text = "Find on LAN";
            find.SetBounds(404, 82, 116, 28);
            Style(find, Card, Ink);
            find.Click += delegate { FindPanel(); };
            how.Controls.Add(find);

            GroupBox secret = Group("Shop owner password", 16, 256, 534, 152);
            Label passwordLabel = new Label();
            passwordLabel.Text = "Password";
            passwordLabel.ForeColor = Dim;
            passwordLabel.SetBounds(14, 30, 88, 20);
            secret.Controls.Add(passwordLabel);

            password.SetBounds(108, 26, 290, 24);
            password.UseSystemPasswordChar = true;
            password.BorderStyle = BorderStyle.FixedSingle;
            password.BackColor = Card;
            password.ForeColor = Ink;
            secret.Controls.Add(password);

            Label repeatLabel = new Label();
            repeatLabel.Text = "Repeat";
            repeatLabel.ForeColor = Dim;
            repeatLabel.SetBounds(14, 64, 88, 20);
            secret.Controls.Add(repeatLabel);

            confirm.SetBounds(108, 60, 290, 24);
            confirm.UseSystemPasswordChar = true;
            confirm.BorderStyle = BorderStyle.FixedSingle;
            confirm.BackColor = Card;
            confirm.ForeColor = Ink;
            secret.Controls.Add(confirm);

            passwordHint.SetBounds(14, 96, 506, 42);
            passwordHint.ForeColor = Dim;
            passwordHint.Font = new Font("Segoe UI", 8.5f);
            secret.Controls.Add(passwordHint);

            GroupBox where = Group("Where it goes", 16, 420, 534, 108);
            Label folderLabel = new Label();
            folderLabel.Text = "Folder";
            folderLabel.ForeColor = Dim;
            folderLabel.SetBounds(14, 28, 74, 20);
            where.Controls.Add(folderLabel);

            folder.SetBounds(96, 24, 320, 24);
            folder.BorderStyle = BorderStyle.FixedSingle;
            folder.BackColor = Card;
            folder.ForeColor = Ink;
            where.Controls.Add(folder);

            browse.Text = "Browse...";
            browse.SetBounds(424, 22, 96, 28);
            Style(browse, Card, Ink);
            browse.Click += delegate { Browse(); };
            where.Controls.Add(browse);

            autostart.Text = "Start with Windows - the timer has to survive a reboot";
            autostart.ForeColor = Ink;
            autostart.Checked = true;
            autostart.SetBounds(14, 64, 500, 22);
            where.Controls.Add(autostart);

            status.SetBounds(20, 538, 526, 44);
            status.ForeColor = Dim;
            Controls.Add(status);

            install.Text = "Install";
            install.SetBounds(296, 590, 122, 38);
            Style(install, Accent, Color.FromArgb(17, 24, 41));
            install.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            install.Click += delegate { StartInstall(); };
            Controls.Add(install);

            close.Text = "Cancel";
            close.SetBounds(426, 590, 122, 38);
            Style(close, Card, Dim);
            close.Click += delegate { Close(); };
            Controls.Add(close);

            AcceptButton = install;
            CancelButton = close;

            folder.Text = string.IsNullOrEmpty(suggestedFolder) ? Paths.DefaultFolder : suggestedFolder;
            if (Installer.LooksLikeServerMode())
            {
                serverMode.Checked = true;
                serverBox.Text = Installer.StoredServer();
            }
            else
            {
                standalone.Checked = true;
            }

            passwordHint.Text = Installer.HasStoredPassword()
                ? "This PC already has a password. Leave both boxes empty to keep it, or type a new one."
                : (serverMode.Checked
                    ? "Optional here: the panel can check the password instead."
                    : "Needed in standalone mode - it is the only way into the settings on this PC.");
            UpdateFields();
        }

        static GroupBox Group(string title, int x, int y, int w, int h)
        {
            GroupBox box = new GroupBox();
            box.Text = title;
            box.ForeColor = Dim;
            box.BackColor = Back;
            box.SetBounds(x, y, w, h);
            return box;
        }

        static void Style(Button button, Color back, Color fore)
        {
            button.FlatStyle = FlatStyle.Flat;
            button.FlatAppearance.BorderColor = Color.FromArgb(42, 54, 80);
            button.BackColor = back;
            button.ForeColor = fore;
            button.UseVisualStyleBackColor = false;
        }

        void UpdateFields()
        {
            bool server = serverMode.Checked;
            serverBox.Enabled = !busy && server;
            find.Enabled = !busy && server;
        }

        void SetStatus(string text, Color colour)
        {
            if (InvokeRequired)
            {
                try { BeginInvoke((MethodInvoker)delegate { SetStatus(text, colour); }); }
                catch { }
                return;
            }
            status.Text = text;
            status.ForeColor = colour;
        }

        void EnableInputs(bool on)
        {
            busy = !on;
            standalone.Enabled = on;
            serverMode.Enabled = on;
            serverBox.Enabled = on && serverMode.Checked;
            find.Enabled = on && serverMode.Checked;
            password.Enabled = on;
            confirm.Enabled = on;
            folder.Enabled = on;
            browse.Enabled = on;
            autostart.Enabled = on;
            install.Enabled = on;
            close.Enabled = on;
        }

        void Browse()
        {
            using (FolderBrowserDialog dialog = new FolderBrowserDialog())
            {
                dialog.Description = "Where should " + Paths.ProductName + " be installed?";
                dialog.SelectedPath = folder.Text;
                dialog.ShowNewFolderButton = true;
                if (dialog.ShowDialog(this) == DialogResult.OK) folder.Text = dialog.SelectedPath;
            }
        }

        void FindPanel()
        {
            find.Enabled = false;
            SetStatus("Shouting on this network for a panel...", Dim);
            Thread worker = new Thread(delegate()
            {
                string url = Lan.Discover(2500);
                try
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        find.Enabled = serverMode.Checked && !busy;
                        if (url.Length == 0)
                        {
                            SetStatus("No panel answered. Type the address by hand, or check that this PC is on the shop's network.", Bad);
                            return;
                        }
                        serverBox.Text = url;
                        serverMode.Checked = true;
                        SetStatus("Found the panel at " + url, Ok);
                    });
                }
                catch { }
            });
            worker.IsBackground = true;
            worker.Start();
        }

        string Problem()
        {
            if (serverMode.Checked)
            {
                if (serverBox.Text.Trim().Length == 0) return "Type the panel address, or press Find on LAN.";
            }
            else if (password.Text.Length == 0 && !Installer.HasStoredPassword())
            {
                return "Standalone mode needs a shop owner password.";
            }

            if (password.Text.Length > 0)
            {
                if (password.Text.Length < 4) return "Use at least 4 characters for the password.";
                if (password.Text != confirm.Text) return "The two password boxes do not match.";
            }

            string target = folder.Text.Trim();
            if (target.Length == 0) return "Choose an install folder.";
            try
            {
                string full = Path.GetFullPath(target);
                if (full.Length <= 3) return "Pick a folder of its own, not the root of a drive.";
            }
            catch
            {
                return "That folder path is not valid.";
            }
            return null;
        }

        static string Normalize(string url)
        {
            string text = (url ?? "").Trim().TrimEnd('/');
            if (text.Length == 0) return "";
            if (text.StartsWith("http://") || text.StartsWith("https://")) return text;
            return "http://" + text;
        }

        void StartInstall()
        {
            if (busy) return;
            string problem = Problem();
            if (problem != null)
            {
                SetStatus(problem, Bad);
                return;
            }

            InstallOptions options = new InstallOptions();
            options.Mode = serverMode.Checked ? "server" : "standalone";
            options.Server = Normalize(serverBox.Text);
            options.Password = password.Text;
            options.Folder = folder.Text.Trim();
            options.AutoStart = autostart.Checked;
            options.Launch = true;

            EnableInputs(false);
            install.Text = "Installing...";
            SetStatus("Starting...", Dim);

            Thread worker = new Thread(delegate()
            {
                string error = Installer.Install(options, delegate(string line) { SetStatus(line, Dim); });
                Installer.Log(error == null ? "installed " + options.Folder : "install failed: " + error);
                try { BeginInvoke((MethodInvoker)delegate { Finish(error); }); }
                catch { }
            });
            worker.IsBackground = true;
            worker.Start();
        }

        void Finish(string error)
        {
            EnableInputs(true);
            if (error != null)
            {
                install.Text = "Try again";
                SetStatus("Could not install: " + error, Bad);
                return;
            }

            install.Text = "Installed";
            install.Enabled = false;
            close.Text = "Close";
            SetStatus("Installed. The agent is starting now; the block screen takes over this PC.", Ok);

            // The block screen is topmost, so it would sit over this window anyway.
            System.Windows.Forms.Timer settle = new System.Windows.Forms.Timer();
            settle.Interval = 1500;
            settle.Tick += delegate { settle.Stop(); Close(); };
            settle.Start();
        }
    }

    public class UninstallForm : Form
    {
        static readonly Color Back = Color.FromArgb(17, 24, 41);
        static readonly Color Card = Color.FromArgb(26, 34, 54);
        static readonly Color Accent = Color.FromArgb(255, 176, 32);
        static readonly Color Ink = Color.FromArgb(230, 236, 245);
        static readonly Color Dim = Color.FromArgb(150, 163, 188);
        static readonly Color Ok = Color.FromArgb(120, 220, 150);
        static readonly Color Bad = Color.FromArgb(255, 130, 130);

        readonly CheckBox keep = new CheckBox();
        readonly Label status = new Label();
        readonly Button remove = new Button();
        readonly Button close = new Button();
        readonly string folder;
        bool busy;

        public UninstallForm(string targetFolder)
        {
            folder = targetFolder;

            Text = "Uninstall " + Paths.ProductName;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(478, 300);
            BackColor = Back;
            ForeColor = Ink;
            Font = new Font("Segoe UI", 9f);
            Icon = SystemIcons.Application;

            Label title = new Label();
            title.Text = "REMOVE " + Paths.ProductName.ToUpperInvariant();
            title.Font = new Font("Segoe UI", 13f, FontStyle.Bold);
            title.ForeColor = Accent;
            title.SetBounds(20, 20, 440, 28);
            Controls.Add(title);

            Label blurb = new Label();
            blurb.Text = "This stops the agent and removes it, its autostart and the Control Panel\r\n"
                       + "entry from this PC.\r\n\r\nIt is installed in " + folder;
            blurb.ForeColor = Dim;
            blurb.SetBounds(22, 56, 436, 82);
            Controls.Add(blurb);

            keep.Text = "Keep my sales log and settings";
            keep.ForeColor = Ink;
            keep.Checked = true;
            keep.SetBounds(22, 148, 436, 22);
            Controls.Add(keep);

            Label keepHint = new Label();
            keepHint.Text = "%ProgramData%\\" + Paths.DataName + " holds sales.csv and the admin password.";
            keepHint.ForeColor = Dim;
            keepHint.Font = new Font("Segoe UI", 8.5f);
            keepHint.SetBounds(42, 172, 420, 20);
            Controls.Add(keepHint);

            status.SetBounds(22, 198, 436, 34);
            status.ForeColor = Dim;
            Controls.Add(status);

            remove.Text = "Uninstall";
            remove.SetBounds(224, 244, 118, 34);
            remove.FlatStyle = FlatStyle.Flat;
            remove.FlatAppearance.BorderColor = Color.FromArgb(42, 54, 80);
            remove.BackColor = Accent;
            remove.ForeColor = Color.FromArgb(17, 24, 41);
            remove.UseVisualStyleBackColor = false;
            remove.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            remove.Click += delegate { StartRemove(); };
            Controls.Add(remove);

            close.Text = "Cancel";
            close.SetBounds(350, 244, 108, 34);
            close.FlatStyle = FlatStyle.Flat;
            close.FlatAppearance.BorderColor = Color.FromArgb(42, 54, 80);
            close.BackColor = Card;
            close.ForeColor = Dim;
            close.UseVisualStyleBackColor = false;
            close.Click += delegate { Close(); };
            Controls.Add(close);

            CancelButton = close;
        }

        void SetStatus(string text, Color colour)
        {
            if (InvokeRequired)
            {
                try { BeginInvoke((MethodInvoker)delegate { SetStatus(text, colour); }); }
                catch { }
                return;
            }
            status.Text = text;
            status.ForeColor = colour;
        }

        void StartRemove()
        {
            if (busy) return;
            busy = true;
            remove.Enabled = false;
            close.Enabled = false;
            keep.Enabled = false;
            bool keepData = keep.Checked;
            string target = folder;

            Thread worker = new Thread(delegate()
            {
                string error = Installer.Uninstall(target, keepData, delegate(string line) { SetStatus(line, Dim); });
                Installer.Log(error == null ? "uninstalled " + target : "uninstall failed: " + error);
                try
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        if (error != null)
                        {
                            busy = false;
                            remove.Enabled = true;
                            close.Enabled = true;
                            SetStatus(error, Bad);
                            return;
                        }
                        SetStatus(keepData ? "Removed. Your sales log is still in " + Paths.DataFolder + "." : "Removed.", Ok);
                        System.Windows.Forms.Timer settle = new System.Windows.Forms.Timer();
                        settle.Interval = 1200;
                        settle.Tick += delegate { settle.Stop(); Close(); };
                        settle.Start();
                    });
                }
                catch { }
            });
            worker.IsBackground = true;
            worker.Start();
        }
    }
}
