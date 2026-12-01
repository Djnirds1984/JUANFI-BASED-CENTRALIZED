// The standalone meter. When there is no panel there is no expires_at to ask
// about, so the deadline lives here: an absolute UTC instant, folded into
// config.ini before anything is shown, which is what makes a reboot neither a
// way out nor a lost sale.
using System;
using System.Collections.Generic;
using System.Globalization;

namespace JuanFiCafe
{
    public class LocalMeter
    {
        double pesos;
        int granted;
        DateTime? endsAt;
        DateTime? pausedAt;

        public double Pesos { get { return pesos; } }
        public int GrantedMinutes { get { return granted; } }
        public bool Running { get { return endsAt.HasValue && !pausedAt.HasValue; } }

        public static LocalMeter Load()
        {
            LocalMeter meter = new LocalMeter();
            double.TryParse(Config.Get("LocalPesos", "0"), NumberStyles.Float, CultureInfo.InvariantCulture, out meter.pesos);
            meter.granted = Config.GetInt("LocalGranted", 0);
            meter.endsAt = ReadStamp(Config.Get("EndsAt", ""));
            meter.pausedAt = ReadStamp(Config.Get("PausedAt", ""));
            if (meter.pesos < 0) meter.pesos = 0;
            if (meter.granted < 0) meter.granted = 0;
            return meter;
        }

        static DateTime? ReadStamp(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return null;
            DateTime stamp;
            if (DateTime.TryParse(raw, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out stamp)) return stamp.ToUniversalTime();
            return null;
        }

        static string WriteStamp(DateTime? value)
        {
            if (!value.HasValue) return "";
            return value.Value.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture);
        }

        void Save()
        {
            Config.Set("EndsAt", WriteStamp(endsAt));
            Config.Set("PausedAt", WriteStamp(pausedAt));
            Config.Set("LocalPesos", pesos.ToString("0.##", CultureInfo.InvariantCulture));
            Config.Set("LocalGranted", granted.ToString(CultureInfo.InvariantCulture));
            Config.Save();
        }

        public int RemainingSeconds
        {
            get
            {
                if (!endsAt.HasValue) return 0;
                // Paused time is measured from the instant it stopped, so the
                // customer is not charged for staring at the blocked desktop.
                DateTime reference = pausedAt.HasValue ? pausedAt.Value : DateTime.UtcNow;
                double left = (endsAt.Value - reference).TotalSeconds;
                return left <= 0 ? 0 : (int)Math.Floor(left);
            }
        }

        /// Coins in, minutes out. The total is recomputed from the pesos inserted so
        /// far, so ten one-peso coins buy exactly what one ten-peso coin buys and
        /// nobody loses a fraction to rounding.
        public int AddPesos(double value, List<Rate> rates)
        {
            if (value <= 0) return 0;
            pesos += value;
            int total = RateBook.MinutesFor(rates, pesos);
            int extra = total - granted;
            if (extra < 0) extra = 0;
            if (extra == 0)
            {
                Save();
                return 0;
            }
            // Time already banked is kept: the new minutes hang off the old
            // deadline, never restart it.
            DateTime basis = endsAt.HasValue && endsAt.Value > DateTime.UtcNow ? endsAt.Value : DateTime.UtcNow;
            endsAt = basis.AddMinutes(extra);
            granted = total;
            Save();
            return extra;
        }

        /// Resume the customer clock where it stopped.
        public void Start()
        {
            if (!endsAt.HasValue) return;
            int left = RemainingSeconds;
            endsAt = DateTime.UtcNow.AddSeconds(left);
            pausedAt = null;
            Save();
        }

        public void Pause()
        {
            if (!endsAt.HasValue) return;
            int left = RemainingSeconds;
            endsAt = DateTime.UtcNow.AddSeconds(left);
            pausedAt = DateTime.UtcNow;
            Save();
        }

        /// The shop cleared the machine: no money, no time.
        public void Reset()
        {
            pesos = 0;
            granted = 0;
            endsAt = null;
            pausedAt = null;
            Save();
        }

        /// Short line for the settings tab, so the shop can see what the PC thinks
        /// it is holding without opening the file.
        public string Describe()
        {
            if (!endsAt.HasValue) return "no time banked";
            string clock = Native.FormatClock(RemainingSeconds);
            string state = pausedAt.HasValue ? "held at " : "running, ";
            return state + clock + " left from " + Rate.Money(pesos) + " in coins";
        }
    }
}
