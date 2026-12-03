// The proof that the arithmetic which takes money is right, run on the machine
// that will take it:
//
//   Aircoins_cafeclient.exe --selftest C:\temp\selftest.txt
//
// One PASS/FAIL line per check, exit code 0 when everything passed and 2 when
// anything failed, so build.ps1 and selftest.ps1 can run it without installing a
// test framework on a cafe PC. Every check happens in a throwaway folder, so a
// run on a live machine cannot disturb the shop's real timer or config.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace JuanFiCafe
{
    public static class SelfTest
    {
        delegate string Check();

        /// Returns true when this process was only launched to run the tests.
        public static bool Run(string[] args)
        {
            int at = Array.IndexOf(args, "--selftest");
            if (at < 0) return false;

            string target = Path.Combine(Path.GetTempPath(), "aircoins-selftest.txt");
            if (at + 1 < args.Length)
            {
                string given = (args[at + 1] ?? "").Trim();
                if (given.Length > 0 && !given.StartsWith("--")) target = given;
            }

            int failed = Execute(target);
            Environment.Exit(failed == 0 ? 0 : 2);
            return true;
        }

        static int Execute(string target)
        {
            // Only the selftest ever moves the config directory, and it never moves
            // it back: the real file is never read, written, or locked by a test.
            string sandbox = Path.Combine(Path.GetTempPath(),
                "aircoins-selftest-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            Config.OverrideDir(sandbox);
            Config.Load();

            List<string> report = new List<string>();
            int failures = 0;

            Expect(report, ref failures, "rate list parsing", RatesParse);
            Expect(report, ref failures, "rate fallback", RatesFallback);
            Expect(report, ref failures, "admin password hash", PasswordHash);
            Expect(report, ref failures, "standalone meter credits coins", MeterAdd);
            Expect(report, ref failures, "standalone meter pause and resume", MeterPause);
            Expect(report, ref failures, "standalone meter after expiry", MeterExpiry);
            Expect(report, ref failures, "sales log rows", SalesLedger);
            Expect(report, ref failures, "config save and reload", ConfigRoundTrip);
            Expect(report, ref failures, "mode selection", ModeSelection);
            Expect(report, ref failures, "version comparison", VersionOrder);
            Expect(report, ref failures, "admin hotkey parsing", Hotkeys);
            Expect(report, ref failures, "panel reply parsing", PanelReply);
            Expect(report, ref failures, "coin pulse edges", PulseEdges);

            try { Directory.Delete(sandbox, true); }
            catch { }

            report.Insert(0, "AirCoins Cafe Client " + Config.Version + " selftest  " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture));
            report.Add(failures == 0 ? "RESULT PASS" : "RESULT FAIL (" + failures.ToString(CultureInfo.InvariantCulture) + ")");

            try
            {
                string folder = Path.GetDirectoryName(target);
                if (!string.IsNullOrEmpty(folder)) Directory.CreateDirectory(folder);
                File.WriteAllLines(target, report.ToArray(), new UTF8Encoding(false));
            }
            catch
            {
                // Nothing can be reported, so the exit code has to carry the news.
                return failures == 0 ? 1 : failures;
            }
            return failures;
        }

        static void Expect(List<string> report, ref int failures, string name, Check check)
        {
            string problem;
            try
            {
                problem = check();
            }
            catch (Exception err)
            {
                problem = "threw " + err.GetType().Name + ": " + err.Message;
            }
            if (problem == null)
            {
                report.Add("PASS  " + name);
                return;
            }
            failures++;
            report.Add("FAIL  " + name + " - " + problem);
        }

        // ------------------------------------------------------------- rates

        static string RatesParse()
        {
            List<Rate> rates = RateBook.Parse("15 Minutes#15#10|1 Hour#60#20|junk|#x#y|Broken#0#0");
            if (rates.Count != 2) return "expected 2 usable rates, got " + rates.Count;
            if (rates[0].Minutes != 15 || Math.Abs(rates[0].Amount - 10) > 0.001) return "first rate is " + rates[0].Label;
            if (rates[1].Minutes != 60 || Math.Abs(rates[1].Amount - 20) > 0.001) return "second rate is " + rates[1].Label;

            double perPeso = RateBook.MinutesPerPeso(rates);
            if (Math.Abs(perPeso - 1.5) > 0.0001) return "minutes per peso " + perPeso.ToString(CultureInfo.InvariantCulture);
            if (RateBook.MinutesFor(rates, 10) != 15) return "10 pesos bought " + RateBook.MinutesFor(rates, 10) + " minutes";
            if (RateBook.MinutesFor(rates, 1) != 2) return "1 peso bought " + RateBook.MinutesFor(rates, 1) + " minutes, expected 2";

            Rate fit = RateBook.CheapestFit(rates, 10);
            if (fit == null || Math.Abs(fit.Amount - 10) > 0.001) return "cheapest fit at 10 pesos is " + (fit == null ? "nothing" : fit.Label);
            if (RateBook.CheapestFit(rates, 5) != null) return "5 pesos matched a package it cannot afford";

            string text = RateBook.Format(rates);
            if (text != "15 Minutes#15#10|1 Hour#60#20") return "format wrote " + text;
            return null;
        }

        static string RatesFallback()
        {
            List<Rate> none = RateBook.Parse("");
            if (none.Count != 0) return "empty list parsed into " + none.Count;
            if (RateBook.MinutesPerPeso(none) != RateBook.FallbackMinutesPerPeso) return "fallback rate is " + RateBook.MinutesPerPeso(none);
            if (RateBook.MinutesFor(none, 1) != RateBook.FallbackMinutesPerPeso) return "a peso bought " + RateBook.MinutesFor(none, 1) + " minutes with no rates set";
            return null;
        }

        // ---------------------------------------------------------- password

        static string PasswordHash()
        {
            string stored = AdminAuth.Hash("sari-sari");
            if (!stored.StartsWith("pbkdf2$")) return "stored form is " + stored;
            if (!AdminAuth.Verify(stored, "sari-sari")) return "the correct password was rejected";
            if (AdminAuth.Verify(stored, "sari_sari")) return "a wrong password was accepted";
            if (AdminAuth.Verify("", "sari-sari")) return "an empty hash accepted a password";
            if (AdminAuth.Verify("pbkdf2$10$AAAA$BBBB", "sari-sari")) return "a weak iteration count accepted a password";
            if (!AdminAuth.Verify(stored, "sari-sari")) return "verification is not repeatable";
            return null;
        }

        // ------------------------------------------------------------- meter

        static string MeterAdd()
        {
            List<Rate> rates = RateBook.Parse("15 Minutes#15#10");
            LocalMeter meter = LocalMeter.Load();
            meter.Reset();
            if (meter.RemainingSeconds != 0) return "a reset meter still shows " + meter.RemainingSeconds + " seconds";

            int first = meter.AddPesos(10, rates);
            if (first != 15) return "10 pesos bought " + first + " minutes";
            if (meter.GrantedMinutes != 15) return "granted total is " + meter.GrantedMinutes;
            if (meter.RemainingSeconds < 895 || meter.RemainingSeconds > 900) return "remaining is " + meter.RemainingSeconds + " seconds";

            // 11 pesos at 1.5 minutes per peso is 16.5, which rounds up to 17.
            int second = meter.AddPesos(1, rates);
            if (second != 2) return "the next peso bought " + second + " minutes";
            if (meter.GrantedMinutes != 17) return "granted total is " + meter.GrantedMinutes;

            LocalMeter reloaded = LocalMeter.Load();
            if (Math.Abs(reloaded.Pesos - 11) > 0.001) return "the file holds " + reloaded.Pesos + " pesos";
            if (reloaded.GrantedMinutes != 17) return "the file holds " + reloaded.GrantedMinutes + " minutes granted";
            if (reloaded.RemainingSeconds < 1010 || reloaded.RemainingSeconds > 1020) return "the file holds " + reloaded.RemainingSeconds + " seconds";
            return null;
        }

        static string MeterPause()
        {
            LocalMeter meter = LocalMeter.Load();
            int before = meter.RemainingSeconds;
            meter.Pause();
            if (meter.Running) return "the meter is still running after a pause";
            if (meter.RemainingSeconds != before) return "pausing moved the clock from " + before + " to " + meter.RemainingSeconds;

            // A paused meter is measured from the instant it stopped, so sleeping on
            // the lock screen must not cost the customer a second.
            System.Threading.Thread.Sleep(1100);
            if (LocalMeter.Load().RemainingSeconds != before) return "the clock drained while paused";

            meter.Start();
            if (!meter.Running) return "start did not resume the meter";
            int resumed = meter.RemainingSeconds;
            if (Math.Abs(resumed - before) > 2) return "resumed at " + resumed + " instead of " + before;
            return null;
        }

        static string MeterExpiry()
        {
            // What a reboot finds after the customer let the time run out: the next
            // coin must start from now, never extend the stale deadline.
            Config.Set("EndsAt", DateTime.UtcNow.AddMinutes(-30).ToString("o", CultureInfo.InvariantCulture));
            Config.Set("PausedAt", "");
            Config.Set("LocalPesos", "0");
            Config.Set("LocalGranted", "0");
            Config.Save();

            LocalMeter expired = LocalMeter.Load();
            if (expired.RemainingSeconds != 0) return "an expired deadline still reads " + expired.RemainingSeconds + " seconds";
            int added = expired.AddPesos(1, RateBook.Parse("15 Minutes#15#10"));
            if (added != 2) return "the first coin after expiry bought " + added + " minutes";
            if (expired.RemainingSeconds < 115 || expired.RemainingSeconds > 120) return "the first coin after expiry started at " + expired.RemainingSeconds + " seconds";
            return null;
        }

        // ------------------------------------------------------------- sales

        static string SalesLedger()
        {
            string path = Sales.FilePath;
            try { if (File.Exists(path)) File.Delete(path); }
            catch { }

            Sales.Append("CAFE-01", "standalone", "coin", 10, 15, "selftest");
            if (!File.Exists(path)) return "no file was created at " + path;
            string[] lines = File.ReadAllLines(path);
            if (lines.Length != 2) return "expected a header and one row, got " + lines.Length + " lines";
            if (lines[0] != Sales.Header) return "header reads " + lines[0];
            if (lines[1].IndexOf(",coin,", StringComparison.Ordinal) < 0) return "row reads " + lines[1];
            if (lines[1].IndexOf("202", StringComparison.Ordinal) < 0) return "row has no timestamp: " + lines[1];
            if (Sales.Today() < 10) return "today's take came back as " + Sales.Today().ToString(CultureInfo.InvariantCulture);

            // A shop named "Cafe, Piso 2" must not split into two columns.
            Sales.Append("CAFE,01", "standalone", "admin", 0, 0, "quoted");
            string last = Sales.Tail(1)[0];
            if (last.IndexOf("\"CAFE,01\"", StringComparison.Ordinal) < 0) return "a comma was not quoted: " + last;
            return null;
        }

        // ------------------------------------------------------------ config

        static string ConfigRoundTrip()
        {
            string shop = "Juan's Cafe, Piso 2";
            Config.Set("ShopName", shop);
            Config.Set("CoinValue", "5");
            Config.Set("TimerSide", "left");
            Config.Set("AdminHotkey", "Ctrl+Shift+M");
            Config.Save();

            Config.Load();
            if (Config.Get("ShopName", "") != shop) return "the shop name came back as " + Config.Get("ShopName", "(empty)");
            if (Config.ShopName != shop) return "the ShopName property reads " + Config.ShopName;
            if (Config.GetInt("CoinValue", 0) != 5) return "the coin value reads " + Config.GetInt("CoinValue", 0);
            if (Math.Abs(Config.CoinValue - 5) > 0.001) return "the CoinValue property reads " + Config.CoinValue.ToString(CultureInfo.InvariantCulture);
            if (Config.Get("TimerSide", "") != "left") return "the timer side reads " + Config.Get("TimerSide", "");
            if (Hotkey.Parse(Config.Get("AdminHotkey", Hotkey.Default)).Describe() != "Ctrl+Shift+M") return "the saved hotkey did not survive";
            return null;
        }

        static string ModeSelection()
        {
            Config.Set("Mode", "");
            Config.Set("Server", "");
            Config.Set("Token", "");
            if (Config.Mode != "standalone") return "a blank config chose " + Config.Mode;
            if (Config.ServerMode) return "a blank config reports server mode";

            // An upgraded 1.0 machine has a token and no Mode line; it must stay
            // a panel machine instead of quietly becoming standalone.
            Config.Set("Token", "0123456789abcdef");
            if (Config.Mode != "server") return "a machine with a token chose " + Config.Mode;

            Config.Set("Mode", "standalone");
            if (Config.Mode != "standalone") return "an explicit standalone choice reads " + Config.Mode;
            Config.Set("Token", "");
            Config.Set("Mode", "");
            return null;
        }

        // ----------------------------------------------------------- version

        static string VersionOrder()
        {
            if (Versions.Compare("1.10.0", "1.9.9") <= 0) return "1.10.0 is not newer than 1.9.9";
            if (Versions.Compare("1.1.0", "1.1.0") != 0) return "1.1.0 does not equal 1.1.0";
            if (Versions.Compare("1.1", "1.1.0") != 0) return "1.1 does not equal 1.1.0";
            if (!Versions.IsNewer("v1.2", "1.1.9")) return "v1.2 is not newer than 1.1.9";
            if (Versions.IsNewer("1.0.9", "1.1.0")) return "1.0.9 was reported newer than 1.1.0";
            if (Versions.IsNewer("1.1.0", "1.1.0")) return "the same version was reported newer than itself";
            return null;
        }

        // ------------------------------------------------------------ hotkey

        static string Hotkeys()
        {
            Hotkey key = Hotkey.Parse(Hotkey.Default);
            if (!key.Ctrl || !key.Alt || key.Shift) return "the default modifiers are wrong";
            if (key.Key != 0x7B) return "the default key is " + key.Key.ToString("X2", CultureInfo.InvariantCulture) + ", F12 is 7B";
            if (key.Describe() != "Ctrl+Alt+F12") return "the default describes as " + key.Describe();

            Hotkey other = Hotkey.Parse("Shift+F5");
            if (other.Ctrl || other.Alt || !other.Shift) return "Shift+F5 parsed the modifiers wrong";
            if (other.Key != 0x74) return "F5 parsed as " + other.Key.ToString("X2", CultureInfo.InvariantCulture);

            Hotkey letter = Hotkey.Parse("Ctrl+Shift+M");
            if (letter.Key != 'M' || !letter.Ctrl || !letter.Shift || letter.Alt) return "Ctrl+Shift+M parsed wrong";

            Hotkey junk = Hotkey.Parse("nonsense");
            if (junk.Key != 0x7B || !junk.Ctrl || !junk.Alt) return "a bad value fell back to " + junk.Describe();

            Hotkey onlyModifiers = Hotkey.Parse("Ctrl+Alt");
            if (onlyModifiers.Key != 0x7B) return "a modifier-only value did not keep F12: " + onlyModifiers.Describe();
            return null;
        }

        // -------------------------------------------------------------- panel

        /// The panel is the only thing that knows this PC has time left, and every
        /// answer it gives is read through MiniJson. A reader that cannot see a key
        /// turns a paid-for machine into a lock screen showing no time - which is
        /// precisely what the shop reports as "the time was added but it stayed
        /// locked". These are the two replies the agent lives on.
        static string PanelReply()
        {
            Dictionary<string, object> hello = MiniJson.ParseObject(
                "{\"ok\":true,\"known\":true,\"machineId\":4,\"token\":\"fe76011c2784bf9944c88314ecd0b201d94eb558\"}");
            if (hello.Count != 4) return "the hello reply parsed to " + hello.Count + " keys";
            string token = MiniJson.Str(hello, "token", "");
            if (token.Length != 40) return "the token came back as [" + token + "]";
            if (MiniJson.Int(hello, "machineId", 0) != 4) return "machineId was lost";

            Dictionary<string, object> state = MiniJson.ParseObject(
                "{\"locked\":false,\"mode\":\"client\",\"secondsLeft\":14239,\"name\":\"PC-1\",\"rateText\":\"1 Hour#60#20\",\"paused\":false}");
            if (MiniJson.Bool(state, "locked", true)) return "a running machine was read as locked";
            if (MiniJson.Int(state, "secondsLeft", 0) != 14239) return "seconds left was lost";
            if (MiniJson.Str(state, "rateText", "") != "1 Hour#60#20") return "the rate list was lost";

            Dictionary<string, object> outer = MiniJson.ParseObject("{\"a\":{\"b\":\"c\"}}");
            object nested;
            if (!outer.TryGetValue("a", out nested)) return "a nested object was lost";
            Dictionary<string, object> inner = nested as Dictionary<string, object>;
            if (inner == null) return "a nested object did not parse to an object";
            if (MiniJson.Str(inner, "b", "") != "c") return "a nested value was lost";
            return null;
        }
        // --------------------------------------------------------- the coin slot

        /// Evidence the coin slot works without a coin slot on the bench: whether a
        /// line change is a coin is a pure function, so a wrong edge is caught here
        /// rather than in a shop where every coin quietly counts twice.
        static string PulseEdges()
        {
            if (!CoinSerial.ShouldCount(true, false, "fall")) return "a falling edge was missed";
            if (CoinSerial.ShouldCount(false, true, "fall")) return "a rising edge was counted as a coin";
            if (CoinSerial.ShouldCount(true, true, "fall")) return "a steady high line counted";
            if (!CoinSerial.ShouldCount(false, true, "rise")) return "a rising edge was missed";
            if (!CoinSerial.ShouldCount(false, true, "both")) return "either edge did not count";
            if (CoinSerial.ShouldCount(false, false, "both")) return "a steady low line counted";
            if (CoinSerial.ShouldCount(null, false, "fall")) return "the first reading of a line was counted as a coin";
            if (CoinSerial.ShouldCount(null, true, "rise")) return "the first reading of a line was counted as a coin";
            return null;
        }
    }
}
