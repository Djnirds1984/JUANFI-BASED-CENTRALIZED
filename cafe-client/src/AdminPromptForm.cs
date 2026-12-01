// The shop owner's way in. The admin hotkey opens this box; the password is
// checked on the PC first (PBKDF2) and only then, when this machine has no
// password of its own, by the panel. A standalone box therefore never needs a
// network to let its owner in, and a stolen desktop still yields no secret.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Threading;
using System.Windows.Forms;

namespace JuanFiCafe
{
    public class AdminPromptForm : Form
    {
        readonly TextBox box = new TextBox();
        readonly Button okay = new Button();
        readonly Button cancel = new Button();
        readonly CheckBox remember = new CheckBox();
        readonly Label hint = new Label();
        readonly Label title = new Label();
        bool done;

        public AdminPromptForm()
        {
            Text = "Shop owner";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(440, 258);
            TopMost = true;
            BackColor = Color.FromArgb(17, 24, 41);
            KeyPreview = true;

            title.Text = "ADMIN UNLOCK";
            title.Font = new Font("Segoe UI", 15f, FontStyle.Bold);
            title.ForeColor = Color.FromArgb(255, 176, 32);
            title.TextAlign = ContentAlignment.MiddleCenter;
            title.SetBounds(0, 22, 440, 34);
            Controls.Add(title);

            hint.Text = Config.ServerMode
                ? "The customer's remaining time is frozen while you use this PC."
                : "Standalone machine: the password is checked on this PC.";
            hint.ForeColor = Color.FromArgb(150, 163, 188);
            hint.Font = new Font("Segoe UI", 9.5f);
            hint.TextAlign = ContentAlignment.MiddleCenter;
            hint.SetBounds(10, 58, 420, 40);
            Controls.Add(hint);

            box.SetBounds(70, 106, 300, 30);
            box.Font = new Font("Segoe UI", 14f);
            box.UseSystemPasswordChar = true;
            box.TabStop = true;
            Controls.Add(box);

            remember.Text = "Save this password on this PC";
            remember.ForeColor = Color.FromArgb(150, 163, 188);
            remember.Font = new Font("Segoe UI", 9f);
            remember.SetBounds(70, 140, 300, 22);
            remember.Visible = !AdminAuth.HasLocal;
            Controls.Add(remember);

            okay.Text = "Unlock";
            okay.SetBounds(70, 170, 140, 38);
            okay.FlatStyle = FlatStyle.Flat;
            okay.ForeColor = Color.White;
            okay.BackColor = Color.FromArgb(36, 46, 70);
            okay.Click += delegate { Try(); };
            Controls.Add(okay);

            cancel.Text = "Cancel";
            cancel.SetBounds(230, 170, 140, 38);
            cancel.FlatStyle = FlatStyle.Flat;
            cancel.ForeColor = Color.FromArgb(150, 163, 188);
            cancel.BackColor = Color.FromArgb(26, 34, 54);
            cancel.Click += delegate { Close(); };
            Controls.Add(cancel);

            AcceptButton = okay;
            KeyDown += delegate(object s, KeyEventArgs e)
            {
                if (e.KeyCode == Keys.Escape) { Close(); e.Handled = true; }
            };
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            Native.PasswordMode = true;
            Native.BringToFront(this);
            box.Focus();
            box.SelectAll();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            Native.PasswordMode = false;
            base.OnFormClosed(e);
            Agent.PromptClosed();
        }

        void Try()
        {
            if (done) return;
            string password = box.Text;
            if (password.Length == 0) { Fail("Type the admin password."); return; }

            if (AdminAuth.HasLocal)
            {
                // Local first, and no network call at all: the shop's own PC must
                // open with the shop's own password even in a blackout.
                if (!AdminAuth.Verify(Config.Get("AdminHash", ""), password)) { Fail("Wrong password."); return; }
                done = true;
                Close();
                Agent.PasswordAccepted(password);
                return;
            }

            // No local password: the panel decides, exactly as it did in 1.0.
            string token = Config.Token;
            if (!Config.ServerMode || token.Length == 0)
            {
                // Nothing can check this. Say so rather than pretending.
                Fail("No admin password is set on this PC. Set one in Settings.");
                return;
            }

            done = true;
            okay.Enabled = false;
            cancel.Enabled = false;
            remember.Enabled = false;
            hint.Text = "Checking with the panel...";
            hint.ForeColor = Color.FromArgb(150, 163, 188);

            Thread worker = new Thread(delegate()
            {
                Reply reply = PanelClient.Unlock(token, password);
                Done(reply, password);
            });
            worker.IsBackground = true;
            worker.Start();
        }

        void Done(Reply reply, string password)
        {
            if (IsDisposed) return;
            try
            {
                BeginInvoke((MethodInvoker)delegate
                {
                    if (IsDisposed) return;
                    done = false;
                    okay.Enabled = true;
                    cancel.Enabled = true;
                    remember.Enabled = true;
                    if (!reply.Ok) { Fail(reply.ErrorText); return; }
                    if (remember.Checked)
                    {
                        AdminAuth.SetPassword(password);
                        Log.Write("admin password stored on this PC");
                    }
                    Dictionary<string, object> state = reply.Json["state"] as Dictionary<string, object>;
                    Close();
                    Agent.PanelUnlocked(state);
                });
            }
            catch { }
        }

        void Fail(string message)
        {
            hint.Text = message;
            hint.ForeColor = Color.FromArgb(255, 106, 106);
            box.SelectAll();
            box.Focus();
            done = false;
            okay.Enabled = true;
            cancel.Enabled = true;
            remember.Enabled = true;
        }
    }

    /// What comes after a good password: hand the desktop over, or just open the
    /// settings while the customer's lock stays up.
    public class AdminChoiceForm : Form
    {
        public AdminChoiceForm(string note)
        {
            Text = "Shop owner";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(460, 250);
            TopMost = true;
            BackColor = Color.FromArgb(17, 24, 41);

            Label title = new Label();
            title.Text = "ADMIN";
            title.Font = new Font("Segoe UI", 15f, FontStyle.Bold);
            title.ForeColor = Color.FromArgb(255, 176, 32);
            title.TextAlign = ContentAlignment.MiddleCenter;
            title.SetBounds(0, 20, 460, 34);
            Controls.Add(title);

            Label hint = new Label();
            hint.Text = note;
            hint.ForeColor = Color.FromArgb(150, 163, 188);
            hint.Font = new Font("Segoe UI", 9.5f);
            hint.TextAlign = ContentAlignment.MiddleCenter;
            hint.SetBounds(20, 56, 420, 44);
            Controls.Add(hint);

            Button unlock = Button("Unlock desktop", 20, 116, 200, 42, Color.FromArgb(122, 32, 32));
            unlock.Click += delegate { Close(); Agent.ChoiceUnlock(); };
            Controls.Add(unlock);

            Button settings = Button("Settings only", 240, 116, 200, 42, Color.FromArgb(36, 46, 70));
            settings.Click += delegate { Close(); Agent.ChoiceSettings(); };
            Controls.Add(settings);

            Button cancel = Button("Cancel", 130, 172, 200, 36, Color.FromArgb(26, 34, 54));
            cancel.ForeColor = Color.FromArgb(150, 163, 188);
            cancel.Click += delegate { Close(); };
            Controls.Add(cancel);
        }

        static Button Button(string text, int x, int y, int w, int h, Color back)
        {
            Button button = new Button();
            button.Text = text;
            button.SetBounds(x, y, w, h);
            button.FlatStyle = FlatStyle.Flat;
            button.Font = new Font("Segoe UI", 10f);
            button.ForeColor = Color.White;
            button.BackColor = back;
            return button;
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            base.OnFormClosed(e);
            Agent.ChoiceClosed();
        }
    }
}
