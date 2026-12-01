// A coin dropped while the panel is unreachable still has to be worth money. In
// server mode every pulse is written here first and only forgotten once the panel
// has said it counted it, so a dropped Wi-Fi link costs the customer nothing -
// and the seq makes a retry idempotent on the far side.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace JuanFiCafe
{
    public class CoinEntry
    {
        public long Seq;
        public int Count;
        public string At = "";
    }

    public static class CoinSpool
    {
        // A panel that stays down for a week must not fill the disk. Well past any
        // believable queue, and the oldest entries go first when it is hit.
        const int MaxPending = 500;

        static readonly object gate = new object();
        static readonly List<CoinEntry> pending = new List<CoinEntry>();
        static long lastSeq;
        static bool loaded;

        public static string FilePath
        {
            get { return Path.Combine(Config.Dir, "coins.jsonl"); }
        }

        public static int PendingCount
        {
            get { lock (gate) { Ensure(); return pending.Count; } }
        }

        public static long LastSeq
        {
            get { lock (gate) { Ensure(); return lastSeq; } }
        }

        static void Ensure()
        {
            if (loaded) return;
            loaded = true;
            try
            {
                if (!File.Exists(FilePath)) return;
                foreach (string line in File.ReadAllLines(FilePath))
                {
                    string text = line.Trim();
                    if (text.Length == 0) continue;
                    Dictionary<string, object> row;
                    try { row = MiniJson.ParseObject(text); }
                    catch { continue; }
                    CoinEntry entry = new CoinEntry();
                    entry.Seq = (long)MiniJson.Int(row, "seq", 0);
                    entry.Count = MiniJson.Int(row, "count", 1);
                    entry.At = MiniJson.Str(row, "at", "");
                    if (entry.Seq <= 0 || entry.Count <= 0) continue;
                    pending.Add(entry);
                    if (entry.Seq > lastSeq) lastSeq = entry.Seq;
                }
            }
            catch (Exception err)
            {
                Log.Write("coin spool read failed: " + err.Message);
            }
        }

        /// Records one coin (or a batch) and returns the sequence the panel will
        /// see. Never throws: a coin that cannot be written is still logged.
        public static long Add(int count)
        {
            CoinEntry entry = new CoinEntry();
            entry.Count = count < 1 ? 1 : count;
            entry.At = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
            lock (gate)
            {
                Ensure();
                entry.Seq = ++lastSeq;
                pending.Add(entry);
                bool trimmed = pending.Count > MaxPending;
                if (trimmed)
                {
                    pending.RemoveRange(0, pending.Count - MaxPending);
                    Log.Write("coin spool full - dropped the oldest entries");
                }
                try
                {
                    if (trimmed) Rewrite();
                    else File.AppendAllText(FilePath, Line(entry) + "\r\n", Encoding.UTF8);
                }
                catch (Exception err)
                {
                    Log.Write("coin spool write failed: " + err.Message);
                }
                return entry.Seq;
            }
        }

        /// Oldest first, so the panel's last_coin_seq moves monotonically.
        public static CoinEntry[] Snapshot()
        {
            lock (gate)
            {
                Ensure();
                return pending.ToArray();
            }
        }

        /// The panel counted everything up to this seq; forget it.
        public static void Ack(long seq)
        {
            lock (gate)
            {
                Ensure();
                int removed = pending.RemoveAll(delegate(CoinEntry entry) { return entry.Seq <= seq; });
                if (removed == 0) return;
                try
                {
                    if (pending.Count == 0) File.Delete(FilePath);
                    else Rewrite();
                }
                catch (Exception err)
                {
                    Log.Write("coin spool ack failed: " + err.Message);
                }
            }
        }

        static void Rewrite()
        {
            StringBuilder text = new StringBuilder();
            foreach (CoinEntry entry in pending) text.Append(Line(entry)).Append("\r\n");
            File.WriteAllText(FilePath, text.ToString(), Encoding.UTF8);
        }

        static string Line(CoinEntry entry)
        {
            return "{\"seq\":" + entry.Seq.ToString(CultureInfo.InvariantCulture) +
                   ",\"count\":" + entry.Count.ToString(CultureInfo.InvariantCulture) +
                   ",\"at\":" + MiniJson.Quote(entry.At) + "}";
        }
    }
}
