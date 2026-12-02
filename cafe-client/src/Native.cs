// The part that makes the lock real. Low-level hooks are the only thing a normal
// desktop application can do to hold a keyboard, and they are installed only while
// the machine is locked - the moment an admin takes over they come straight off.
using System;
using System.Diagnostics;
using System.Globalization;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Win32;

namespace JuanFiCafe
{
    [StructLayout(LayoutKind.Sequential)]
    struct KBDLLHOOKSTRUCT
    {
        public uint vkCode;
        public uint scanCode;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct MSLLHOOKSTRUCT
    {
        public Point pt;
        public uint mouseData;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct LASTINPUTINFO
    {
        public uint cbSize;
        public uint dwTime;
    }

    public static class Native
    {
        public const int WH_KEYBOARD_LL = 13;
        public const int WH_MOUSE_LL = 14;
        const int WM_KEYDOWN = 0x0100;
        const int WM_KEYUP = 0x0101;
        const int WM_SYSKEYDOWN = 0x0104;
        const int WM_SYSKEYUP = 0x0105;

        const int VK_CONTROL = 0x11;
        const int VK_MENU = 0x12;
        const int VK_SHIFT = 0x10;
        const int VK_LWIN = 0x5B;
        const int VK_RWIN = 0x5C;
        const int VK_ESCAPE = 0x1B;
        const int VK_TAB = 0x09;
        const int VK_F4 = 0x73;
        const int VK_F12 = 0x7B;
        const int VK_DELETE = 0x2E;

        public delegate IntPtr LowLevelProc(int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        static extern IntPtr SetWindowsHookEx(int idHook, LowLevelProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll")]
        static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll")]
        static extern IntPtr GetModuleHandle(string lpModuleName);

        [DllImport("user32.dll")]
        static extern short GetAsyncKeyState(int vKey);

        [DllImport("user32.dll")]
        static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

        // Held so the garbage collector cannot take the delegates away mid-hook.
        static LowLevelProc keyboardProc;
        static LowLevelProc mouseProc;
        static IntPtr keyboardHook = IntPtr.Zero;
        static IntPtr mouseHook = IntPtr.Zero;

        /// True while the customer is locked out.
        public static bool Swallow;

        /// True while the admin password box has focus: typing must reach it, but
        /// the keys that would step around the lock still get eaten.
        public static bool PasswordMode;

        /// Raised by the hook when the admin combination is pressed, on the UI thread.
        public static event Action AdminHotkey;

        /// The combination that opens the admin prompt. Configurable because a shop
        /// may have a keyboard that has no F12, or a game that eats Ctrl+Alt+F12.
        public static Hotkey Hotkey
        {
            get { return hotkey; }
        }

        static Hotkey hotkey = Hotkey.Parse("Ctrl+Alt+F12");

        public static void SetHotkey(string text)
        {
            hotkey = Hotkey.Parse(text);
            Log.Write("admin hotkey is " + hotkey.Text);
        }

        public static bool HooksInstalled
        {
            get { return keyboardHook != IntPtr.Zero; }
        }

        public static void InstallHooks()
        {
            if (keyboardHook != IntPtr.Zero) return;
            if (keyboardProc == null) keyboardProc = new LowLevelProc(OnKeyboard);
            if (mouseProc == null) mouseProc = new LowLevelProc(OnMouse);
            IntPtr module = GetModuleHandle(null);
            keyboardHook = SetWindowsHookEx(WH_KEYBOARD_LL, keyboardProc, module, 0);
            mouseHook = SetWindowsHookEx(WH_MOUSE_LL, mouseProc, module, 0);
            if (keyboardHook == IntPtr.Zero) Log.Write("keyboard hook refused by Windows");
        }

        public static void RemoveHooks()
        {
            if (keyboardHook != IntPtr.Zero) { UnhookWindowsHookEx(keyboardHook); keyboardHook = IntPtr.Zero; }
            if (mouseHook != IntPtr.Zero) { UnhookWindowsHookEx(mouseHook); mouseHook = IntPtr.Zero; }
        }

        static bool Held(int vk)
        {
            return (GetAsyncKeyState(vk) & 0x8000) != 0;
        }

        /// Ctrl+Alt+F12 is the factory default and stays compiled in: it is printed
        /// on the blocker, on the panel page and in the manual, so it has to keep
        /// working even if the AdminHotkey line has been mistyped.
        static bool MatchesAdminKey(int vk)
        {
            if (vk == VK_F12 && Held(VK_CONTROL) && Held(VK_MENU)) return true;

            Hotkey want = hotkey;
            if (vk != want.Key) return false;
            if (Held(VK_CONTROL) != want.Ctrl) return false;
            if (Held(VK_MENU) != want.Alt) return false;
            if (Held(VK_SHIFT) != want.Shift) return false;
            return true;
        }

        static IntPtr OnKeyboard(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                try
                {
                    KBDLLHOOKSTRUCT info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                    long msg = wParam.ToInt64();
                    bool down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;

                    // The handover key is read on the way in, never passed on, so the
                    // desktop underneath cannot see it.
                    if (down && MatchesAdminKey((int)info.vkCode))
                    {
                        Action handler = AdminHotkey;
                        // This runs inside a user32 callback. Anything thrown here
                        // has no managed frame to unwind into and takes the whole
                        // agent - and the lock - with it.
                        if (handler != null)
                        {
                            try { handler(); }
                            catch (Exception err) { Log.Write("admin hotkey failed: " + err.ToString()); }
                        }
                        return (IntPtr)1;
                    }

                    if (!Swallow) return CallNextHookEx(keyboardHook, nCode, wParam, lParam);

                    if (PasswordMode)
                    {
                        // Let the password box be typed into, but keep the escape hatches
                        // shut: Win, Alt+Tab, Ctrl+Esc, Alt+F4, Ctrl+Alt+Del shortcuts.
                        if (info.vkCode == VK_LWIN || info.vkCode == VK_RWIN) return (IntPtr)1;
                        if (info.vkCode == VK_ESCAPE && Held(VK_MENU)) return (IntPtr)1;
                        if (info.vkCode == VK_ESCAPE && Held(VK_CONTROL)) return (IntPtr)1;
                        if (info.vkCode == VK_TAB && Held(VK_MENU)) return (IntPtr)1;
                        if (info.vkCode == VK_F4 && Held(VK_MENU)) return (IntPtr)1;
                        return CallNextHookEx(keyboardHook, nCode, wParam, lParam);
                    }
                    return (IntPtr)1;
                }
                catch (Exception err)
                {
                    Log.Write("keyboard hook failed: " + err.GetType().Name + ": " + err.Message);
                }
            }
            return CallNextHookEx(keyboardHook, nCode, wParam, lParam);
        }

        static IntPtr OnMouse(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && Swallow && !PasswordMode)
            {
                try
                {
                    long msg = wParam.ToInt64();
                    // Right button, middle button and the wheel go away; a left click can
                    // only ever land on the lock screen, which is fullscreen and topmost.
                    if (msg == 0x0204 || msg == 0x0205 || msg == 0x0207 || msg == 0x0208 ||
                        msg == 0x020A || msg == 0x020B) return (IntPtr)1;
                }
                catch (Exception err)
                {
                    Log.Write("mouse hook failed: " + err.GetType().Name + ": " + err.Message);
                }
            }
            return CallNextHookEx(mouseHook, nCode, wParam, lParam);
        }

        // ------------------------------------------------------ housekeeping

        /// Seconds since anything was typed or clicked. Used to take the machine
        /// back if an admin walks away mid game-update.
        public static double IdleSeconds()
        {
            LASTINPUTINFO info = new LASTINPUTINFO();
            info.cbSize = (uint)Marshal.SizeOf(info);
            if (!GetLastInputInfo(ref info)) return 0;
            return (double)(Environment.TickCount - (int)info.dwTime) / 1000.0;
        }

        public static void BringToFront(Form form)
        {
            if (form == null || form.IsDisposed) return;
            try
            {
                if (!form.TopMost) form.TopMost = true;
                ShowWindow(form.Handle, 5); // SW_SHOW
                SetForegroundWindow(form.Handle);
            }
            catch { }
        }

        const string SystemPolicyKey = @"Software\Microsoft\Windows\CurrentVersion\Policies\System";
        const string ExplorerPolicyKey = @"Software\Microsoft\Windows\CurrentVersion\Policies\Explorer";

        /// Task Manager is the one thing a locked customer could otherwise use to
        /// end the agent, so it is closed for as long as the meter reads zero.
        ///
        /// This is done by closing the window itself, not with the DisableTaskMgr
        /// policy. Everything under ...\CurrentVersion\Policies is readable but not
        /// writable by the account that runs the shop, so that value went in only
        /// while the setup had handed the agent an administrator token - and could
        /// then never be taken back at logon. A PC whose Task Manager stayed dead
        /// forever, ticked or unticked, is exactly what that produced.
        public static void CloseTaskManager()
        {
            Process[] running;
            try { running = Process.GetProcessesByName("taskmgr"); }
            catch (Exception err)
            {
                Log.Write("could not look for Task Manager: " + err.Message);
                return;
            }
            foreach (Process one in running)
            {
                try
                {
                    if (!one.HasExited) one.Kill();
                }
                catch (Exception err)
                {
                    Log.Write("could not close Task Manager: " + err.Message);
                }
                finally
                {
                    try { one.Dispose(); } catch { }
                }
            }
        }

        /// Gives back everything an older build switched off through policy. The
        /// agent can only do half of it - the Policies keys need an administrator -
        /// so the setup calls the same cleanup while it is still elevated.
        public static void ReleaseLockDown()
        {
            foreach (RegistryHive hive in new RegistryHive[] { RegistryHive.LocalMachine, RegistryHive.CurrentUser })
            {
                ClearPolicy(hive, SystemPolicyKey, "DisableTaskMgr");
                ClearPolicy(hive, ExplorerPolicyKey, "NoDesktop");
                ClearPolicy(hive, ExplorerPolicyKey, "NoRun");
            }
        }

        static void ClearPolicy(RegistryHive hive, string path, string name)
        {
            try
            {
                using (RegistryKey baseKey = RegistryKey.OpenBaseKey(hive, RegistryView.Default))
                {
                    // Read before asking to write. Requesting write access to a key
                    // that is merely readable fails on every start, and on a healthy
                    // machine there is nothing to clear in the first place.
                    using (RegistryKey probe = baseKey.OpenSubKey(path, false))
                    {
                        if (probe == null || probe.GetValue(name) == null) return;
                    }
                    using (RegistryKey key = baseKey.OpenSubKey(path, true))
                    {
                        if (key == null) return;
                        key.DeleteValue(name, false);
                    }
                }
            }
            catch (Exception err)
            {
                // Expected when the agent is not elevated: only an administrator can
                // write these keys. Say so by name, so the log explains a PC that
                // still has Task Manager or the icons switched off.
                Log.Write(name + " is still set in " + hive + ": " + err.Message +
                          " - the setup clears it when run as administrator");
            }
        }

        /// Only ever called when the shop turned AutoOff on, or when an admin asks
        /// for it from the settings window.
        public static void Shutdown(string reason)
        {
            Log.Write("shutting down: " + reason);
            try
            {
                Process.Start(new ProcessStartInfo("shutdown.exe", "/s /t 5 /c " + QuoteArg(reason)) { UseShellExecute = false });
            }
            catch (Exception err)
            {
                Log.Write("shutdown failed: " + err.Message);
            }
        }

        public static void Reboot(string reason)
        {
            Log.Write("rebooting: " + reason);
            try
            {
                Process.Start(new ProcessStartInfo("shutdown.exe", "/r /t 5 /c " + QuoteArg(reason)) { UseShellExecute = false });
            }
            catch (Exception err)
            {
                Log.Write("reboot failed: " + err.Message);
            }
        }

        public static void CancelShutdown()
        {
            try { Process.Start(new ProcessStartInfo("shutdown.exe", "/a") { UseShellExecute = false, CreateNoWindow = true }); }
            catch { }
        }

        static string QuoteArg(string value)
        {
            return "\"" + (value ?? "").Replace("\"", "") + "\"";
        }

        public static string FormatClock(double seconds)
        {
            if (double.IsNaN(seconds) || double.IsInfinity(seconds)) return "--:--";
            long total = (long)Math.Max(0, Math.Round(seconds));
            long hours = total / 3600;
            long minutes = (total % 3600) / 60;
            long secs = total % 60;
            if (hours > 0) return string.Format(CultureInfo.InvariantCulture, "{0}:{1:00}:{2:00}", hours, minutes, secs);
            return string.Format(CultureInfo.InvariantCulture, "{0:00}:{1:00}", minutes, secs);
        }
    }
}
