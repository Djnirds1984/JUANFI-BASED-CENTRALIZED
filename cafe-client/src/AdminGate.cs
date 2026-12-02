// The shop owner's way in, in one place so the blocker's own login panel and
// anything else that asks for the password cannot drift apart: the PBKDF2 hash on
// this PC first (a standalone box must open in a blackout), the panel only when
// this machine has no password of its own.
using System;
using System.Collections.Generic;
using System.Threading;

namespace JuanFiCafe
{
    public static class AdminGate
    {
        /// True when a password can actually be checked: a hash on this PC, or a
        /// panel this machine already holds a token for.
        public static bool CanCheck
        {
            get { return AdminAuth.HasLocal || (Config.ServerMode && Config.Token.Length > 0); }
        }

        /// Settings can change the panel address, the rates and the admin password,
        /// so it is behind the password too once this PC is managed at all. Only a
        /// machine with nothing to check yet (a fresh install with no hash and no
        /// panel token) opens it freely - otherwise the technician could never point
        /// the PC at the panel, and Settings alone never hands the desktop over.
        public static bool SettingsNeedsPassword
        {
            get { return CanCheck; }
        }

        /// onOk receives the panel's state dictionary for a panel check and null
        /// for a local hash check. Both callbacks arrive on the UI thread.
        public static void Verify(string password, Action<Dictionary<string, object>> onOk, Action<string> onFail)
        {
            if (password == null) password = "";
            if (password.Length == 0)
            {
                Agent.Post(delegate { onFail("Type the admin password."); });
                return;
            }

            string localHash = Config.Get("AdminHash", "").Trim();
            if (localHash.Length > 0)
            {
                Thread worker = new Thread(delegate()
                {
                    bool good = AdminAuth.Verify(localHash, password);
                    Agent.Post(delegate
                    {
                        if (good) onOk(null);
                        else onFail("Wrong password.");
                    });
                });
                worker.IsBackground = true;
                worker.Name = "admin-check";
                worker.Start();
                return;
            }

            string token = Config.Token;
            if (!Config.ServerMode || token.Length == 0)
            {
                Agent.Post(delegate { onFail("No admin password is set on this PC."); });
                return;
            }

            Thread panel = new Thread(delegate()
            {
                Reply reply = PanelClient.Unlock(token, password);
                Agent.Post(delegate
                {
                    if (!reply.Ok) { onFail(reply.ErrorText); return; }
                    onOk(reply.Json["state"] as Dictionary<string, object>);
                });
            });
            panel.IsBackground = true;
            panel.Name = "admin-check";
            panel.Start();
        }
    }
}
