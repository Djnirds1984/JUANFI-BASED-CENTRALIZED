import { Router, Request, Response } from 'express';
import os from 'os';
import { execSync } from 'child_process';
import { getDb } from '../database';
import { mikroTikService } from '../services/mikrotik';
import { authMiddleware } from '../middleware/auth';
import { SHOP_SQL_SHIFT } from '../services/shopTime';
import { vendoPulse } from '../services/vendoPulse';
import { liveTrafficTotals } from '../services/liveTraffic';

const router = Router();

router.use(authMiddleware);

/**
 * Overview tiles: who is online right now, what the shop has taken in and how
 * fast the network is moving at this moment. Every figure is an aggregate over
 * the panel's own tables - the same rows the RADIUS tab and the Sales Report
 * read - so the three pages always agree.
 */
export function buildOverviewStats(db: any) {
  const scalar = (sql: string): number => {
    const row = db.prepare(sql).get() as any;
    return Number(row?.v) || 0;
  };
  const sum = (table: string, column: string, where: string) =>
    scalar(`SELECT COALESCE(SUM(${column}), 0) AS v FROM ${table} WHERE ${where}`);

  // A sale is realized once the voucher is redeemed, the payment is paid or the
  // coins are banked; a coin row still waiting for a retry is the same money.
  const vouchers = sum('vouchers', 'price', 'is_used = 1');
  const gcash = sum('payments', 'amount', "status = 'paid'");
  const coins = sum('aircoins_sales', 'coins', "status IN ('ok', 'unassigned')");

  // "Today" is the shop's own day: a sale at 00:23 local is today's money, even
  // though its UTC stamp still says the day before. The line under the tile
  // reads as one day's takings, so every channel on it is counted on that same
  // day - a today figure sitting next to lifetime channel figures adds up to
  // nothing.
  const todayWhere = (column: string) =>
    `date(${column}, '${SHOP_SQL_SHIFT}') = date('now', '${SHOP_SQL_SHIFT}')`;
  const todayVouchers = sum('vouchers', 'price', `is_used = 1 AND ${todayWhere('used_at')}`);
  const todayGcash = sum('payments', 'amount', `status = 'paid' AND ${todayWhere('paid_at')}`);
  const todayCoins = sum(
    'aircoins_sales',
    'coins',
    `status IN ('ok', 'unassigned') AND ${todayWhere('created_at')}`
  );

  // The old "Total Download / Total Upload" tiles numbered every finished
  // session, so they re-summed the whole accounting table on every 2s poll.
  // The live speed tile replaced them; session history still lives in
  // RADIUS > Logs and RADIUS > Devices.
  return {
    onlineUsers: scalar("SELECT COUNT(*) AS v FROM active_devices WHERE status = 'active'"),
    sales: {
      // Headline: lifetime takings. The line under it is today only.
      total: vouchers + gcash + coins,
      today: todayVouchers + todayGcash + todayCoins,
      todayVouchers,
      todayGcash,
      todayCoins,
    },
    // Live aggregate speed of every device the router reports as online.
    live: liveTrafficTotals(),
  };
}

router.get('/system', (req: Request, res: Response) => {
  try {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;

    const cpus = os.cpus();
    const cpuModel = cpus[0]?.model || 'Unknown';
    const cpuCores = cpus.length;

    let diskTotal = 0;
    let diskUsed = 0;
    let diskFree = 0;
    try {
      const df = execSync('df -B1 / 2>/dev/null || echo ""').toString().trim().split('\n');
      if (df.length >= 2) {
        const parts = df[1].split(/\s+/);
        diskTotal = parseInt(parts[1]) || 0;
        diskUsed = parseInt(parts[2]) || 0;
        diskFree = parseInt(parts[3]) || 0;
      }
    } catch {
      // df not available (Windows)
    }

    const networkInterfaces = os.networkInterfaces();
    let wanIp = '';
    let lanIp = '';
    for (const [name, addrs] of Object.entries(networkInterfaces)) {
      if (!addrs) continue;
      for (const addr of addrs) {
        if (addr.family === 'IPv4' && !addr.internal) {
          if (name.startsWith('eth') || name.startsWith('en') || name === 'wlan0') {
            lanIp = addr.address;
          }
        }
      }
    }

    const getCpuUsage = (): Promise<number> => {
      return new Promise((resolve) => {
        try {
          const stat1 = execSync('cat /proc/stat | head -1').toString().trim();
          const parts1 = stat1.split(/\s+/);
          const idle1 = parseInt(parts1[4]) || 0;
          const total1 = parts1.slice(1).reduce((sum, v) => sum + (parseInt(v) || 0), 0);

          setTimeout(() => {
            try {
              const stat2 = execSync('cat /proc/stat | head -1').toString().trim();
              const parts2 = stat2.split(/\s+/);
              const idle2 = parseInt(parts2[4]) || 0;
              const total2 = parts2.slice(1).reduce((sum, v) => sum + (parseInt(v) || 0), 0);

              const idleDelta = idle2 - idle1;
              const totalDelta = total2 - total1;
              const cpuPct = totalDelta > 0 ? Math.round((1 - idleDelta / totalDelta) * 100) : 0;
              resolve(cpuPct);
            } catch {
              resolve(0);
            }
          }, 500);
        } catch {
          resolve(0);
        }
      });
    };

    getCpuUsage().then((cpuLoad) => {
      res.json({
        hostname: os.hostname(),
        platform: `${os.type()} ${os.release()} ${os.arch()}`,
        cpuModel,
        cpuCores,
        cpuLoad,
        memoryTotal: totalMem,
        memoryUsed: usedMem,
        memoryPercent: Math.round((usedMem / totalMem) * 100),
        diskTotal,
        diskUsed,
        diskFree,
        diskPercent: diskTotal > 0 ? Math.round((diskUsed / diskTotal) * 100) : 0,
        uptime: Math.round(os.uptime()),
        nodeVersion: process.version,
        wanIp,
        lanIp,
      });
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/system', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const info = await mikroTikService.getSystemInfo(routerId);
    res.json(info);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/interfaces', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const interfaces = await mikroTikService.getInterfaces(routerId);
    res.json(interfaces);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/traffic', async (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);

    if (!mikroTikService.isConnected(routerId)) {
      res.status(400).json({ error: 'Router is not connected' });
      return;
    }

    const traffic = await mikroTikService.getInterfaceTraffic(routerId);
    res.json(traffic);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/router/:routerId/history', (req: Request, res: Response) => {
  try {
    const routerId = parseInt(req.params.routerId);
    const db = getDb();

    const { hours } = req.query;
    const limitHours = parseInt((hours as string) || '24');

    const logs = db
      .prepare(
        `SELECT * FROM monitoring_logs
         WHERE router_id = ? AND recorded_at >= datetime('now', ?)
         ORDER BY recorded_at DESC`
      )
      .all(routerId, `-${limitHours} hours`);

    res.json(logs);
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/summary', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const routers = db.prepare('SELECT * FROM routers WHERE is_active = 1').all() as any[];

    const summary = await Promise.all(
      routers.map(async (r) => {
        const connected = mikroTikService.isConnected(r.id);
        let systemInfo = null;

        if (connected) {
          try {
            systemInfo = await mikroTikService.getSystemInfo(r.id);
          } catch (err) {
            // ignore
          }
        }

        return {
          id: r.id,
          name: r.name,
          host: r.host,
          connected,
          systemInfo,
        };
      })
    );

    res.json({
      totalRouters: routers.length,
      connectedRouters: summary.filter((s) => s.connected).length,
      routers: summary,
      stats: buildOverviewStats(db),
      // The coin machines live on the same dashboard, so their tally rides in
      // the same reply - one call per overview tick instead of a second one.
      vendos: await vendoPulse(),
    });
  } catch (error) {
    console.error('Get summary error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
