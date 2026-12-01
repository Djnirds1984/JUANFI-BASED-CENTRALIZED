// The only ledger a standalone pisonet has is this file. One row per coin and
// one row per admin event, comma separated, so the shop owner can open it in
// Excel - or hand it to a bookkeeper - without any tool of ours.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace JuanFiCafe
{
    public static class Sales
    {
        public const string Header = "when,machine,mode,event,pesos,minutes,detail";

        static readonly object gate = new object();

        public static string FilePath
        {
            get { return Path.Combine(Config.Dir, "sales.csv"); }
        }

        /// Appends one sale. Never throws: a full disk must not stop the lock
        /// screen from coming back up.
        public static void Append(string machine, string mode, string what, double pesos, int minutes, string detail)
        {
            try
            {
                lock (gate)
                {
                    bool fresh = !File.Exists(FilePath) || new FileInfo(FilePath).Length == 0;
                    StringBuilder line = new StringBuilder();
                    if (fresh) line.Append(Header).Append("\r\n");
                    line.Append(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture)).Append(',');
                    line.Append(Field(machine)).Append(',');
                    line.Append(Field(mode)).Append(',');
                    line.Append(Field(what)).Append(',');
                    line.Append(pesos.ToString("0.00", CultureInfo.InvariantCulture)).Append(',');
                    line.Append(minutes.ToString(CultureInfo.InvariantCulture)).Append(',');
                    line.Append(Field(detail)).Append("\r\n");
                    File.AppendAllText(FilePath, line.ToString(), Encoding.UTF8);
                }
            }
            catch (Exception err)
            {
                Log.Write("sales append failed: " + err.Message);
            }
        }

        static string Field(string value)
        {
            string text = value == null ? "" : value.Replace("\r", " ").Replace("\n", " ");
            if (text.IndexOf(',') >= 0 || text.IndexOf('"') >= 0) return "\"" + text.Replace("\"", "\"\"") + "\"";
            return text;
        }

        /// The last few rows, newest last, for the Sales tab and the selftest.
        public static List<string> Tail(int rows)
        {
            List<string> lines = new List<string>();
            try
            {
                lock (gate)
                {
                    if (!File.Exists(FilePath)) return lines;
                    string[] all = File.ReadAllLines(FilePath);
                    int start = Math.Max(0, all.Length - Math.Max(1, rows));
                    for (int i = start; i < all.Length; i++) lines.Add(all[i]);
                }
            }
            catch (Exception err)
            {
                Log.Write("sales read failed: " + err.Message);
            }
            return lines;
        }

        /// Coin money taken today, so the shop can see the day's take without Excel.
        public static double Today()
        {
            double total = 0;
            string stamp = DateTime.Now.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            foreach (string line in Tail(5000))
            {
                if (!line.StartsWith(stamp)) continue;
                string[] cells = line.Split(',');
                if (cells.Length < 5) continue;
                double value;
                if (double.TryParse(cells[4], NumberStyles.Float, CultureInfo.InvariantCulture, out value)) total += value;
            }
            return total;
        }
    }
}
