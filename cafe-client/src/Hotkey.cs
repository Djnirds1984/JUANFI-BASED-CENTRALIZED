// "Ctrl+Alt+F12", parsed once. The combination is a config line because a shop
// with a laptop keyboard, a game that grabs F12, or an owner with a preference
// should not need a new build - but a typo must never leave a machine with no way
// in, so anything unparseable falls back to the factory default.
using System;
using System.Globalization;
using System.Windows.Forms;

namespace JuanFiCafe
{
    public struct Hotkey
    {
        public bool Ctrl;
        public bool Alt;
        public bool Shift;
        public int Key;
        public string Text;

        public const string Default = "Ctrl+Alt+F12";

        public static Hotkey Parse(string raw)
        {
            Hotkey key = new Hotkey();
            string text = (raw ?? "").Trim();
            if (text.Length == 0) text = Default;

            bool anyModifier = false;
            bool anyKey = false;
            foreach (string piece in text.Split('+'))
            {
                string token = piece.Trim();
                if (token.Length == 0) continue;
                string lower = token.ToLowerInvariant();
                if (lower == "ctrl" || lower == "control") { key.Ctrl = true; anyModifier = true; continue; }
                if (lower == "alt") { key.Alt = true; anyModifier = true; continue; }
                if (lower == "shift") { key.Shift = true; anyModifier = true; continue; }
                if (lower == "win" || lower == "windows") continue; // the shell owns that key
                int vk;
                if (TryVirtualKey(token, out vk)) { key.Key = vk; anyKey = true; }
            }

            if (!anyKey)
            {
                // A line that names no key at all ("nonsense", "Ctrl+Alt") must not
                // invent a combination: the shop keeps the combination it knows.
                key.Key = (int)Keys.F12;
                key.Ctrl = true;
                key.Alt = true;
                key.Shift = false;
            }
            else if (!anyModifier)
            {
                // A bare key would fire while a customer is typing, so a combination
                // that names no modifier gets Ctrl for free.
                key.Ctrl = true;
            }

            key.Text = key.Describe();
            return key;
        }

        static bool TryVirtualKey(string token, out int vk)
        {
            vk = 0;
            string upper = token.ToUpperInvariant();
            if (upper.Length == 0) return false;
            if (upper[0] == 'F' && upper.Length >= 2 && upper.Length <= 3)
            {
                int number;
                if (int.TryParse(upper.Substring(1), NumberStyles.Integer, CultureInfo.InvariantCulture, out number) &&
                    number >= 1 && number <= 24)
                {
                    vk = 0x70 + number - 1;
                    return true;
                }
                return false;
            }
            if (upper.Length == 1)
            {
                char c = upper[0];
                if (c >= 'A' && c <= 'Z') { vk = c; return true; }
                if (c >= '0' && c <= '9') { vk = c; return true; }
            }
            switch (upper)
            {
                case "SPACE": vk = 0x20; return true;
                case "INSERT": vk = 0x2D; return true;
                case "DELETE": vk = 0x2E; return true;
                case "HOME": vk = 0x24; return true;
                case "END": vk = 0x23; return true;
                case "PAGEUP": vk = 0x21; return true;
                case "PAGEDOWN": vk = 0x22; return true;
            }
            return false;
        }

        public string Describe()
        {
            string text = "";
            if (Ctrl) text += "Ctrl+";
            if (Alt) text += "Alt+";
            if (Shift) text += "Shift+";
            return text + Name(Key);
        }

        public static string Name(int vk)
        {
            if (vk >= 0x70 && vk <= 0x87) return "F" + (vk - 0x6F).ToString(CultureInfo.InvariantCulture);
            if ((vk >= 'A' && vk <= 'Z') || (vk >= '0' && vk <= '9')) return ((char)vk).ToString();
            if (vk == 0x20) return "Space";
            if (vk == 0x2D) return "Insert";
            if (vk == 0x2E) return "Delete";
            if (vk == 0x24) return "Home";
            if (vk == 0x23) return "End";
            if (vk == 0x21) return "PageUp";
            if (vk == 0x22) return "PageDown";
            return "key " + vk.ToString(CultureInfo.InvariantCulture);
        }
    }
}
