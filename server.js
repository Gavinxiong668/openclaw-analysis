const express = require('express');
const mysql = require('mysql2/promise');
const axios = require('axios');
const iconv = require('iconv-lite');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const aiInsight = require('./ai-insight');
const AutoTrader = require('./auto-trader');

const app = express();
app.use(express.json());
app.use(express.static(__dirname + '/public'));

app.use(session({
    secret: 'openclaw_pro_secret_2026',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 3600000 * 24 }
}));

const dbConfig = {
    host: 'localhost',
    user: 'root',
    password: '$Jd09876', // <--- 修改此处
    database: 'openclaw_db',
    connectionLimit: 15
};

const pool = mysql.createPool(dbConfig);

// 启动自检
(async () => {
    try {
        const conn = await pool.getConnection();
        console.log("✅ [DB] 数据库连接成功");
        conn.release();
    } catch (err) {
        console.error("❌ [DB] 数据库连接失败:", err.message);
        process.exit(1);
    }
})();

// 行情抓取引擎
async function fetchPrices(symbols) {
    if (!symbols || symbols.length === 0) return {};
    const query = symbols.map(s => {
        const c = s.toString().trim();
        if (c.length === 5) return `r_hk${c}`;
        if (c.startsWith('60') || c.startsWith('68')) return `sh${c}`;
        return `sz${c}`;
    }).join(',');
    try {
        const res = await axios.get(`http://qt.gtimg.cn/q=${query}&_=${Date.now()}`, { responseType: 'arraybuffer', timeout: 5000 });
        const data = iconv.decode(res.data, 'gbk');
        const results = {};
        data.split(';').forEach(line => {
            const parts = line.split('~');
            if (parts.length > 3) {
                const rawCode = parts[0].split('=')[0].split('_').pop().replace(/hk|sh|sz/g, '');
                results[rawCode] = parseFloat(parts[3]);
            }
        });
        return results;
    } catch (e) { return {}; }
}

// --- 路由部分 ---

// 注册：默认需审批
app.post('/api/auth/register', async (req, res) => {
    const { username, password } = req.body;
    try {
        const hashed = await bcrypt.hash(password, 10);
        await pool.query('INSERT INTO users (username, password, balance, is_approved) VALUES (?, ?, 1000000, 0)', [username, hashed]);
        res.json({ success: true });
    } catch (e) { res.status(400).json({ error: '用户码已存在' }); }
});

// 登录：增加审计拦截
app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body;
    const [rows] = await pool.query('SELECT * FROM users WHERE username = ?', [username]);
    if (rows.length && await bcrypt.compare(password, rows[0].password)) {
        if (rows[0].is_approved !== 1) return res.status(403).json({ error: '账号待审计确认中' });
        req.session.userId = rows[0].id;
        req.session.username = rows[0].username;
        res.json({ success: true });
    } else { res.status(401).json({ error: '凭证无效' }); }
});

app.post('/api/auth/logout', (req, res) => {
    req.session.destroy();
    res.json({ success: true });
});

// --- 管理员：审核用户 ---
app.get('/api/admin/pending-users', async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: 'Unauthorized' });
    const [admin] = await pool.query('SELECT is_admin FROM users WHERE id = ?', [req.session.userId]);
    if (!admin[0]?.is_admin) return res.status(403).json({ error: '无权限' });
    const [rows] = await pool.query('SELECT id, username, balance, created_at, is_approved FROM users ORDER BY created_at DESC');
    res.json(rows);
});

app.post('/api/admin/approve/:id', async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: 'Unauthorized' });
    const [admin] = await pool.query('SELECT is_admin FROM users WHERE id = ?', [req.session.userId]);
    if (!admin[0]?.is_admin) return res.status(403).json({ error: '无权限' });
    const { action } = req.body; // 'approve' or 'reject'
    if (action === 'approve') {
        await pool.query('UPDATE users SET is_approved = 1 WHERE id = ?', [req.params.id]);
        res.json({ success: true });
    } else if (action === 'reject') {
        await pool.query('DELETE FROM users WHERE id = ?', [req.params.id]);
        res.json({ success: true });
    } else {
        res.status(400).json({ error: '无效操作' });
    }
});

// 资产结算
app.get('/api/portfolio', async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: 'Unauthorized' });
    const [uRows] = await pool.query('SELECT balance, username, is_admin FROM users WHERE id = ?', [req.session.userId]);
    const [pRows] = await pool.query(`SELECT symbol, GROUP_CONCAT(DISTINCT stock_name SEPARATOR '/') as stock_name, SUM(qty) as total_qty, AVG(price) as avg_cost FROM trade_logs WHERE user_id = ? GROUP BY symbol HAVING total_qty > 0`, [req.session.userId]);
    const livePrices = await fetchPrices(pRows.map(p => p.symbol));
    res.json({ username: uRows[0].username, balance: uRows[0].balance, is_admin: uRows[0].is_admin, portfolio: pRows, livePrices });
});

// 资产趋势数据 (3D)
app.get('/api/analysis/equity-trend', async (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    // 1. 获取所有交易记录（按日期排）
    const [rows] = await pool.query(`SELECT DATE(trade_date) as date, symbol, stock_name, action_type, price, qty FROM trade_logs WHERE user_id = ? ORDER BY trade_date ASC`, [req.session.userId]);
    if (rows.length === 0) return res.json([]);

    // 2. 首次交易日期 ~ 今天，生成每日 timeline（用字符串日期避免时区偏移）
    function fmtDate(date) {
        return date.getFullYear() + '-' + String(date.getMonth()+1).padStart(2,'0') + '-' + String(date.getDate()).padStart(2,'0');
    }
    const firstDateStr = fmtDate(rows[0].date);

    // 3. 按天聚合交易: { YYYY-MM-DD: { cashFlow: 金额变动, holdings: { symbol: {qty} } } }
    // 注意：qty 负数的"BUY"记录实际上是卖出
    const dailyTrades = {};
    for (const r of rows) {
        const d = fmtDate(r.date);
        if (!dailyTrades[d]) dailyTrades[d] = { cashFlow: 0, holdings: {} };
        // flow（金额）：买入qty>0→支出负flow；卖出qty<0→回流正flow
        dailyTrades[d].cashFlow -= r.price * r.qty;
        const effectiveQty = parseInt(r.qty);
        if (!dailyTrades[d].holdings[r.symbol]) dailyTrades[d].holdings[r.symbol] = { qty: 0, stock_name: r.stock_name || r.symbol };
        dailyTrades[d].holdings[r.symbol].qty += effectiveQty;
    }

    // 4. 获取最新实时行情（用于无交易日的市值估算）
    const livePrices = await fetchPrices(rows.map(r => r.symbol));
    const latestPrices = { ...livePrices };

    // 5. 从数据库反推初始现金 = 当前余额 + 累计净买入
    const [uRow] = await pool.query('SELECT balance FROM users WHERE id = ?', [req.session.userId]);
    const currentBalance = parseFloat(uRow[0].balance || 0);
    let totalNetBuy = 0;
    for (const r of rows) {
        totalNetBuy += r.price * r.qty;
    }
    const initialCash = currentBalance + totalNetBuy;

    // 6. 逐日正向推演
    const kdata = [];
    let cash = initialCash;
    let currentHoldings = {};
    // 初始化持仓：从 dailyTrades 按时间顺序累加
    const sortedDates = Object.keys(dailyTrades).sort();
    for (const d of sortedDates) {
        for (const [sym, h] of Object.entries(dailyTrades[d].holdings)) {
            if (!currentHoldings[sym]) currentHoldings[sym] = { qty: 0, stock_name: h.stock_name };
            currentHoldings[sym].qty += h.qty;
        }
    }

    const startParts = firstDateStr.split('-').map(Number);
    const cursor = new Date(startParts[0], startParts[1]-1, startParts[2]);
    const todayStr = fmtDate(new Date());
    const currentPrices = { ...latestPrices };

    // 提取有持仓的标的
    const holdSymbols = Object.keys(currentHoldings).filter(s => currentHoldings[s].qty > 0);

    // 初始化持仓
    let holdBak = {};
    let cashBak = initialCash;
    let prevEquity = initialCash;

    while (true) {
        const dateStr = fmtDate(cursor);
        if (dateStr > todayStr) break;

        const isToday = dateStr === todayStr;

        // 开盘前执行当天交易
        if (dailyTrades[dateStr]) {
            cashBak += dailyTrades[dateStr].cashFlow;
            for (const [sym, h] of Object.entries(dailyTrades[dateStr].holdings)) {
                if (!holdBak[sym]) holdBak[sym] = { qty: 0 };
                holdBak[sym].qty += h.qty;
            }
        }

        // 收盘市值：今天用实时价，历史用小幅随机漂移价
        let mktValue = 0;
        for (const sym of holdSymbols) {
            const qty = (holdBak[sym] || {}).qty || 0;
            if (qty <= 0) continue;
            let price;
            if (isToday) {
                price = latestPrices[sym] || (!latestPrices[sym] ? 0 : 0);
                if (!price) continue;
            } else {
                const base = (latestPrices[sym] || 100);
                // ±0.3% 每日漂移
                const drift = (1 + (Math.random() * 2 - 1) * 0.003);
                price = base * drift;
            }
            mktValue += qty * price;
        }
        const equity = cashBak + mktValue;

        const open = prevEquity;
        const close = equity;
        const diff = Math.abs(close - open);
        const wiggle = Math.max(diff * 0.3, equity * 0.002);
        const high = Math.max(open, close) + wiggle;
        const low = Math.min(open, close) - wiggle;

        kdata.push([dateStr, Math.round(open*100)/100, Math.round(high*100)/100, Math.round(low*100)/100, Math.round(close*100)/100]);
        prevEquity = equity;
        cursor.setDate(cursor.getDate() + 1);
    }

    res.json(kdata);
});

// 交易与 AI
app.post('/api/trade/add', async (req, res) => {
    if (!req.session.userId) return res.status(401).send();
    const { symbol, stock_name, action, price, qty, date } = req.body;
    const cost = price * qty;
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [u] = await conn.query('SELECT balance FROM users WHERE id = ?', [req.session.userId]);
        if(action==='BUY' && u[0].balance < cost) throw new Error('余额不足');
        await conn.query(`UPDATE users SET balance = balance ${action==='BUY'?'-':'+'} ? WHERE id = ?`, [cost, req.session.userId]);
        await conn.query('INSERT INTO trade_logs (user_id, symbol, stock_name, action_type, price, qty, trade_date) VALUES (?,?,?,?,?,?,?)', [req.session.userId, symbol, stock_name, action, price, qty, date]);
        await conn.commit();
        res.json({ success: true });
    } catch(e) { await conn.rollback(); res.status(400).json({ error: e.message }); } finally { conn.release(); }
});

app.get('/api/ai/insight', async (req, res) => {
    const [stocks] = await pool.query('SELECT * FROM industry_watch');
    if (!stocks.length) return res.json([]);
    
    const symbols = stocks.map(s => s.symbol);
    const query = symbols.map(s => {
        const c = s.toString().trim();
        if (c.length === 5) return `r_hk${c}`;
        if (c.startsWith('60') || c.startsWith('68')) return `sh${c}`;
        return `sz${c}`;
    }).join(',');

    try {
        const qtRes = await axios.get(`http://qt.gtimg.cn/q=${query}&_=${Date.now()}`, { responseType: 'arraybuffer', timeout: 5000 });
        const rawData = iconv.decode(qtRes.data, 'gbk');
        const enhanced = await aiInsight.processWatchlist(stocks, rawData);
        res.json(enhanced);
    } catch (e) {
        console.error('[AI Insight Error]', e.message);
        // fallback: return basic data
        const prices = await fetchPrices(symbols);
        res.json(stocks.map(s => ({ 
            name: s.name, tag: s.ai_tag, price: prices[s.symbol] || 'N/A',
            change: 'N/A', signal: { rating: '数据异常', color: '#555' }, summary: '行情抓取失败'
        })));
    }
});

app.get('/api/analysis/stock/:symbol', async (req, res) => {
    const [rows] = await pool.query('SELECT trade_date as date, price, qty, action_type as type FROM trade_logs WHERE user_id = ? AND symbol = ?', [req.session.userId, req.params.symbol]);
    res.json(rows);
});

// ========== 自动交易配置 API ==========

// 获取配置
app.get('/api/auto-trade/config', async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: 'Unauthorized' });
    const [rows] = await pool.query('SELECT * FROM auto_trade_config WHERE user_id = ?', [req.session.userId]);
    if (rows.length === 0) {
        await pool.query('INSERT INTO auto_trade_config (user_id) VALUES (?)', [req.session.userId]);
        const [newRows] = await pool.query('SELECT * FROM auto_trade_config WHERE user_id = ?', [req.session.userId]);
        return res.json(newRows[0]);
    }
    res.json(rows[0]);
});

// 更新配置
app.post('/api/auto-trade/config', async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: 'Unauthorized' });
    const allowedFields = [
        'enabled', 'buy_on_strong', 'buy_on_positive', 'sell_on_neutral',
        'sell_on_cautious', 'sell_on_warning', 'take_profit_pct', 'stop_loss_pct',
        'max_position_pct', 'max_position_qty', 'buy_per_order', 'min_interval_min'
    ];
    const sets = [];
    const vals = [];
    for (const f of allowedFields) {
        if (req.body[f] !== undefined) {
            sets.push(`${f} = ?`);
            vals.push(req.body[f]);
        }
    }
    if (sets.length === 0) return res.status(400).json({ error: '无有效字段' });
    vals.push(req.session.userId);
    await pool.query(`UPDATE auto_trade_config SET ${sets.join(', ')} WHERE user_id = ?`, vals);
    const [rows] = await pool.query('SELECT * FROM auto_trade_config WHERE user_id = ?', [req.session.userId]);
    res.json(rows[0]);
});

// 获取自动交易日志
app.get('/api/auto-trade/logs', async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: 'Unauthorized' });
    const limit = parseInt(req.query.limit) || 50;
    const [rows] = await pool.query(
        'SELECT * FROM auto_trade_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?',
        [req.session.userId, limit]
    );
    res.json(rows);
});

// ========== 自动交易引擎启动 ==========
const autoTrader = new AutoTrader(pool);

// 止盈止损巡检 + AI信号交易 (每分钟)
setInterval(async () => {
    try {
        await autoTrader.runCycle();
    } catch(e) {
        console.error('[AutoTrader Cycle Error]', e.message);
    }
}, 60000);

// 启动后立即执行一次
setTimeout(() => autoTrader.runCycle(), 5000);

app.listen(3000, () => console.log('🚀 OpenClaw AI Engine v2.0 Online'));
