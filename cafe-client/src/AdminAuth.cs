// The shop owner's password, checked on the PC itself. The agent is often the
// only thing running in a LAN with no panel, so "ask the server" cannot be the
// only way in - but a plain hash in a config file would be a welcome mat, hence
// PBKDF2 with a per-machine salt and a deliberately slow iteration count.
using System;
using System.Globalization;
using System.Security.Cryptography;

namespace JuanFiCafe
{
    public static class AdminAuth
    {
        public const int Iterations = 120000;
        const int SaltBytes = 16;
        const int HashBytes = 32;
        const string Prefix = "pbkdf2";

        /// True when this PC has a password of its own. An empty AdminHash is not
        /// "no protection on purpose" - it means the panel decides, if there is one.
        public static bool HasLocal
        {
            get { return !string.IsNullOrEmpty(Config.Get("AdminHash", "").Trim()); }
        }

        public static string Hash(string password)
        {
            byte[] salt = new byte[SaltBytes];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider())
            {
                rng.GetBytes(salt);
            }
            byte[] hash = Derive(password, salt, Iterations);
            return Prefix + "$" + Iterations.ToString(CultureInfo.InvariantCulture) + "$" +
                   Convert.ToBase64String(salt) + "$" + Convert.ToBase64String(hash);
        }

        static byte[] Derive(string password, byte[] salt, int iterations)
        {
            using (Rfc2898DeriveBytes pbkdf2 = new Rfc2898DeriveBytes(password ?? "", salt, iterations))
            {
                return pbkdf2.GetBytes(HashBytes);
            }
        }

        /// True only for a hash this class wrote and a password that derives to it.
        public static bool Verify(string stored, string password)
        {
            if (string.IsNullOrEmpty(stored)) return false;
            string[] parts = stored.Trim().Split('$');
            if (parts.Length != 4 || parts[0] != Prefix) return false;
            int iterations;
            if (!int.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out iterations)) return false;
            if (iterations < 1000 || iterations > 2000000) return false;
            byte[] salt, expected;
            try
            {
                salt = Convert.FromBase64String(parts[2]);
                expected = Convert.FromBase64String(parts[3]);
            }
            catch { return false; }
            if (salt.Length < 8 || expected.Length < 16) return false;
            byte[] actual = Derive(password, salt, iterations);
            return Same(actual, expected);
        }

        /// Constant time: a comparison that bails out early leaks how much of the
        /// hash was guessed, which is the one thing a slow hash is protecting.
        static bool Same(byte[] a, byte[] b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            int diff = 0;
            for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
            return diff == 0;
        }

        public static void SetPassword(string password)
        {
            string hash = string.IsNullOrEmpty(password) ? "" : Hash(password);
            Config.Set("AdminHash", hash);
            Config.Save();
        }

        /// A readable strength note for the settings tab. Short is allowed - this is
        /// a shop counter, not a bank - but it has to be said out loud.
        public static string Strength(string password)
        {
            if (string.IsNullOrEmpty(password)) return "empty";
            if (password.Length < 4) return "too short";
            if (password.Length < 8) return "ok";
            return "strong";
        }

        public static string Describe
        {
            get
            {
                string hash = Config.Get("AdminHash", "").Trim();
                if (hash.Length == 0) return "not set on this PC";
                return "set on this PC (" + Prefix + ", " + Iterations.ToString(CultureInfo.InvariantCulture) + " rounds)";
            }
        }
    }
}
