// A coin acceptor wired to a USB-serial adapter announces each coin with one
// byte. That is the whole protocol, which is why the port, baud, which byte and
// how long to ignore contact bounce are all settings rather than an assumption.
using System;
using System.Globalization;
using System.IO.Ports;
using System.Threading;

namespace JuanFiCafe
{
    public static class CoinSerial
    {
        /// Raised on the reader thread, once per accepted coin.
        public static event Action<int> Pulse;

        static readonly object gate = new object();
        static Thread worker;
        static volatile bool stopping;
        static SerialPort port;

        /// What the Coin tab prints while a technician is wiring the acceptor.
        public static string Status = "disabled (no port chosen)";
        public static long TotalPulses;
        public static long TestPulses;
        public static double TestPesos;

        public static bool Running
        {
            get { Thread thread = worker; return thread != null && thread.IsAlive; }
        }

        public static string[] Ports()
        {
            try { return SerialPort.GetPortNames(); }
            catch { return new string[0]; }
        }

        public static void ResetTestCounter()
        {
            TestPulses = 0;
            TestPesos = 0;
        }

        /// Reads config, so a change in the Coin tab takes effect with a Restart.
        public static void Start()
        {
            Stop();
            string name = Config.Get("CoinPort", "").Trim();
            if (name.Length == 0)
            {
                Status = "disabled (no port chosen)";
                return;
            }
            int baud = Config.GetInt("CoinBaud", 9600);
            if (baud < 300 || baud > 115200) baud = 9600;
            stopping = false;
            Status = "opening " + name;
            worker = new Thread(delegate() { Loop(name, baud); });
            worker.IsBackground = true;
            worker.Name = "coin-reader";
            worker.Start();
        }

        public static void Stop()
        {
            stopping = true;
            SerialPort current = port;
            if (current != null)
            {
                try { current.Close(); } catch { }
            }
            Thread thread = worker;
            worker = null;
            if (thread != null && thread.IsAlive)
            {
                try { thread.Join(400); } catch { }
            }
        }

        static void Loop(string name, int baud)
        {
            while (!stopping)
            {
                SerialPort open = null;
                try
                {
                    open = new SerialPort(name, baud, Parity.None, 8, StopBits.One);
                    open.ReadTimeout = 200;
                    open.WriteTimeout = 500;
                    open.DtrEnable = true;
                    open.Open();
                    lock (gate) { port = open; }
                    Status = "listening on " + name + " at " + baud.ToString(CultureInfo.InvariantCulture) + " baud";
                    Log.Write("coin acceptor: " + Status);

                    long last = 0;
                    while (!stopping)
                    {
                        int value;
                        try { value = open.ReadByte(); }
                        catch (TimeoutException) { continue; }
                        if (value < 0) continue;

                        int wanted = Config.CoinPulseByte;
                        if (wanted >= 0 && value != wanted) continue;

                        // Contact bounce: the same coin arriving twice inside the
                        // debounce window is one coin.
                        long now = Environment.TickCount;
                        int debounce = Config.GetInt("CoinDebounceMs", 80);
                        if (debounce < 0) debounce = 0;
                        if (last != 0 && unchecked(now - last) < debounce) continue;
                        last = now;

                        Count();
                        Action<int> handler = Pulse;
                        if (handler != null)
                        {
                            try { handler(1); } catch (Exception err) { Log.Write("coin handler failed: " + err.Message); }
                        }
                    }
                }
                catch (Exception err)
                {
                    if (!stopping)
                    {
                        Status = "port error: " + err.Message;
                        Log.Write("coin acceptor: " + Status);
                    }
                }
                finally
                {
                    lock (gate) { port = null; }
                    if (open != null)
                    {
                        try { open.Close(); } catch { }
                        try { open.Dispose(); } catch { }
                    }
                }
                if (!stopping) Thread.Sleep(3000); // unplugged USB adapter, try again
            }
            Status = "stopped";
        }

        static void Count()
        {
            long total = Interlocked.Increment(ref TotalPulses);
            Interlocked.Increment(ref TestPulses);
            if (total % 100 == 0) Log.Write("coin acceptor: " + total.ToString(CultureInfo.InvariantCulture) + " pulses total");
            try
            {
                TestPesos += Config.CoinValue;
            }
            catch { }
        }
    }
}
