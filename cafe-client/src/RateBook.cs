// "15 Minutes#15#10|1 Hour#60#20" is the price list the shop already types on
// the panel. The standalone agent reads the exact same shape, so a list can be
// moved between the two without being retyped, and the blocker can show prices
// the customer recognises.
using System;
using System.Collections.Generic;
using System.Globalization;

namespace JuanFiCafe
{
    public class Rate
    {
        public string Label = "";
        public int Minutes;
        public double Amount;

        public string PriceText
        {
            get { return Money(Amount) + "  -  " + Describe(Minutes); }
        }

        public static string Money(double value)
        {
            return "P" + value.ToString(value == Math.Floor(value) ? "0" : "0.00", CultureInfo.InvariantCulture);
        }

        public static string Describe(int minutes)
        {
            if (minutes >= 60 && minutes % 60 == 0) return (minutes / 60) + " hour" + (minutes == 60 ? "" : "s");
            return minutes + " min";
        }
    }

    public static class RateBook
    {
        /// A shop that never opened the Rates tab still has to charge something, and
        /// five minutes per peso is the number every pisonet in the country uses.
        public const int FallbackMinutesPerPeso = 5;

        public static List<Rate> Parse(string raw)
        {
            List<Rate> rates = new List<Rate>();
            if (string.IsNullOrEmpty(raw)) return rates;
            foreach (string chunk in raw.Split('|'))
            {
                string line = chunk.Trim();
                if (line.Length == 0) continue;
                string[] parts = line.Split('#');
                if (parts.Length < 3) continue;
                int minutes;
                double amount;
                if (!int.TryParse(parts[1].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out minutes)) continue;
                if (!double.TryParse(parts[2].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out amount)) continue;
                if (minutes <= 0 || amount <= 0) continue;
                string label = parts[0].Trim();
                if (label.Length == 0) label = Rate.Describe(minutes);
                Rate rate = new Rate();
                rate.Label = label;
                rate.Minutes = minutes;
                rate.Amount = Math.Round(amount, 2);
                rates.Add(rate);
            }
            return rates;
        }

        public static string Format(List<Rate> rates)
        {
            if (rates == null || rates.Count == 0) return "";
            List<string> lines = new List<string>();
            foreach (Rate rate in rates)
            {
                lines.Add(rate.Label + "#" + rate.Minutes.ToString(CultureInfo.InvariantCulture) + "#" +
                          rate.Amount.ToString("0.##", CultureInfo.InvariantCulture));
            }
            return string.Join("|", lines.ToArray());
        }

        /// The cheapest package the customer can afford right now. Used for the
        /// "next coin buys ..." line on the blocker, not to move money.
        public static Rate CheapestFit(List<Rate> rates, double pesos)
        {
            Rate best = null;
            if (rates == null) return null;
            foreach (Rate rate in rates)
            {
                if (rate.Amount > pesos + 0.0001) continue;
                if (best == null || rate.Amount < best.Amount ||
                    (rate.Amount == best.Amount && rate.Minutes > best.Minutes)) best = rate;
            }
            return best;
        }

        /// The linear coin rate: the first priced entry defines how many minutes one
        /// peso buys. Packages with a discount stay a counter sale, which is what
        /// keeps a coin slot honest - it can only ever pay the base rate.
        public static double MinutesPerPeso(List<Rate> rates)
        {
            if (rates != null)
            {
                foreach (Rate rate in rates)
                {
                    if (rate.Amount <= 0 || rate.Minutes <= 0) continue;
                    return rate.Minutes / rate.Amount;
                }
            }
            return FallbackMinutesPerPeso;
        }

        public static int MinutesFor(List<Rate> rates, double pesos)
        {
            if (pesos <= 0) return 0;
            double minutes = Math.Round(pesos * MinutesPerPeso(rates), MidpointRounding.AwayFromZero);
            return minutes < 1 ? 1 : (int)minutes;
        }

        /// What the blocker prints. Kept here so both the lock screen and the
        /// settings tab show the same words.
        public static List<string> Lines(List<Rate> rates)
        {
            List<string> lines = new List<string>();
            if (rates == null) return lines;
            foreach (Rate rate in rates) lines.Add(rate.PriceText);
            return lines;
        }
    }
}
