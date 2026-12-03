// A coin acceptor announces each coin either as one byte on a USB-serial adapter,
// or - wired straight to the PC's own COM port - as a pulse on one of the modem
// control pins. Which port, which byte or pin, which edge and how long to ignore
// contact bounce are all settings rather than assumptions, because the hardware in
// a shop is whatever the shop could buy.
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

        // ------------------------------------------------------- COM port pins
        //
        // A DB9 COM port has four inputs a coin acceptor can switch: DSR (6),
        // CTS (8), DCD (1) and RI (9), all referenced to GND on pin 5. A coin
        // acceptor's pulse output is an open-collector switch to ground, so the
        // line rests high and drops for a few tens of milliseconds - a falling
        // edge - which is the default here.

        public const string PinDsr = "dsr";
        public const string PinCts = "cts";
        public const string PinDcd = "dcd";
        public const string PinRi = "ri";

        /// "byte" = a USB adapter that sends a character per coin (the default),
        /// "pin" = the motherboard's COM port with the pulse wire on a pin.
        public static bool PinMode
        {
            get { return Config.Get("CoinSource", "byte").Trim().Equals("pin", StringComparison.OrdinalIgnoreCase); }
        }

        public static string Pin()
        {
            string pin = Config.Get("CoinPin", PinDsr).Trim().ToLowerInvariant();
            if (pin != PinCts && pin != PinDcd && pin != PinRi) pin = PinDsr;
            return pin;
        }

        public static string PinLabel(string pin)
        {
            if (pin == PinCts) return "CTS (pin 8)";
            if (pin == PinDcd) return "DCD (pin 1)";
            if (pin == PinRi) return "RI (pin 9)";
            return "DSR (pin 6)";
        }

        ///
        /// Is this transition a coin? Kept as a pure function so the answer can be
        /// tested without a coin slot on the bench: the first reading of a line is
        /// never a coin (it is just what the wire looks like at rest), and "both"
        /// still ignores a line that has not moved.
        public static bool ShouldCount(bool? previous, bool current, string edge)
        {
            if (!previous.HasValue) return false;
            bool was = previous.Value;
            string how = (edge ?? "").Trim().ToLowerInvariant();
            if (how == "rise") return !was && current;
            if (how == "both") return was != current;
            return was && !current;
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
                    // The modem outputs stay low in pin mode: on many adapters DTR
                    // and RTS are wired back into DSR/CTS, and switching our own
                    // handshake on would look like a coin that never stops coming.
                    open.DtrEnable = !PinMode;
                    open.RtsEnable = !PinMode;
                    open.Open();
                    lock (gate) { port = open; }
                    if (PinMode) ListenPins(open, name);
                    else ListenBytes(open, name);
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

        /// One character per coin, from a USB-serial adapter or from a NodeMCU
        /// that reads the pulse wire itself.
        static void ListenBytes(SerialPort open, string name)
        {
            Settle(open, name);
            Status = "listening on " + name + " at " + open.BaudRate.ToString(CultureInfo.InvariantCulture) + " baud (data byte)";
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
                if (!Spaced(ref last)) continue;
                Count();
                Raise();
            }
        }

        /// A board on the USB port reboots when the port is opened, and a USB
        /// adapter hands over whatever Windows buffered before we asked for it:
        /// at 9600 baud that is a screenful of random bytes, and with the pulse
        /// byte on "any" every one of them would be money. Nothing that arrives
        /// in the first couple of seconds is a coin, so it is read and dropped.
        const int SettleMs = 2500;

        static void Settle(SerialPort open, string name)
        {
            Status = "listening on " + name + " - settling, boot noise is being ignored";
            long discarded = 0;
            int until = Environment.TickCount;
            while (!stopping)
            {
                int left = SettleMs - unchecked(Environment.TickCount - until);
                if (left <= 0) break;
                try
                {
                    if (open.BytesToRead > 0) discarded += open.ReadExisting().Length;
                    else Thread.Sleep(20);
                }
                catch (Exception) { break; }
            }
            if (discarded > 0)
                Log.Write("coin acceptor: ignored " + discarded.ToString(CultureInfo.InvariantCulture) +
                          " bytes that were waiting when " + name + " opened");
        }

        /// A pulse wire on the motherboard's own COM port. The line rests high and
        /// the acceptor pulls it to ground for a moment; the count happens when
        /// the line drops, and the Status line shows the live pin level so a
        /// technician can see the wire work before trusting a coin to it.
        static void ListenPins(SerialPort open, string name)
        {
            string pin = Pin();
            string edge = Config.Get("CoinEdge", "fall");
            bool? previous = ReadPin(open, pin);
            Status = "listening on " + name + " - " + PinLabel(pin) + " reads " + Describe(previous) +
                     ", waiting for a " + edge + " edge";
            Log.Write("coin acceptor: " + Status);

            long last = 0;
            open.PinChanged += delegate(object sender, SerialPinChangedEventArgs args)
            {
                bool? current = ReadPin(open, pin);
                bool coin = pin == PinRi
                    ? args.EventType == SerialPinChange.Ring
                    : ShouldCount(previous, current.HasValue ? current.Value : false, edge);
                previous = current;
                Status = "listening on " + name + " - " + PinLabel(pin) + " " + Describe(current) +
                         " (" + edge + " edge counts)";
                if (!coin) return;
                if (!Spaced(ref last)) return;
                Count();
                Raise();
            };

            while (!stopping) Thread.Sleep(150);
        }

        static bool? ReadPin(SerialPort open, string pin)
        {
            try
            {
                if (pin == PinCts) return open.CtsHolding;
                if (pin == PinDcd) return open.CDHolding;
                if (pin == PinRi) return null; // RI has no holding state, only events
                return open.DsrHolding;
            }
            catch { return null; }
        }

        static string Describe(bool? state)
        {
            if (!state.HasValue) return "no state";
            return state.Value ? "high" : "low";
        }

        /// Contact bounce: the same coin arriving twice inside the window is one coin.
        static bool Spaced(ref long last)
        {
            long now = Environment.TickCount;
            int debounce = Config.GetInt("CoinDebounceMs", 80);
            if (debounce < 0) debounce = 0;
            if (last != 0 && unchecked(now - last) < debounce) return false;
            last = now;
            return true;
        }

        static void Raise()
        {
            Action<int> handler = Pulse;
            if (handler != null)
            {
                try { handler(1); } catch (Exception err) { Log.Write("coin handler failed: " + err.Message); }
            }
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
